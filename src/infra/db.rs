use std::sync::Arc;

use chrono::{DateTime, Utc};
use rust_decimal::Decimal;
use serde_json::{json, Value};
use sqlx::{FromRow, PgPool, Postgres, Transaction};
use uuid::Uuid;

use crate::{
    app::{AppError, AppResult},
    domain::{
        memory::{
            MemoryReceipt, MemoryRecord, MemoryStatus, MemoryType, NewMemoryRecord, VisibilityScope,
        },
        prediction::{Prediction, PredictionRevision, PredictionStatus},
        provenance::{NewProvenanceRecord, ProvenanceRecord},
    },
    infra::{embedding::EmbeddingProvider, walrus::MemoryBlobStore},
};

#[derive(Clone)]
pub struct Repositories {
    pub pool: PgPool,
    pub blob_store: Arc<dyn MemoryBlobStore>,
    pub embedding_provider: Arc<dyn EmbeddingProvider>,
}

impl Repositories {
    pub fn new(
        pool: PgPool,
        blob_store: Arc<dyn MemoryBlobStore>,
        embedding_provider: Arc<dyn EmbeddingProvider>,
    ) -> Self {
        Self {
            pool,
            blob_store,
            embedding_provider,
        }
    }
}

/// Creates a user, or returns the existing one for a given `external_ref` so a person
/// can re-identify across sessions by a stable handle (the basis for persistent memory).
pub async fn upsert_user(pool: &PgPool, external_ref: Option<&str>) -> AppResult<Uuid> {
    let id = match external_ref.filter(|reference| !reference.trim().is_empty()) {
        Some(reference) => {
            sqlx::query_scalar::<_, Uuid>(
                r#"
                INSERT INTO users (external_ref) VALUES ($1)
                ON CONFLICT (external_ref) DO UPDATE SET external_ref = EXCLUDED.external_ref
                RETURNING id
                "#,
            )
            .bind(reference.trim())
            .fetch_one(pool)
            .await?
        }
        None => {
            sqlx::query_scalar::<_, Uuid>("INSERT INTO users DEFAULT VALUES RETURNING id")
                .fetch_one(pool)
                .await?
        }
    };
    Ok(id)
}

#[derive(Debug, FromRow)]
struct MemoryRecordRow {
    id: Uuid,
    user_id: Uuid,
    session_id: Option<Uuid>,
    memory_type: MemoryType,
    status: MemoryStatus,
    visibility: VisibilityScope,
    claim: String,
    payload: Value,
    confidence: Decimal,
    importance: Decimal,
    sensitivity: String,
    source: String,
    source_ref: Option<String>,
    idempotency_key: Option<String>,
    valid_from: DateTime<Utc>,
    valid_until: Option<DateTime<Utc>>,
    supersedes: Option<Uuid>,
    walrus_blob_id: Option<String>,
    walrus_proof: Option<String>,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
    last_used_at: Option<DateTime<Utc>>,
}

impl From<MemoryRecordRow> for MemoryRecord {
    fn from(row: MemoryRecordRow) -> Self {
        Self {
            id: row.id,
            user_id: row.user_id,
            session_id: row.session_id,
            memory_type: row.memory_type,
            status: row.status,
            visibility: row.visibility,
            claim: row.claim,
            payload: row.payload,
            confidence: row.confidence,
            importance: row.importance,
            sensitivity: row.sensitivity,
            source: row.source,
            source_ref: row.source_ref,
            idempotency_key: row.idempotency_key,
            valid_from: row.valid_from,
            valid_until: row.valid_until,
            supersedes: row.supersedes,
            walrus_blob_id: row.walrus_blob_id,
            walrus_proof: row.walrus_proof,
            created_at: row.created_at,
            updated_at: row.updated_at,
            last_used_at: row.last_used_at,
        }
    }
}

