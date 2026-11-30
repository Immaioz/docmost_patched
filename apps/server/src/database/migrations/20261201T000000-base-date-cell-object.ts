import { Kysely, sql } from 'kysely';

// Upstream's calendar/form client writes date cells as {start, end}; older
// bases store a scalar string. Both shapes must work for filters and sorting.
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE OR REPLACE FUNCTION base_cell_timestamptz(cells jsonb, prop text)
    RETURNS timestamptz LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
    AS $$
      DECLARE raw text;
      BEGIN
        raw := CASE
          WHEN jsonb_typeof(cells -> prop) = 'object'
            THEN cells #>> ARRAY[prop, 'start']
          ELSE cells ->> prop
        END;
        BEGIN
          RETURN raw::timestamptz;
        EXCEPTION WHEN others THEN
          RETURN NULL;
        END;
      END;
    $$
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE OR REPLACE FUNCTION base_cell_timestamptz(cells jsonb, prop text)
    RETURNS timestamptz LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
    AS $$
      BEGIN RETURN (cells->>prop::text)::timestamptz;
      EXCEPTION WHEN others THEN RETURN NULL; END;
    $$
  `.execute(db);
}
