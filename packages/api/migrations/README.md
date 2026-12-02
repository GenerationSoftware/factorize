# Local PostgreSQL validation migrations

Production uses the `DB` Cloudflare D1 binding and the migrations in
[`../d1-migrations`](../d1-migrations). This directory retains the PostgreSQL
schema and migration history used by the remaining local validation suites.
Use an isolated local database for these commands.

```bash
DATABASE_URL=postgresql://... npm run db:migrate --workspace=factorize
DATABASE_URL=postgresql://... npm run db:verify --workspace=factorize
```

The initial schema deliberately excludes the inert legacy `pipes`,
`deliveries`, and `flow_events` tables. Every application-owned relationship
uses a tenant-qualified key so a child row cannot reference another tenant's
record. Native sessions live in object storage. `run_artifacts` records exact
keys and checksums, while `run_trace_events` is the bounded projection used by
the cursor-paginated UI and PostgreSQL search.

X app secrets and OAuth tokens use the tenant-scoped encrypted payload in
`x_connections`; connection metadata queries never return that payload. Revoked
X connection IDs remain as secret-cleared tombstones so an old run selection
cannot be revived by reusing an ID.

The destructive artifact cutover is `0002`; `0003` completes runtime queue
ownership by binding deferred GitHub verification to an exact trigger.
