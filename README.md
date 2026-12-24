# shrill-sky-90dd

Cloudflare Worker that forwards incoming HTTP requests to an upstream API and writes request/response logs to an R2 bucket.

## What it does

- Proxies every request to `UPSTREAM_BASE_URL` while preserving method, headers, query string, and request body.
- Rewrites protocol/host/path to the configured upstream base.
- Returns the upstream response to the caller.
- When `ERROR_PERCENTAGE` triggers an injected error, still forwards the request
  and logs the original upstream response, but returns status `500` with the
  upstream headers and `Internal Server Error` instead of the upstream body.
- Asynchronously stores one request log and one response log in R2 for each
  completed exchange. The request log is written while the upstream call is in
  progress; the response log is written when the upstream response is available.
  Each file contains a start line and headers, a blank line, then the
  UTF-8-decoded body (which may be empty):
  - `request.txt`
  - `response.txt`

The files use CRLF between the start line and headers and before the body.
They reconstruct HTTP-style text rather than preserving the original wire
representation. Existing objects using the previous four filenames are not
modified and remain available until their bucket lifecycle deletes them.

Each log set is written under a deterministic prefix based on request path + timestamp + URL hash.
The timestamp uses UTC ISO 8601 with colons replaced by hyphens for URL-friendly keys, preserving milliseconds:
`api/2026-10-03T00-45-16.895Z_<url-hash>/request.txt`.

When `LOG_PATH_HEADER` is configured and the request includes a non-empty value
for that header, the value becomes the first segment of the R2 log path:
`<tenant-id>/<request-path>/<timestamp>_<url-hash>/request.txt` (and the
corresponding `response.txt`). Header names are case-insensitive, and tenant IDs use
the same path-segment sanitization as request paths: characters outside
`a-z`, `A-Z`, `0-9`, `.`, `_`, and `-` become underscores, leading/trailing
underscores are removed, and an empty sanitized segment becomes `root`.
If the setting or header value is absent or empty, the existing log path is
unchanged. The upstream URL and forwarded headers are unaffected.

## Tech stack

- Cloudflare Workers
- Cloudflare R2
- TypeScript
- Wrangler
- Vitest

## Prerequisites

- Node.js 22+ and npm
- A Cloudflare account
- Wrangler CLI (installed via project dependencies)
- An R2 bucket for logs

## Setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Authenticate Wrangler:

   ```bash
   npx wrangler login
   ```

3. Create an R2 bucket (or use an existing one):

   ```bash
   npx wrangler r2 bucket create shrill-sky-90dd-logs
   ```

4. Configure `wrangler.jsonc`:
   - Set `vars.UPSTREAM_BASE_URL` to your upstream API base URL.
   - Set `r2_buckets[0].bucket_name` to your R2 bucket name.

Current required bindings/config:

- `UPSTREAM_BASE_URL` (string)
- `LOGS_BUCKET` (R2 bucket binding)

Optional config: `LOG_PATH_HEADER` (string) selects the request header used to
group R2 logs by company/tenant.
`ERROR_PERCENTAGE` (number, default `0`) controls the percentage of responses
replaced with an injected error; `100` replaces every response. Forwarding and
logging are unaffected.

## Run locally

```bash
npm run dev
```

By default Wrangler serves the worker at `http://localhost:8787`.

## Deploy

The default deployment remains `shrill-sky-90dd`, pointing to QuickBooks and
using `shrill-sky-90dd-logs`:

```bash
npm run deploy
```

### Named environments

Three additional environments deploy the same code as separate Workers with
isolated R2 log buckets. Environment names are case-sensitive.

| Environment | Worker name | Upstream base URL | R2 log bucket |
| --- | --- | --- | --- |
| `Qbo` | `shrill-sky-90dd-qbo` | `https://quickbooks.api.intuit.com` | `shrill-sky-90dd-qbo-logs` |
| `Xero` | `shrill-sky-90dd-xero` | `https://api.xero.com` | `shrill-sky-90dd-xero-logs` |
| `SageCloud` | `shrill-sky-90dd-sagecloud` | `https://api.accounting.sage.com/` | `shrill-sky-90dd-sagecloud-logs` |

Each environment explicitly defines `UPSTREAM_BASE_URL`, `ERROR_PERCENTAGE`
(initially `0`), and `LOGS_BUCKET` because variables and bindings are not
inherited from the default configuration.

`Xero` also sets `LOG_PATH_HEADER` to `Xero-tenant-id`, and `SageCloud` sets it
to `x-business`. QBO and the default environment leave it unset because the
company ID is already in the URL. Only the configured header is checked, so
another provider's header cannot affect log grouping.

Worker names are explicitly lowercase to meet Cloudflare's naming requirements.
The three named-environment buckets have lifecycle rules to delete all objects
after 14 days, while preserving the default seven-day incomplete multipart
upload cleanup. These rules are configured on the buckets, not in Wrangler.
Deletion is asynchronous and typically occurs within 24 hours of expiration.

Create the buckets once before the first deployment:

```bash
npx wrangler r2 bucket create shrill-sky-90dd-qbo-logs
npx wrangler r2 bucket create shrill-sky-90dd-xero-logs
npx wrangler r2 bucket create shrill-sky-90dd-sagecloud-logs
```

Deploy each environment:

```bash
npm run deploy -- --env Qbo
npm run deploy -- --env Xero
npm run deploy -- --env SageCloud
```

For local development, use `npm run dev -- --env Qbo` (or the other environment
names).

### Cloudflare Workers Builds

After the initial deployments, connect the same repository to each new Worker
under **Settings > Builds**, with production branch `master` and the repository
root as the root directory. Leave the build command empty; Wrangler bundles the
TypeScript.

Set each Worker's deploy command to the matching `npm run deploy -- --env ...`
command above. Leave the existing Worker's deploy command as `npm run deploy`.
Pushes to `master` will then trigger independent deployments for all connected
Workers.

If preview builds are enabled, also add the matching `--env Qbo`, `--env Xero`,
or `--env SageCloud` flag to the preview command. For example,
`npx wrangler preview --env Qbo`; if using `npx wrangler versions upload`,
append the same environment flag to that command instead.

The default Worker and each named environment have an explicit `previews`
block for `wrangler preview`. Previews intentionally use the same upstream URLs
and production R2 log buckets as their corresponding production Workers, with
`ERROR_PERCENTAGE` set to `0` and the same tenant-header configuration.
Preview requests therefore reach the real upstream APIs and write logs into
the production buckets; they are not isolated from production resources.

Keep runtime variables and bindings in `wrangler.jsonc`; build variables are
only available during CI, not at runtime. Configure any runtime secrets
separately for each Worker.

## Test

```bash
npm test -- --run
```

## Project structure

```text
src/index.ts        Worker proxy and logging logic
test/index.spec.ts  Worker behavior tests
wrangler.jsonc      Worker + binding configuration
```
