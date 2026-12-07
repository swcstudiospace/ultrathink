-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Task Tb0f4-data / correlation b0f4f43b-9067-4d74-b0ba-548931537b22
-- Rollback for 2026112304: removes only the table the forward created.
-- The DROP is confined to the rollback path (L2 additive forward is safe).
SET lock_timeout = '5s';

DROP TABLE IF EXISTS muse_review_records;
