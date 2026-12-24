import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, afterEach } from 'vitest';
import worker from '../src/index';

// For now, you'll need to do something like this to get a correctly-typed
// `Request` to pass to `worker.fetch()`.
const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

function base64UrlEncode(bytes: Uint8Array): string {
	let binary = '';
	for (const b of bytes) binary += String.fromCharCode(b);
	const b64 = btoa(binary);
	return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function sha256Base64Url(input: string): Promise<string> {
	const data = new TextEncoder().encode(input);
	const digest = await crypto.subtle.digest('SHA-256', data);
	return base64UrlEncode(new Uint8Array(digest));
}

function safeKeySegment(value: string): string {
	const cleaned = value.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
	return cleaned.length > 0 ? cleaned : 'root';
}

function buildReadablePrefixFromPathname(pathname: string, maxLen = 160): string {
	const segments = pathname.split('/').filter(Boolean).map(safeKeySegment);
	if (segments.length === 0) return 'root';

	let out = '';
	for (const seg of segments) {
		const candidate = out.length === 0 ? seg : `${out}/${seg}`;
		if (candidate.length > maxLen) break;
		out = candidate;
	}

	return out.length > 0 ? out : 'root';
}

describe('Proxy + R2 logging worker', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it.each<{
		name: string;
		header: string | undefined;
		headers: Record<string, string>;
		tenantPrefix: string;
	}>([
		{
			name: 'Sage business',
			header: 'x-business',
			headers: { 'x-business': 'business-123' },
			tenantPrefix: 'business-123/',
		},
		{
			name: 'Xero tenant with case-insensitive header name',
			header: 'Xero-tenant-id',
			headers: { 'xero-TENANT-ID': 'tenant-456' },
			tenantPrefix: 'tenant-456/',
		},
		{
			name: 'only the configured header when both are present',
			header: 'Xero-tenant-id',
			headers: { 'Xero-tenant-id': 'tenant-456', 'x-business': 'business-123' },
			tenantPrefix: 'tenant-456/',
		},
		{
			name: 'missing configured header',
			header: 'x-business',
			headers: { 'Xero-tenant-id': 'tenant-456' },
			tenantPrefix: '',
		},
		{
			name: 'empty configured header',
			header: 'x-business',
			headers: { 'x-business': '' },
			tenantPrefix: '',
		},
		{
			name: 'no header configuration for QBO',
			header: undefined,
			headers: { 'x-business': 'business-123', 'Xero-tenant-id': 'tenant-456' },
			tenantPrefix: '',
		},
		{
			name: 'tenant value sanitized into a single segment',
			header: 'x-business',
			headers: { 'x-business': '/business/123?' },
			tenantPrefix: 'business_123/',
		},
	])('uses the expected log path for $name without changing the upstream request', async ({
		header,
		headers,
		tenantPrefix,
	}) => {
		const ticks = 1700000000123;
		vi.spyOn(Date, 'now').mockReturnValue(ticks);
		const fetchMock = vi.fn(async (_request: Request) => new Response('ok'));
		vi.stubGlobal('fetch', fetchMock);
		const put = vi.fn(async () => ({}));
		const fakeBucket = { put } as unknown as R2Bucket;
		const incomingUrl = 'http://incoming.test/api/invoices?x=1';
		const request = new IncomingRequest(incomingUrl, {
			method: 'POST',
			headers,
			body: 'request-body',
		});
		const ctx = createExecutionContext();

		const response = await worker.fetch(request, {
			UPSTREAM_BASE_URL: 'https://example.com/base',
			ERROR_PERCENTAGE: 0,
			LOGS_BUCKET: fakeBucket,
			LOG_PATH_HEADER: header,
		}, ctx);
		await waitOnExecutionContext(ctx);

		expect(await response.text()).toBe('ok');
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const upstreamRequest = fetchMock.mock.calls[0][0];
		expect(upstreamRequest.url).toBe('https://example.com/base/api/invoices?x=1');
		expect(upstreamRequest.method).toBe('POST');
		expect([...upstreamRequest.headers]).toEqual([...request.headers]);
		expect(await upstreamRequest.text()).toBe('request-body');

		const urlHash = (await sha256Base64Url(incomingUrl)).slice(0, 16);
		const prefix = `${tenantPrefix}api/invoices/2023-11-14T22-13-20.123Z_${urlHash}`;
		expect(put).toHaveBeenCalledTimes(2);
		for (const filename of ['request', 'response']) {
			expect(put).toHaveBeenCalledWith(`${prefix}/${filename}.txt`, expect.any(String), {
				httpMetadata: { contentType: 'text/plain; charset=utf-8' },
			});
		}
	});

	it('writes both logs with empty bodies', async () => {
		const fetchMock = vi.fn(async () => new Response(null));
		vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

		const put = vi.fn(async (key: string, value: string) => ({ key, value }));
		const fakeBucket = { put } as unknown as R2Bucket;
		const request = new IncomingRequest('http://incoming.test/api');
		const ctx = createExecutionContext();

		await worker.fetch(
			request,
			{
				UPSTREAM_BASE_URL: 'https://example.com',
				LOGS_BUCKET: fakeBucket,
				ERROR_PERCENTAGE: 0,
			} as any,
			ctx,
		);
		await waitOnExecutionContext(ctx);

		expect(put).toHaveBeenCalledTimes(2);
		expect(put.mock.calls).toEqual(expect.arrayContaining([
			[expect.stringMatching(/\/request\.txt$/), 'GET http://incoming.test/api\r\n\r\n', expect.any(Object)],
			[expect.stringMatching(/\/response\.txt$/), '200 OK\r\n\r\n', expect.any(Object)],
		]));
	});

	it('preserves blank lines in request and response bodies', async () => {
		const requestBody = 'first\r\n\r\nsecond';
		const responseBody = 'third\n\nfourth';
		vi.stubGlobal('fetch', vi.fn(async () => new Response(responseBody)));
		const stored = new Map<string, string>();
		const fakeBucket = {
			put: vi.fn(async (key: string, value: string) => {
				stored.set(key.slice(key.lastIndexOf('/') + 1), value);
			}),
		} as unknown as R2Bucket;
		const ctx = createExecutionContext();

		await worker.fetch(
			new IncomingRequest('http://incoming.test/api', { method: 'POST', body: requestBody }),
			{ UPSTREAM_BASE_URL: 'https://example.com', LOGS_BUCKET: fakeBucket, ERROR_PERCENTAGE: 0 },
			ctx,
		);
		await waitOnExecutionContext(ctx);

		for (const [filename, body] of [['request.txt', requestBody], ['response.txt', responseBody]]) {
			const log = stored.get(filename);
			expect(log).toBeDefined();
			expect(log!.slice(log!.indexOf('\r\n\r\n') + 4)).toBe(body);
		}
	});

	it('writes request logs while the upstream response is still pending', async () => {
		const requestLogs = new Map<string, string>();
		let resolveRequestLogs!: () => void;
		const requestLogsWritten = new Promise<void>((resolve) => {
			resolveRequestLogs = resolve;
		});
		const fetchMock = vi.fn(async () => {
			await requestLogsWritten;
			return new Response('upstream-body');
		});
		vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

		const fakeBucket = {
			put: vi.fn(async (key: string, value: unknown) => {
				requestLogs.set(key, String(value ?? ''));
				if (key.endsWith('/request.txt')) {
					resolveRequestLogs();
				}
				return { key };
			}),
		} as unknown as R2Bucket;
		const request = new IncomingRequest('http://incoming.test/api', {
			method: 'POST',
			body: 'request-body',
		});
		const ctx = createExecutionContext();

		const response = await worker.fetch(
			request,
			{
				UPSTREAM_BASE_URL: 'https://example.com',
				LOGS_BUCKET: fakeBucket,
				ERROR_PERCENTAGE: 0,
			},
			ctx,
		);
		await waitOnExecutionContext(ctx);

		expect(response.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect([...requestLogs.keys()].some((key) => key.endsWith('/request.txt'))).toBe(true);
		expect([...requestLogs.values()].some((value) => value.endsWith('\r\n\r\nrequest-body'))).toBe(true);
	});

	it('writes the request log if the upstream request fails', async () => {
		const error = new Error('upstream unavailable');
		vi.stubGlobal('fetch', vi.fn(async () => { throw error; }));
		const put = vi.fn(async (_key: string, _value: string) => ({}));
		const ctx = createExecutionContext();

		await expect(worker.fetch(
			new IncomingRequest('http://incoming.test/api', { method: 'POST', body: 'request-body' }),
			{ UPSTREAM_BASE_URL: 'https://example.com', LOGS_BUCKET: { put } as unknown as R2Bucket, ERROR_PERCENTAGE: 0 },
			ctx,
		)).rejects.toThrow('upstream unavailable');
		await waitOnExecutionContext(ctx);

		expect(put).toHaveBeenCalledTimes(1);
		expect(put).toHaveBeenCalledWith(
			expect.stringMatching(/\/request\.txt$/),
			expect.stringMatching(/\r\n\r\nrequest-body$/),
			expect.any(Object),
		);
	});

	it.each([
		{ percentage: 50, random: 0.1, upstreamStatus: 201 },
		{ percentage: 100, random: 0.99, upstreamStatus: 429 },
	])('forwards and logs the upstream response before injecting 500 at $percentage%', async ({
		percentage,
		random,
		upstreamStatus,
	}) => {
		vi.spyOn(Math, 'random').mockReturnValue(random);
		const upstreamResponse = new Response('upstream-body', {
			status: upstreamStatus,
			headers: {
				'content-type': 'application/json',
				'x-upstream': 'yes',
				'retry-after': '60',
			},
		});
		upstreamResponse.headers.append('set-cookie', 'first=1; Path=/');
		upstreamResponse.headers.append('set-cookie', 'second=2; Path=/');
		const fetchMock = vi.fn(async (_request: Request) => upstreamResponse);
		vi.stubGlobal('fetch', fetchMock);

		const put = vi.fn(async (_key: string, _value: string) => ({}));
		const fakeBucket = { put } as unknown as R2Bucket;
		const request = new IncomingRequest('http://incoming.test/api?x=1', {
			method: 'POST',
			headers: { 'x-request': 'yes' },
			body: 'request-body',
		});
		const ctx = createExecutionContext();
		const response = await worker.fetch(
			request,
			{ UPSTREAM_BASE_URL: 'https://example.com/base', LOGS_BUCKET: fakeBucket, ERROR_PERCENTAGE: percentage },
			ctx,
		);
		await waitOnExecutionContext(ctx);

		expect(response.status).toBe(500);
		expect(await response.text()).toBe('Internal Server Error');
		expect([...response.headers]).toEqual([...upstreamResponse.headers]);
		expect(response.headers.getAll('set-cookie')).toEqual(upstreamResponse.headers.getAll('set-cookie'));

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const upstreamRequest = fetchMock.mock.calls[0][0];
		expect(upstreamRequest.url).toBe('https://example.com/base/api?x=1');
		expect(upstreamRequest.method).toBe('POST');
		expect([...upstreamRequest.headers]).toEqual([...request.headers]);
		expect(await upstreamRequest.text()).toBe('request-body');

		expect(put).toHaveBeenCalledTimes(2);
		const logs = new Map(put.mock.calls.map(([key, value]) => [key.slice(key.lastIndexOf('/') + 1), value]));
		expect(logs.get('request.txt')).toContain(`POST ${request.url}`);
		expect(logs.get('request.txt')).toMatch(/\r\n\r\nrequest-body$/);
		expect(logs.get('response.txt')).toContain(String(upstreamStatus));
		expect(logs.get('response.txt')).toContain('x-upstream: yes');
		expect(logs.get('response.txt')).toMatch(/\r\n\r\nupstream-body$/);
	});

	it('does not return 500 when ERROR_PERCENTAGE is 0', async () => {
		vi.spyOn(Math, 'random').mockReturnValue(0); // would trigger if percentage > 0

		const fetchMock = vi.fn(async () => new Response('ok', { status: 200 }));
		vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

		const fakeBucket = { put: vi.fn(async () => ({})) } as unknown as R2Bucket;
		const request = new IncomingRequest('http://incoming.test/api');
		const ctx = createExecutionContext();
		const response = await worker.fetch(
			request,
			{ UPSTREAM_BASE_URL: 'https://example.com', LOGS_BUCKET: fakeBucket, ERROR_PERCENTAGE: 0 } as any,
			ctx,
		);
		await waitOnExecutionContext(ctx);

		expect(response.status).toBe(200);
	});

	it('does not return 500 when random value is above ERROR_PERCENTAGE threshold', async () => {
		vi.spyOn(Math, 'random').mockReturnValue(0.9); // 90 >= 50 → no error

		const fetchMock = vi.fn(async () => new Response('ok', { status: 200 }));
		vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

		const fakeBucket = { put: vi.fn(async () => ({})) } as unknown as R2Bucket;
		const request = new IncomingRequest('http://incoming.test/api');
		const ctx = createExecutionContext();
		const response = await worker.fetch(
			request,
			{ UPSTREAM_BASE_URL: 'https://example.com', LOGS_BUCKET: fakeBucket, ERROR_PERCENTAGE: 50 } as any,
			ctx,
		);
		await waitOnExecutionContext(ctx);

		expect(response.status).toBe(200);
	});

	it('proxies to configured upstream and writes combined request and response logs to R2', async () => {
		const ticks = 1700000000123;
		vi.stubGlobal('Date', class extends Date {
			static now() {
				return ticks;
			}
		} as unknown as DateConstructor);

		const fetchMock = vi.fn(async (req: Request) => {
			return new Response('upstream-ok', {
				status: 201,
				headers: {
					'x-upstream': 'yes',
					'content-type': 'text/plain; charset=utf-8',
				},
			});
		});
		vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

		const stored = new Map<string, string>();
		const fakeBucket = {
			put: vi.fn(async (key: string, value: unknown) => {
				stored.set(key, String(value ?? ''));
				return { key };
			}),
		} as unknown as R2Bucket;

		const incomingUrl = 'http://incoming.test/api?x=1';
		const request = new IncomingRequest(incomingUrl, {
			method: 'POST',
			headers: {
				'x-req': 'abc',
				'content-type': 'application/json',
			},
			body: JSON.stringify({ hello: 'world' }),
		});

		const ctx = createExecutionContext();
		const response = await worker.fetch(
			request,
			{
				UPSTREAM_BASE_URL: 'https://example.com',
				LOGS_BUCKET: fakeBucket,
			} as any,
			ctx,
		);
		await waitOnExecutionContext(ctx);

		expect(response.status).toBe(201);
		expect(response.headers.get('x-upstream')).toBe('yes');
		expect(await response.text()).toBe('upstream-ok');

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const calledWith = fetchMock.mock.calls[0]?.[0] as Request;
		expect(calledWith.url).toBe('https://example.com/api?x=1');
		expect(calledWith.method).toBe('POST');
		expect(calledWith.headers.get('x-req')).toBe('abc');

		const url = new URL(incomingUrl);
		const readable = buildReadablePrefixFromPathname(url.pathname, 160);
		const urlHash = (await sha256Base64Url(incomingUrl)).slice(0, 16);
		const prefix = `${readable}/2023-11-14T22-13-20.123Z_${urlHash}`;

		expect((fakeBucket as any).put).toHaveBeenCalledTimes(2);
		const keys = Array.from(stored.keys()).sort();
		expect(keys).toEqual([
			`${prefix}/request.txt`,
			`${prefix}/response.txt`,
		]);

		expect(stored.get(`${prefix}/request.txt`)).toContain(`POST ${incomingUrl}`);
		expect(stored.get(`${prefix}/request.txt`)).toContain('x-req: abc');
		expect(stored.get(`${prefix}/request.txt`)).toMatch(/\r\n\r\n\{"hello":"world"\}$/);
		expect(stored.get(`${prefix}/response.txt`)).toContain('201');
		expect(stored.get(`${prefix}/response.txt`)).toContain('x-upstream: yes');
		expect(stored.get(`${prefix}/response.txt`)).toMatch(/\r\n\r\nupstream-ok$/);
	});
});
