# WellTaut Edge Rules API (Hono + Cloudflare Workers)

This reference app runs `@welltaut/core` on Cloudflare Workers with Hono and no `nodejs_compat` flag.

It executes the shared invoice schema in `apps/shared/invoice-schema.ts`, the same schema used by the Angular and React invoice demos.

## Endpoints

- `GET /health`: returns `{ "status": "ok" }`.
- `POST /evaluate`: evaluates invoice inputs and line items in a single transaction batch and returns `{ values, errors, changeSet, state }`.
- `POST /explain`: evaluates the same request with tracing enabled and returns `{ explanation, trace }` for the requested field `path`.
- Unexpected runtime errors return a sanitized JSON `500` response with `ApiErrorCode.InternalError` (`INTERNAL_ERROR`).

In the unreleased 0.3 changes, `/evaluate` returns a V2 `state`. The endpoint
still assigns dense slots in request order. The keys in `state.order.items`
follow that order. Upgrade snapshot readers before storing these responses
for replay. See the [migration guide](../../../docs/MIGRATION-0.3.md).

For multi-row requests, `trace.evaluatedPaths` records each calculation the
engine performed. Several edits can share one evaluation of the invoice total.

## Example Request

```json
{
  "items": [
    { "description": "Architecture Review", "quantity": 10, "unitPrice": "150" },
    { "description": "Implementation", "quantity": 5, "unitPrice": "100" }
  ],
  "inputs": {
    "discountRate": "0.1"
  },
  "clock": 1773576000000,
  "timeZone": "UTC",
  "idPrefix": "invoice-req"
}
```

## Scripts

- `pnpm run test`: runs Hono `app.request()` integration and portability tests.
- `pnpm run build`: bundles `src/index.ts` as a platform-neutral ESM Worker bundle in `dist/index.mjs`.
- `pnpm run dev`: starts local Workers development via Wrangler.

Monetary amounts and rates use decimal strings in both request and response JSON. Quantity remains a JSON number.
