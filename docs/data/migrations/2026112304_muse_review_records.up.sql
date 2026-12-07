-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Task Tb0f4-data / correlation b0f4f43b-9067-4d74-b0ba-548931537b22
-- Forward (expand): MuseReviewRecord ledger for the muse-review rollout to
-- Substrate, Swarm, Realm, Ultrathink and OmpOS (Tb0f4): one row per review
-- run, joining the verified Install Muse binary step to the unchanged
-- ReviewResult of src/ship/types.ts and the posted check conclusion.
-- Prepared only; execution is via A11 ephemeral/provisioned databases, never
-- by this agent. No existing table is touched (additive, no lock on
-- populated tables). Runtime source of truth remains muse-review.json per
-- run plus the GitHub check run; rollout coverage stays derived from the 5
-- workflow files. This table provisions the same record in shadow/future
-- persistent stores (contract contracts/muse-review-rollout.data.json).
-- Version id 2026112304 (next after 2026112303): data_migration_check
-- versions by the first numeric segment, so 2026112304 sorts after both
-- 2026.11.23-01 and 2026112303.
-- Rollback: 2026112304_muse_review_records.down.sql
SET lock_timeout = '5s';

CREATE TABLE muse_review_records (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    repo             text NOT NULL
                     CHECK (position('/' in repo) > 1),
    pr_number        integer CHECK (pr_number IS NULL OR pr_number >= 1),
    head_sha         text NOT NULL DEFAULT ''
                     CHECK (head_sha = '' OR head_sha ~ '^[0-9a-f]{40}$'),
    muse_version     text NOT NULL DEFAULT '',
    install_sha256   text NOT NULL DEFAULT ''
                     CHECK (install_sha256 = '' OR install_sha256 ~ '^[0-9a-f]{64}$'),
    install_verified boolean NOT NULL DEFAULT false
                     CHECK (NOT install_verified OR install_sha256 ~ '^[0-9a-f]{64}$'),
    reviewer_ref     text CHECK (reviewer_ref IS NULL OR reviewer_ref ~ '^[0-9a-f]{40}$'),
    source           text NOT NULL DEFAULT 'cli'
                     CHECK (source IN ('pr', 'cli')),
    status           text NOT NULL DEFAULT 'failed'
                     CHECK (status IN ('completed', 'pending', 'unverified', 'timeout', 'failed', 'blocked')),
    score            integer CHECK (score IS NULL OR score BETWEEN 0 AND 5),
    comments         jsonb NOT NULL DEFAULT '[]'::jsonb,
    review_id        text,
    url              text,
    error            text NOT NULL DEFAULT '',
    review_at_ms     bigint NOT NULL DEFAULT 0 CHECK (review_at_ms >= 0),
    check_conclusion text CHECK (check_conclusion IS NULL OR check_conclusion IN ('success', 'failure')),
    correlation_id   text NOT NULL DEFAULT '',
    task_id          text,
    created_at       timestamptz NOT NULL DEFAULT now(),
    CHECK (status <> 'failed' OR score IS NULL),
    CHECK (NOT (status = 'completed' AND score = 5) OR jsonb_array_length(comments) = 0),
    CHECK (NOT (status = 'completed' AND score BETWEEN 0 AND 4) OR jsonb_array_length(comments) > 0),
    CHECK (check_conclusion IS DISTINCT FROM 'success' OR (status = 'completed' AND score = 5))
);

CREATE INDEX idx_muse_review_records_repo_created
    ON muse_review_records (repo, created_at);
