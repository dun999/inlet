use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    app::{AppError, AppResult},
    domain::{
        memory::{
            MemoryReceipt, MemoryRecord, MemoryType, NewMemoryRecord, RecallHit, RecallQuery,
            VisibilityScope,
        },
        provenance::NewProvenanceRecord,
    },
    infra::{
        db::{self, Repositories},
        embedding::embedding_text,
    },
};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WriteMemoryInput {
    pub user_id: Uuid,
    pub session_id: Option<Uuid>,
    pub memory_type: MemoryType,
    pub visibility: VisibilityScope,
    pub claim: String,
    pub payload: Value,
    pub confidence: Decimal,
    pub importance: Decimal,
    pub sensitivity: String,
    pub source: String,
    pub source_ref: Option<String>,
    pub idempotency_key: Option<String>,
    pub source_text: Option<String>,
    pub evidence_span: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WriteMemoryOutput {
    pub memory: MemoryRecord,
    pub receipt: MemoryReceipt,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VerifyMemoryOutput {
    pub memory_id: Uuid,
    pub walrus_blob_id: Option<String>,
    pub verified: bool,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RestoreMemoryOutput {
    pub memory_id: Uuid,
    pub walrus_blob_id: Option<String>,
    pub verified: bool,
    pub embedding_rebuilt: bool,
}

#[derive(Clone)]
pub struct MemoryService {
    repos: Repositories,
}

impl MemoryService {
    pub fn new(repos: Repositories) -> Self {
        Self { repos }
    }

    pub async fn write_memory(&self, input: WriteMemoryInput) -> AppResult<WriteMemoryOutput> {
        if let Some(memory) = db::memory_by_idempotency_key(
            &self.repos.pool,
            input.user_id,
            input.idempotency_key.as_deref(),
        )
        .await?
        {
            if let Some(receipt) = db::receipt_for_memory(&self.repos.pool, memory.id).await? {
                return Ok(WriteMemoryOutput { memory, receipt });
            }
        }

        let mut tx = self.repos.pool.begin().await?;
        let mut memory = db::create_memory_record(
            &mut tx,
            &NewMemoryRecord {
                user_id: input.user_id,
                session_id: input.session_id,
                memory_type: input.memory_type,
                visibility: input.visibility,
                claim: input.claim.clone(),
                payload: input.payload.clone(),
                confidence: input.confidence,
                importance: input.importance,
                sensitivity: input.sensitivity,
                source: input.source.clone(),
                source_ref: input.source_ref,
                idempotency_key: input.idempotency_key,
                valid_until: None,
                supersedes: None,
            },
        )
        .await?;

        let envelope = memory_envelope(&memory);
        let blob = self
            .repos
            .blob_store
            .write_memory_blob(memory.id, &envelope)
            .await?;
        memory =
            db::attach_walrus_reference(&mut tx, memory.id, &blob.blob_id, blob.proof.as_deref())
                .await?;

        let embedding = self
            .repos
            .embedding_provider
            .embed(&embedding_text(&memory.claim, &memory.payload))
            .await?;
        db::attach_embedding(&mut tx, memory.id, embedding).await?;

        db::create_provenance(
            &mut tx,
            &NewProvenanceRecord {
                memory_id: memory.id,
                user_id: input.user_id,
                session_id: input.session_id,
                source_type: input.source,
                source_text: input.source_text,
                evidence_span: input.evidence_span,
                extraction_method: "direct_or_api_input".to_string(),
                extraction_confidence: input.confidence,
                temporal_validity: Decimal::ONE,
            },
        )
        .await?;

        let receipt_text = format!("Saved memory: {}", memory.claim);
        let receipt = db::create_receipt(
            &mut tx,
            memory.id,
            input.user_id,
            &receipt_text,
            input.visibility,
        )
        .await?;

        tx.commit().await?;
        Ok(WriteMemoryOutput { memory, receipt })
    }

    pub async fn recall(&self, query: RecallQuery) -> AppResult<Vec<RecallHit>> {
        let memory_types = if query.memory_types.is_empty() {
            vec![
                MemoryType::Prediction,
                MemoryType::OpinionFragment,
                MemoryType::Calibration,
                MemoryType::MetaMemory,
                MemoryType::SessionSummary,
            ]
        } else {
            query.memory_types
        };

        let query_embedding = self.repos.embedding_provider.embed(&query.query).await?;
        let vector_hits = db::recall_memories_by_vector(
            &self.repos.pool,
            query.user_id,
            &memory_types,
            query.include_public,
            query_embedding,
            query.limit.clamp(1, 100),
        )
        .await?;

        if !vector_hits.is_empty() {
            return Ok(vector_hits
                .into_iter()
                .map(|(memory, score)| RecallHit {
                    score,
                    reason: "pgvector similarity with scope, status, temporal validity, importance, and confidence".to_string(),
                    memory,
                })
                .collect());
        }

        let memories = db::recall_memories(
            &self.repos.pool,
            query.user_id,
            &memory_types,
            query.include_public,
            &query.query,
            query.limit.clamp(1, 100),
        )
        .await?;

        Ok(memories
            .into_iter()
            .enumerate()
            .map(|(index, memory)| RecallHit {
                score: 1.0 / ((index + 1) as f64),
                reason: "scope, status, temporal validity, and text/entity match".to_string(),
                memory,
            })
            .collect())
    }

    /// Re-fetches a memory's durable blob from Walrus and checks it against the
    /// stored integrity proof.
    pub async fn verify_memory(&self, memory_id: Uuid) -> AppResult<VerifyMemoryOutput> {
        let memory = db::memory_by_id(&self.repos.pool, memory_id)
            .await?
            .ok_or(AppError::NotFound("memory"))?;

        let Some(blob_id) = memory.walrus_blob_id.clone() else {
            return Ok(VerifyMemoryOutput {
                memory_id,
                walrus_blob_id: None,
                verified: false,
                reason: "memory has no walrus blob reference".to_string(),
            });
        };

        let verified = self
            .repos
            .blob_store
            .verify_memory_blob(&blob_id, memory.walrus_proof.as_deref())
            .await?;

        Ok(VerifyMemoryOutput {
            memory_id,
            walrus_blob_id: Some(blob_id),
            verified,
            reason: if verified {
                "blob retrieved and integrity proof matched".to_string()
            } else {
                "blob missing or integrity proof mismatch".to_string()
            },
        })
    }

    /// Rebuilds a memory's operational index entry (its embedding) from the durable
    /// Walrus blob. Used when the search index is lost or corrupted; the durable
    /// blob is the source of truth.
    pub async fn restore_memory(&self, memory_id: Uuid) -> AppResult<RestoreMemoryOutput> {
        let memory = db::memory_by_id(&self.repos.pool, memory_id)
            .await?
            .ok_or(AppError::NotFound("memory"))?;

        let blob_id = memory.walrus_blob_id.clone().ok_or_else(|| {
            AppError::Storage("memory has no walrus blob reference".to_string())
        })?;

        let verified = self
            .repos
            .blob_store
            .verify_memory_blob(&blob_id, memory.walrus_proof.as_deref())
            .await?;

        let envelope = self.repos.blob_store.read_memory_blob(&blob_id).await?;
        // Envelopes wrap the memory payload; tolerate older bare-payload blobs.
        let payload = match envelope.get("payload") {
            Some(value) => value.clone(),
            None => envelope.clone(),
        };

        let embedding = self
            .repos
            .embedding_provider
            .embed(&embedding_text(&memory.claim, &payload))
            .await?;

        let mut tx = self.repos.pool.begin().await?;
        db::attach_embedding(&mut tx, memory.id, embedding).await?;
        tx.commit().await?;

        Ok(RestoreMemoryOutput {
            memory_id,
            walrus_blob_id: Some(blob_id),
            verified,
            embedding_rebuilt: true,
        })
    }
}

/// Builds the self-describing durable envelope stored on Walrus. It is a superset of
/// the bare payload so the operational index (and, in future, the full row) can be
/// rebuilt from durable storage alone.
fn memory_envelope(memory: &MemoryRecord) -> Value {
    json!({
        "schema": "walrus-memory-envelope/v1",
        "id": memory.id,
        "user_id": memory.user_id,
        "session_id": memory.session_id,
        "memory_type": memory.memory_type,
        "visibility": memory.visibility,
        "claim": memory.claim,
        "payload": memory.payload,
        "confidence": memory.confidence.to_string(),
        "importance": memory.importance.to_string(),
        "sensitivity": memory.sensitivity,
        "source": memory.source,
        "valid_from": memory.valid_from,
        "valid_until": memory.valid_until,
    })
}
