-- 0001_prompt_hypertables.sql — Ultrathink Continuum Upgrade W3 (ULTRATHINK-163)
--
-- Original + uplifted prompts databased for historical tracking, in a
-- dedicated `ultrathink` schema of the Substrate TimescaleDB (Texas
-- substrate-prod-pg, database `substrate`). Append-only by design and
-- by writer discipline (the prompt store only INSERTs; a replayed
-- session insert is ON CONFLICT DO NOTHING): rows are never updated or
-- deleted, and retention is keep-indefinitely (no retention policy is
-- created here, deliberately).
--
-- Versioned migration: apply once, in order, with psql against the
-- substrate database, e.g.
--   psql "$SUBSTRATE_PG_URL" -f services/ultrathink/migrations/0001_prompt_hypertables.sql
-- Every statement is idempotent, so a re-apply is a no-op.

BEGIN;

CREATE EXTENSION IF NOT EXISTS timescaledb;

CREATE SCHEMA IF NOT EXISTS ultrathink;

CREATE TABLE IF NOT EXISTS ultrathink.prompt_records (
	session_id       text        NOT NULL,
	created_at       timestamptz NOT NULL,
	original_prompt  text        NOT NULL,
	uplifted_spec    text,
	graph_payload    jsonb,
	verdict          text        NOT NULL,
	host             text,
	engine           text,
	model_resolution jsonb,
	source           text        NOT NULL DEFAULT 'engine',
	recorded_at      timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (session_id, created_at)
);

SELECT create_hypertable('ultrathink.prompt_records', 'created_at', if_not_exists => TRUE);

CREATE INDEX IF NOT EXISTS prompt_records_session_idx
	ON ultrathink.prompt_records (session_id, created_at DESC);

COMMIT;
