ALTER TABLE memory_records
    ADD COLUMN idempotency_key TEXT;

CREATE UNIQUE INDEX memory_records_user_idempotency_idx
    ON memory_records(user_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

ALTER TABLE prediction_revisions
    ADD COLUMN idempotency_key TEXT;

CREATE UNIQUE INDEX prediction_revisions_prediction_idempotency_idx
    ON prediction_revisions(prediction_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;
