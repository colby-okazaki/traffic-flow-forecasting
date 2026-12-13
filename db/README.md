# Database migrations

The schema lives in versioned SQL files in `migrations/`, applied in order by [dbmate](https://github.com/amacneil/dbmate). dbmate records each applied version in a `schema_migrations` table, so every migration runs exactly once per database, inside a transaction.

`docker compose up` runs the `migrate` service first, which applies any pending migrations and exits. The API, the ingestion jobs and the forecast worker start only after it succeeds.

Each file has an `up` section and a `down` section that undoes it:

```sql
-- migrate:up
ALTER TABLE readings ADD COLUMN example TEXT;

-- migrate:down
ALTER TABLE readings DROP COLUMN example;
```

## Adding a migration

Create the next numbered file, for example `migrations/003_add_example.sql`, with both sections. Never edit a migration that has already been applied anywhere; add a new one instead.

Apply it to the local stack:

```bash
docker compose run --rm migrate
```

Roll back the most recent migration:

```bash
docker compose run --rm migrate --no-dump-schema rollback
```

See which migrations are applied:

```bash
docker compose run --rm migrate status
```

CI applies every migration, rolls them all back and applies them again, so a broken `down` section fails the build.