pub async fn create_memory_record(
    tx: &mut Transaction<'_, Postgres>,
    input: &NewMemoryRecord,
) -> AppResult<MemoryRecord> {
    let row = sqlx::query_as::<_, MemoryRecordRow>(
        r#"
        INSERT INTO memory_records (
            user_id, session_id, memory_type, visibility, claim, payload, confidence,
            importance, sensitivity, source, source_ref, idempotency_key, valid_until, supersedes
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
        RETURNING id, user_id, session_id, memory_type, status, visibility, claim, payload,
            confidence, importance, sensitivity, source, source_ref, idempotency_key, valid_from, valid_until,
            supersedes, walrus_blob_id, walrus_proof, created_at, updated_at, last_used_at
        "#,
    )
    .bind(input.user_id)
    .bind(input.session_id)
    .bind(input.memory_type)
    .bind(input.visibility)
    .bind(&input.claim)
    .bind(&input.payload)
    .bind(input.confidence)
    .bind(input.importance)
    .bind(&input.sensitivity)
    .bind(&input.source)
    .bind(&input.source_ref)
    .bind(&input.idempotency_key)
    .bind(input.valid_until)
    .bind(input.supersedes)
    .fetch_one(&mut **tx)
    .await?;

    Ok(row.into())
}

pub async fn attach_walrus_reference(
    tx: &mut Transaction<'_, Postgres>,
    memory_id: Uuid,
    blob_id: &str,
    proof: Option<&str>,
) -> AppResult<MemoryRecord> {
    let row = sqlx::query_as::<_, MemoryRecordRow>(
        r#"
        UPDATE memory_records
        SET walrus_blob_id = $2, walrus_proof = $3
        WHERE id = $1
        RETURNING id, user_id, session_id, memory_type, status, visibility, claim, payload,
            confidence, importance, sensitivity, source, source_ref, idempotency_key, valid_from, valid_until,
            supersedes, walrus_blob_id, walrus_proof, created_at, updated_at, last_used_at
        "#,
    )
    .bind(memory_id)
    .bind(blob_id)
    .bind(proof)
    .fetch_one(&mut **tx)
    .await?;

    Ok(row.into())
}

pub async fn attach_embedding(
    tx: &mut Transaction<'_, Postgres>,
    memory_id: Uuid,
    embedding: Vec<f32>,
) -> AppResult<()> {
    sqlx::query("UPDATE memory_records SET embedding = $2::vector WHERE id = $1")
        .bind(memory_id)
        .bind(vector_literal(&embedding))
        .execute(&mut **tx)
        .await?;
    Ok(())
}

pub async fn create_provenance(
    tx: &mut Transaction<'_, Postgres>,
    input: &NewProvenanceRecord,
) -> AppResult<ProvenanceRecord> {
    Ok(sqlx::query_as::<_, ProvenanceRecord>(
        r#"
        INSERT INTO provenance_records (
            memory_id, user_id, session_id, source_type, source_text, evidence_span,
            extraction_method, extraction_confidence, temporal_validity
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        RETURNING id, memory_id, user_id, session_id, source_type, source_text, evidence_span,
            extraction_method, extraction_confidence, temporal_validity, dispute_status, created_at
        "#,
    )
    .bind(input.memory_id)
    .bind(input.user_id)
    .bind(input.session_id)
    .bind(&input.source_type)
    .bind(&input.source_text)
    .bind(&input.evidence_span)
    .bind(&input.extraction_method)
    .bind(input.extraction_confidence)
    .bind(input.temporal_validity)
    .fetch_one(&mut **tx)
    .await?)
}

pub async fn memory_by_idempotency_key(
    pool: &PgPool,
    user_id: Uuid,
    idempotency_key: Option<&str>,
) -> AppResult<Option<MemoryRecord>> {
    let Some(idempotency_key) = idempotency_key else {
        return Ok(None);
    };

    let row = sqlx::query_as::<_, MemoryRecordRow>(
        r#"
        SELECT id, user_id, session_id, memory_type, status, visibility, claim, payload,
            confidence, importance, sensitivity, source, source_ref, idempotency_key, valid_from, valid_until,
            supersedes, walrus_blob_id, walrus_proof, created_at, updated_at, last_used_at
        FROM memory_records
        WHERE user_id = $1 AND idempotency_key = $2
        "#,
    )
    .bind(user_id)
    .bind(idempotency_key)
    .fetch_optional(pool)
    .await?;

    Ok(row.map(Into::into))
}

pub async fn receipt_for_memory(
    pool: &PgPool,
    memory_id: Uuid,
) -> AppResult<Option<MemoryReceipt>> {
    Ok(sqlx::query_as::<_, MemoryReceipt>(
        r#"
        SELECT id, memory_id, user_id, receipt_text, visibility, created_at
        FROM memory_receipts
        WHERE memory_id = $1
        ORDER BY created_at ASC
        LIMIT 1
        "#,
    )
    .bind(memory_id)
    .fetch_optional(pool)
    .await?)
}

pub async fn create_receipt(
    tx: &mut Transaction<'_, Postgres>,
    memory_id: Uuid,
    user_id: Uuid,
    receipt_text: &str,
    visibility: VisibilityScope,
) -> AppResult<MemoryReceipt> {
    Ok(sqlx::query_as::<_, MemoryReceipt>(
        r#"
        INSERT INTO memory_receipts (memory_id, user_id, receipt_text, visibility)
        VALUES ($1,$2,$3,$4)
        RETURNING id, memory_id, user_id, receipt_text, visibility, created_at
        "#,
    )
    .bind(memory_id)
    .bind(user_id)
    .bind(receipt_text)
    .bind(visibility)
    .fetch_one(&mut **tx)
    .await?)
}

pub async fn recall_memories(
    pool: &PgPool,
    user_id: Uuid,
    memory_types: &[MemoryType],
    include_public: bool,
    query: &str,
    limit: i64,
) -> AppResult<Vec<MemoryRecord>> {
    let visibility_filter = if include_public {
        vec![VisibilityScope::Private, VisibilityScope::PublicReceipt]
    } else {
        vec![VisibilityScope::Private]
    };

    let rows = sqlx::query_as::<_, MemoryRecordRow>(
        r#"
        SELECT id, user_id, session_id, memory_type, status, visibility, claim, payload,
            confidence, importance, sensitivity, source, source_ref, idempotency_key, valid_from, valid_until,
            supersedes, walrus_blob_id, walrus_proof, created_at, updated_at, last_used_at
        FROM memory_records
        WHERE user_id = $1
          AND status = 'active'
          AND memory_type = ANY($2)
          AND visibility = ANY($3)
          AND (valid_until IS NULL OR valid_until > now())
          AND (
            claim ILIKE '%' || $4 || '%'
            OR payload::text ILIKE '%' || $4 || '%'
          )
        ORDER BY importance DESC, confidence DESC, created_at DESC
        LIMIT $5
        "#,
    )
    .bind(user_id)
    .bind(memory_types)
    .bind(&visibility_filter)
    .bind(query)
    .bind(limit)
    .fetch_all(pool)
    .await?;

    Ok(rows.into_iter().map(Into::into).collect())
}

#[derive(Debug, FromRow)]
struct ScoredMemoryRecordRow {
    id: Uuid,
    user_id: Uuid,
    session_id: Option<Uuid>,
    memory_type: MemoryType,
    status: MemoryStatus,
    visibility: VisibilityScope,
    claim: String,
    payload: Value,
    confidence: Decimal,
    importance: Decimal,
    sensitivity: String,
    source: String,
    source_ref: Option<String>,
    idempotency_key: Option<String>,
    valid_from: DateTime<Utc>,
    valid_until: Option<DateTime<Utc>>,
    supersedes: Option<Uuid>,
    walrus_blob_id: Option<String>,
    walrus_proof: Option<String>,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
    last_used_at: Option<DateTime<Utc>>,
    score: f64,
}

impl From<ScoredMemoryRecordRow> for (MemoryRecord, f64) {
    fn from(row: ScoredMemoryRecordRow) -> Self {
        let score = row.score;
        (
            MemoryRecord {
                id: row.id,
                user_id: row.user_id,
                session_id: row.session_id,
                memory_type: row.memory_type,
                status: row.status,
                visibility: row.visibility,
                claim: row.claim,
                payload: row.payload,
                confidence: row.confidence,
                importance: row.importance,
                sensitivity: row.sensitivity,
                source: row.source,
                source_ref: row.source_ref,
                idempotency_key: row.idempotency_key,
                valid_from: row.valid_from,
                valid_until: row.valid_until,
                supersedes: row.supersedes,
                walrus_blob_id: row.walrus_blob_id,
                walrus_proof: row.walrus_proof,
                created_at: row.created_at,
                updated_at: row.updated_at,
                last_used_at: row.last_used_at,
            },
            score,
        )
    }
}

pub async fn recall_memories_by_vector(
    pool: &PgPool,
    user_id: Uuid,
    memory_types: &[MemoryType],
    include_public: bool,
    embedding: Vec<f32>,
    limit: i64,
) -> AppResult<Vec<(MemoryRecord, f64)>> {
    let visibility_filter = if include_public {
        vec![VisibilityScope::Private, VisibilityScope::PublicReceipt]
    } else {
        vec![VisibilityScope::Private]
    };

    let rows = sqlx::query_as::<_, ScoredMemoryRecordRow>(
        r#"
        SELECT id, user_id, session_id, memory_type, status, visibility, claim, payload,
            confidence, importance, sensitivity, source, source_ref, idempotency_key, valid_from, valid_until,
            supersedes, walrus_blob_id, walrus_proof, created_at, updated_at, last_used_at,
            (
                1.0 - (embedding <=> $4::vector)
                + (importance::float8 * 0.25)
                + (confidence::float8 * 0.15)
            ) AS score
        FROM memory_records
        WHERE user_id = $1
          AND status = 'active'
          AND memory_type = ANY($2)
          AND visibility = ANY($3)
          AND (valid_until IS NULL OR valid_until > now())
          AND embedding IS NOT NULL
        ORDER BY score DESC, created_at DESC
        LIMIT $5
        "#,
    )
    .bind(user_id)
    .bind(memory_types)
    .bind(&visibility_filter)
    .bind(vector_literal(&embedding))
    .bind(limit)
    .fetch_all(pool)
    .await?;

    Ok(rows.into_iter().map(Into::into).collect())
}

fn vector_literal(embedding: &[f32]) -> String {
    let values = embedding
        .iter()
        .map(|value| value.to_string())
        .collect::<Vec<_>>()
        .join(",");
    format!("[{values}]")
}

pub async fn match_kickoff(pool: &PgPool, match_id: Uuid) -> AppResult<DateTime<Utc>> {
    let kickoff =
        sqlx::query_scalar::<_, DateTime<Utc>>("SELECT kickoff_at FROM matches WHERE id = $1")
            .bind(match_id)
            .fetch_optional(pool)
            .await?
            .ok_or(AppError::NotFound("match"))?;
    Ok(kickoff)
}

pub async fn predicted_winner_team_id(
    pool: &PgPool,
    match_id: Uuid,
    home_score: i32,
    away_score: i32,
) -> AppResult<Option<Uuid>> {
    if home_score == away_score {
        return Ok(None);
    }

    let column = if home_score > away_score {
        "home_team_id"
    } else {
        "away_team_id"
    };
    let sql = format!("SELECT {column} FROM matches WHERE id = $1");
    Ok(sqlx::query_scalar::<_, Option<Uuid>>(&sql)
        .bind(match_id)
        .fetch_optional(pool)
        .await?
        .flatten())
}

#[derive(Debug, FromRow)]
struct PredictionRow {
    id: Uuid,
    user_id: Uuid,
    match_id: Uuid,
    status: PredictionStatus,
    canonical_revision_id: Option<Uuid>,
    created_at: DateTime<Utc>,
}

impl From<PredictionRow> for Prediction {
    fn from(row: PredictionRow) -> Self {
        Self {
            id: row.id,
            user_id: row.user_id,
            match_id: row.match_id,
            status: row.status,
            canonical_revision_id: row.canonical_revision_id,
            created_at: row.created_at,
        }
    }
}

pub async fn upsert_prediction(
    tx: &mut Transaction<'_, Postgres>,
    user_id: Uuid,
    match_id: Uuid,
) -> AppResult<Prediction> {
    let row = sqlx::query_as::<_, PredictionRow>(
        r#"
        INSERT INTO predictions (user_id, match_id)
        VALUES ($1,$2)
        ON CONFLICT (user_id, match_id) DO UPDATE SET user_id = EXCLUDED.user_id
        RETURNING id, user_id, match_id, status, canonical_revision_id, created_at
        "#,
    )
    .bind(user_id)
    .bind(match_id)
    .fetch_one(&mut **tx)
    .await?;
    Ok(row.into())
}

pub async fn current_canonical_revision(
    pool: &PgPool,
    prediction_id: Uuid,
) -> AppResult<Option<PredictionRevision>> {
    Ok(sqlx::query_as::<_, PredictionRevision>(
        r#"
        SELECT id, prediction_id, memory_id, predicted_home_score, predicted_away_score,
            predicted_winner_team_id, confidence, reasoning, submitted_at, valid_until,
            supersedes_revision_id, idempotency_key, is_canonical
        FROM prediction_revisions
        WHERE prediction_id = $1 AND is_canonical = true
        "#,
    )
    .bind(prediction_id)
    .fetch_optional(pool)
    .await?)
}

pub async fn create_prediction_revision(
    tx: &mut Transaction<'_, Postgres>,
    prediction_id: Uuid,
    memory_id: Uuid,
    predicted_home_score: i32,
    predicted_away_score: i32,
    predicted_winner_team_id: Option<Uuid>,
    confidence: Decimal,
    reasoning: Option<&str>,
    valid_until: DateTime<Utc>,
    supersedes_revision_id: Option<Uuid>,
    idempotency_key: Option<&str>,
) -> AppResult<PredictionRevision> {
    sqlx::query(
        "UPDATE prediction_revisions SET is_canonical = false WHERE prediction_id = $1 AND is_canonical = true",
    )
    .bind(prediction_id)
    .execute(&mut **tx)
    .await?;

    let revision = sqlx::query_as::<_, PredictionRevision>(
        r#"
        INSERT INTO prediction_revisions (
            prediction_id, memory_id, predicted_home_score, predicted_away_score,
            predicted_winner_team_id, confidence, reasoning, valid_until,
            supersedes_revision_id, idempotency_key, is_canonical
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,true)
        RETURNING id, prediction_id, memory_id, predicted_home_score, predicted_away_score,
            predicted_winner_team_id, confidence, reasoning, submitted_at, valid_until,
            supersedes_revision_id, idempotency_key, is_canonical
        "#,
    )
    .bind(prediction_id)
    .bind(memory_id)
    .bind(predicted_home_score)
    .bind(predicted_away_score)
    .bind(predicted_winner_team_id)
    .bind(confidence)
    .bind(reasoning)
    .bind(valid_until)
    .bind(supersedes_revision_id)
    .bind(idempotency_key)
    .fetch_one(&mut **tx)
    .await?;

    sqlx::query("UPDATE predictions SET canonical_revision_id = $2 WHERE id = $1")
        .bind(prediction_id)
        .bind(revision.id)
        .execute(&mut **tx)
        .await?;

    Ok(revision)
}

pub async fn prediction_revision_by_idempotency_key(
    pool: &PgPool,
    prediction_id: Uuid,
    idempotency_key: Option<&str>,
) -> AppResult<Option<PredictionRevision>> {
    let Some(idempotency_key) = idempotency_key else {
        return Ok(None);
    };

    Ok(sqlx::query_as::<_, PredictionRevision>(
        r#"
        SELECT id, prediction_id, memory_id, predicted_home_score, predicted_away_score,
            predicted_winner_team_id, confidence, reasoning, submitted_at, valid_until,
            supersedes_revision_id, idempotency_key, is_canonical
        FROM prediction_revisions
        WHERE prediction_id = $1 AND idempotency_key = $2
        "#,
    )
    .bind(prediction_id)
    .bind(idempotency_key)
    .fetch_optional(pool)
    .await?)
}

pub async fn prediction_by_id(pool: &PgPool, prediction_id: Uuid) -> AppResult<Option<Prediction>> {
    let row = sqlx::query_as::<_, PredictionRow>(
        r#"
        SELECT id, user_id, match_id, status, canonical_revision_id, created_at
        FROM predictions
        WHERE id = $1
        "#,
    )
    .bind(prediction_id)
    .fetch_optional(pool)
    .await?;
    Ok(row.map(Into::into))
}

pub async fn memory_by_id(pool: &PgPool, memory_id: Uuid) -> AppResult<Option<MemoryRecord>> {
    let row = sqlx::query_as::<_, MemoryRecordRow>(
        r#"
        SELECT id, user_id, session_id, memory_type, status, visibility, claim, payload,
            confidence, importance, sensitivity, source, source_ref, idempotency_key, valid_from, valid_until,
            supersedes, walrus_blob_id, walrus_proof, created_at, updated_at, last_used_at
        FROM memory_records
        WHERE id = $1
        "#,
    )
    .bind(memory_id)
    .fetch_optional(pool)
    .await?;
    Ok(row.map(Into::into))
}

/// Lists a user's active memories newest-first, for the "what I remember" panel.
pub async fn list_memories(
    pool: &PgPool,
    user_id: Uuid,
    limit: i64,
) -> AppResult<Vec<MemoryRecord>> {
    let rows = sqlx::query_as::<_, MemoryRecordRow>(
        r#"
        SELECT id, user_id, session_id, memory_type, status, visibility, claim, payload,
            confidence, importance, sensitivity, source, source_ref, idempotency_key, valid_from, valid_until,
            supersedes, walrus_blob_id, walrus_proof, created_at, updated_at, last_used_at
        FROM memory_records
        WHERE user_id = $1 AND status = 'active'
        ORDER BY created_at DESC
        LIMIT $2
        "#,
    )
    .bind(user_id)
    .bind(limit)
    .fetch_all(pool)
    .await?;
    Ok(rows.into_iter().map(Into::into).collect())
}

pub fn prediction_payload(
    match_id: Uuid,
    home_score: i32,
    away_score: i32,
    predicted_winner_team_id: Option<Uuid>,
    confidence: Decimal,
    reasoning: Option<&str>,
) -> Value {
    json!({
        "match_id": match_id,
        "predicted_home_score": home_score,
        "predicted_away_score": away_score,
        "predicted_winner_team_id": predicted_winner_team_id,
        "confidence": confidence.to_string(),
        "reasoning": reasoning,
    })
}
