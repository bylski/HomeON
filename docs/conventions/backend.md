# Backend services

## Module layout

Each service is split into feature modules (e.g. `src/discovery/`). A module has these layers:

```
src/<module>/
  index.ts          wiring: Express router + MQTT/AMQP listeners -> handlers
  handlers/         entry points: parse the request/event, call services, send the response
  services/         business logic (e.g. "upsert a discovered device and its components")
  repository/       all database access; returns DTOs, never raw rows
  mappers.ts        db row -> DTO conversions (toXxxDTO)
  types.ts          module-internal types and shared query shapes (e.g. FULL_DEVICE_WITH)
```

## Layer rules

- Calls only go downwards, one layer at a time: `index` -> `handlers` -> `services` ->
  `repository` -> `db`. **No layer is skipped**: a handler always calls a service, even when the
  service only passes the call through (`getAllDevices = () => getAllFullDevices()`). Every module
  then has the same shape, and new logic always has an obvious home.
- Handlers never import repositories, `db` or Drizzle. Services never import Express, handlers, or
  the `db` instance; they may import db schema **types** (`NewDevice`) to build rows.
- Only repositories touch Drizzle. Anything they return to other layers is a DTO from
  `contract/`, built with a mapper. Repositories never import handlers, services or Express.
- These import rules are enforced by ESLint (see [tooling.md](tooling.md)).
- Nullable database columns become optional DTO fields (`null` -> `undefined`) inside mappers.
- Cross-cutting infrastructure (MQTT and AMQP clients, db instance, env config) lives at the
  service's `src/` root (`src/mqtt/`, `src/amqp/`, `src/db/`), not inside feature modules.
- A service without a database, like the MQTT-AMQP bridge, has no `repository/` layer and no `db`.
  Its modules go `index` -> `handlers` -> `services`, with the same rules.
- An AMQP consumer's ack, retry and dead-lettering live in the `src/amqp/` wrapper. Handlers stay
  plain and throw on failure; the wrapper decides whether the failure is temporary or permanent.
  A database that is down, missing, not migrated, read-only or refuses the login is temporary,
  because no message could be stored then. Every other failure is permanent, so an unexpected one
  cannot block the queue.

## Entry point

A service starts in three steps, split so tests can use each one on its own:

- `src/main.ts`: loads envs and runs `start()` through `runService`, which calls `stop()` on
  `SIGTERM` and `SIGINT`. It also closes what lives as long as the process, such as the database
  pool. Nothing else imports it.
- `src/server.ts`: `start(port)` connects the brokers (MQTT, AMQP), registers listeners, starts
  HTTP and returns `stop()`. A service with a database first waits until it is reachable and
  migrated, retrying and logging, so it never consumes a message it cannot store.
- `src/app.ts`: `createApp()` builds the Express app without side effects. A service with no REST
  API beyond a health check may skip it.

## Database (Drizzle + Postgres)

- Schema changes go through migrations: after changing `src/db/schema/`, run `pnpm db:generate`
  and commit the new folder in `drizzle/`. Never edit a committed migration; add a new one.
  `pnpm db:migrate` applies pending migrations. Services never migrate by themselves; one that is
  started too early waits for the migration.

- Table schemas live in `src/db/schema/<table>.ts`, one table per file, with relations in
  `src/db/relations/`.
- Define tables with `snakeCase.table(...)` from `@home-on/drizzle`. TS fields are camelCase;
  database tables and columns are snake_case.
- Every schema file exports the inferred row types:
  ```ts
  export type Device = typeof devices.$inferSelect
  export type NewDevice = typeof devices.$inferInsert
  ```
- Upserts use `onConflictDoUpdate` with `prepareUpdateOnConflictSet`, listing explicitly which
  columns may be updated.
- Writes that touch more than one table run in a transaction (`db.transaction`).
- Type relational query results with `QueryWith` / `QueryResult` from `src/db/types.ts`.
