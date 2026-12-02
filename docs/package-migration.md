# Package architecture and release procedure

## Architecture

- `packages/api` owns the `factorize` Worker, JSON API, MCP server, database migrations, schedules, and provider webhooks.
- `packages/app` is the static React frontend. It calls the same documented `/api/v1` operations as external clients.
- `packages/api-client` is generated from `packages/docs/openapi.yaml` and has no application implementation dependencies.

Application HTML belongs to the static frontend. Backend auth, OAuth, MCP,
webhook, health, and internal protocol routes remain in their existing
namespaces. Every JSON application operation is documented in OpenAPI and
registered in `packages/api/src/protected-api.ts`.

## API and schema changes

1. Add or change an authorized and validated API operation in the executable API catalog.
2. Add a forward-only D1 migration in `packages/api/d1-migrations` for production schema changes. Test against an isolated local D1 database. PostgreSQL fixtures still use the local Drizzle schema and `packages/api/migrations`.
3. Run `npm run generate` to refresh the OpenAPI document, API client, and embedded workflow Skills.
4. Update the browser frontend to call the documented API client operation.
5. Add or retain focused contract, tenant-boundary, browser, and database coverage for the changed behavior. Delete tests for retired features rather than keeping dead compatibility expectations.

Events are versioned definitions with durable occurrences. Triggers belong to
one Event and publish occurrences from configured input sources. MCP update
notifications indicate that stored occurrence data is ready to read; they are
not the persistence mechanism.

## Local development and validation

Use Node 24.21.0 and npm 11.19.0. After a clean checkout run `npm ci`. For full
local validation, use the image and isolated database described in
[`factorize-validation-runner.md`](factorize-validation-runner.md), then run
`npm run test:local`. This applies migrations and runs the complete root suite.
Never point validation at production or a shared database.

Run `npm run generate`, `npm run check:boundaries`, `npm run build:app`, and
`npm run validate --workspace=factorize-docs` during focused development as
appropriate. The root suite remains the complete handoff gate.

## Release and rollback

Deploy the Worker and its additive API contract before deploying static
frontend assets. Keep the Worker identity, bindings, scheduler Durable Object,
OAuth data, and migration history stable. Each release ships its own frontend
build. Open tabs check the app shell on focus and every minute while visible,
then reload the current URL when the build changes. Tabs opened before build
detection was added may need one manual refresh.

The production workflow applies pending migrations to `factorize-production` before deploying the Worker.

Before static cutover, confirm the API contract marker and run the public
routing checks. After deployment, verify static deep links, immutable assets,
API ownership, MCP/OAuth routes, and security/cache headers. For rollback,
select a compatible Cloudflare Worker version with its bundled frontend assets.
Verify public routing and the AWS issuer after rollback. Keep applied database
migrations and production data intact.
