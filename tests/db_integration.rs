use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use chrono::{Duration, Utc};
use rust_decimal::Decimal;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Row};
use uuid::Uuid;
use walrus_memory_backend::{
    app::{
        agent_service::{AgentChatInput, AgentService},
        calibration_service::CalibrationService,
        context_service::ContextService,
        memory_service::{MemoryService, WriteMemoryInput},
        prediction_service::PredictionService,
        AppError, AppResult,
    },
    domain::{
        calibration::MatchOutcomeInput,
        context::ContextBundleRequest,
        memory::{MemoryType, RecallQuery, VisibilityScope},
        prediction::SubmitPrediction,
    },
    infra::{
        db::Repositories,
        embedding::DeterministicEmbeddingProvider,
        llm::{ChatMessage, LlmClient},
        walrus::{LocalWalrusStub, MemoryBlobStore, StoredBlob, WalrusHttpBlobStore},
    },
};

async fn test_pool() -> Option<PgPool> {
    let database_url = std::env::var("DATABASE_URL").ok()?;
    Some(
        PgPool::connect(&database_url)
            .await
            .expect("connect test database"),
    )
}

fn repos(pool: PgPool) -> Repositories {
    Repositories::new(
        pool,
        Arc::new(LocalWalrusStub),
        Arc::new(DeterministicEmbeddingProvider),
    )
}

/// In-memory blob store that actually persists payloads, so the verify/restore flow
/// can be exercised without a live Walrus endpoint. Cloning shares the same backing
/// map, so a retained handle can `tamper` with what the service stored.
#[derive(Clone, Default)]
struct MockBlobStore {
    blobs: Arc<Mutex<HashMap<String, Vec<u8>>>>,
}

impl MockBlobStore {
    fn tamper(&self, blob_id: &str) {
        self.blobs
            .lock()
            .unwrap()
            .insert(blob_id.to_string(), br#"{"payload":{"tampered":true}}"#.to_vec());
    }
}

#[async_trait]
impl MemoryBlobStore for MockBlobStore {
    async fn write_memory_blob(&self, memory_id: Uuid, payload: &Value) -> AppResult<StoredBlob> {
        let bytes =
            serde_json::to_vec(payload).map_err(|error| AppError::Storage(error.to_string()))?;
        let proof = test_sha256_hex(&bytes);
        let blob_id = format!("mock:{memory_id}");
        self.blobs.lock().unwrap().insert(blob_id.clone(), bytes);
        Ok(StoredBlob {
            blob_id,
            proof: Some(proof),
        })
    }

    async fn read_memory_blob(&self, blob_id: &str) -> AppResult<Value> {
        let blobs = self.blobs.lock().unwrap();
        let bytes = blobs
            .get(blob_id)
            .ok_or_else(|| AppError::Storage(format!("mock blob {blob_id} not found")))?;
        serde_json::from_slice(bytes).map_err(|error| AppError::Storage(error.to_string()))
    }

    async fn verify_memory_blob(&self, blob_id: &str, proof: Option<&str>) -> AppResult<bool> {
        let blobs = self.blobs.lock().unwrap();
        let Some(bytes) = blobs.get(blob_id) else {
            return Ok(false);
        };
        Ok(match proof {
            Some(expected) => test_sha256_hex(bytes) == expected,
            None => true,
        })
    }
}

fn test_sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Deterministic LLM stand-in: returns a fixed reply and records the system prompts
/// it was given, so tests can assert that recalled memory was injected.
#[derive(Clone, Default)]
struct StubLlm {
    reply: String,
    seen_system: Arc<Mutex<Vec<String>>>,
}

#[async_trait]
impl LlmClient for StubLlm {
    async fn chat(&self, messages: &[ChatMessage]) -> AppResult<String> {
        if let Some(system) = messages.iter().find(|message| message.role == "system") {
            self.seen_system.lock().unwrap().push(system.content.clone());
        }
        Ok(self.reply.clone())
    }
}

async fn create_user(pool: &PgPool) -> Uuid {
    sqlx::query_scalar::<_, Uuid>("INSERT INTO users (external_ref) VALUES ($1) RETURNING id")
        .bind(format!("test-user-{}", Uuid::new_v4()))
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn create_session(pool: &PgPool, user_id: Uuid) -> Uuid {
    sqlx::query_scalar::<_, Uuid>("INSERT INTO memory_sessions (user_id) VALUES ($1) RETURNING id")
        .bind(user_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn create_team(pool: &PgPool, code: &str) -> Uuid {
    sqlx::query_scalar::<_, Uuid>("INSERT INTO teams (fifa_code, name) VALUES ($1,$2) RETURNING id")
        .bind(format!("{}-{}", code, Uuid::new_v4().simple()))
        .bind(format!("Team {code}"))
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn create_match(pool: &PgPool, kickoff_offset: Duration) -> (Uuid, Uuid, Uuid) {
    let home = create_team(pool, "H").await;
    let away = create_team(pool, "A").await;
    let match_id = sqlx::query_scalar::<_, Uuid>(
        r#"
        INSERT INTO matches (fifa_match_id, stage, home_team_id, away_team_id, kickoff_at)
        VALUES ($1,'group', $2, $3, $4)
        RETURNING id
        "#,
    )
    .bind(format!("match-{}", Uuid::new_v4()))
    .bind(home)
    .bind(away)
    .bind(Utc::now() + kickoff_offset)
    .fetch_one(pool)
    .await
    .unwrap();
    (match_id, home, away)
}

#[tokio::test]
async fn memory_write_creates_provenance_receipt_and_walrus_reference() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let user_id = create_user(&pool).await;
    let session_id = create_session(&pool, user_id).await;
    let service = MemoryService::new(repos(pool.clone()));

    let output = service
        .write_memory(WriteMemoryInput {
            user_id,
            session_id: Some(session_id),
            memory_type: MemoryType::OpinionFragment,
            visibility: VisibilityScope::Private,
            claim: "User trusts Brazil in knockout games".to_string(),
            payload: json!({ "subject": "Brazil", "stance": "positive" }),
            confidence: Decimal::new(85, 2),
            importance: Decimal::new(70, 2),
            sensitivity: "low".to_string(),
            source: "test".to_string(),
            source_ref: None,
            idempotency_key: Some(format!("memory-{}", Uuid::new_v4())),
            source_text: Some("I trust Brazil in knockouts".to_string()),
            evidence_span: Some("trust Brazil".to_string()),
        })
        .await
        .unwrap();

    assert!(output.memory.walrus_blob_id.is_some());
    assert_eq!(output.receipt.memory_id, output.memory.id);

    let provenance_count = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM provenance_records WHERE memory_id = $1",
    )
    .bind(output.memory.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(provenance_count, 1);
}

#[tokio::test]
async fn prediction_revision_is_append_only_and_has_single_canonical_revision() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let user_id = create_user(&pool).await;
    let session_id = create_session(&pool, user_id).await;
    let (match_id, _, _) = create_match(&pool, Duration::days(1)).await;
    let service = PredictionService::new(repos(pool.clone()));

    let first = service
        .submit_prediction(SubmitPrediction {
            user_id,
            session_id: Some(session_id),
            match_id,
            predicted_home_score: 2,
            predicted_away_score: 1,
            confidence: Decimal::new(70, 2),
            reasoning: Some("first pick".to_string()),
            source_text: Some("2-1 at 70".to_string()),
            idempotency_key: Some(format!("prediction-{}", Uuid::new_v4())),
        })
        .await
        .unwrap();

    let second = service
        .submit_prediction(SubmitPrediction {
            user_id,
            session_id: Some(session_id),
            match_id,
            predicted_home_score: 1,
            predicted_away_score: 1,
            confidence: Decimal::new(55, 2),
            reasoning: Some("lineup concern".to_string()),
            source_text: Some("revise to 1-1".to_string()),
            idempotency_key: Some(format!("prediction-{}", Uuid::new_v4())),
        })
        .await
        .unwrap();

    assert_eq!(
        second.revision.supersedes_revision_id,
        Some(first.revision.id)
    );

    let row = sqlx::query(
        r#"
        SELECT COUNT(*) AS revision_count,
               COUNT(*) FILTER (WHERE is_canonical) AS canonical_count
        FROM prediction_revisions
        WHERE prediction_id = $1
        "#,
    )
    .bind(first.prediction.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(row.get::<i64, _>("revision_count"), 2);
    assert_eq!(row.get::<i64, _>("canonical_count"), 1);
}

#[tokio::test]
async fn post_kickoff_prediction_is_rejected() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let user_id = create_user(&pool).await;
    let (match_id, _, _) = create_match(&pool, Duration::minutes(-1)).await;
    let service = PredictionService::new(repos(pool));

    let result = service
        .submit_prediction(SubmitPrediction {
            user_id,
            session_id: None,
            match_id,
            predicted_home_score: 1,
            predicted_away_score: 0,
            confidence: Decimal::new(60, 2),
            reasoning: None,
            source_text: None,
            idempotency_key: Some(format!("prediction-{}", Uuid::new_v4())),
        })
        .await;

    assert!(result.is_err());
}

#[tokio::test]
async fn recall_filters_inactive_and_expired_memories() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let user_id = create_user(&pool).await;
    let active_id = sqlx::query_scalar::<_, Uuid>(
        r#"
        INSERT INTO memory_records (user_id, memory_type, visibility, claim, payload, confidence, source)
        VALUES ($1, 'opinion_fragment', 'private', 'Brazil active memory', '{}', 0.8, 'test')
        RETURNING id
        "#,
    )
    .bind(user_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    sqlx::query(
        r#"
        INSERT INTO memory_records (user_id, memory_type, visibility, status, claim, payload, confidence, source)
        VALUES ($1, 'opinion_fragment', 'private', 'superseded', 'Brazil stale memory', '{}', 0.8, 'test')
        "#,
    )
    .bind(user_id)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        r#"
        INSERT INTO memory_records (user_id, memory_type, visibility, claim, payload, confidence, source, valid_until)
        VALUES ($1, 'opinion_fragment', 'private', 'Brazil expired memory', '{}', 0.8, 'test', now() - interval '1 minute')
        "#,
    )
    .bind(user_id)
    .execute(&pool)
    .await
    .unwrap();

    let service = MemoryService::new(repos(pool));
    let hits = service
        .recall(RecallQuery {
            user_id,
            session_id: None,
            query: "Brazil".to_string(),
            memory_types: vec![MemoryType::OpinionFragment],
            include_public: false,
            limit: 10,
        })
        .await
        .unwrap();

    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].memory.id, active_id);
}

#[tokio::test]
async fn match_settlement_creates_calibration_record() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let user_id = create_user(&pool).await;
    let (match_id, home_id, _) = create_match(&pool, Duration::days(1)).await;
    let prediction_service = PredictionService::new(repos(pool.clone()));
    let calibration_service = CalibrationService::new(repos(pool.clone()));

    let prediction = prediction_service
        .submit_prediction(SubmitPrediction {
            user_id,
            session_id: None,
            match_id,
            predicted_home_score: 2,
            predicted_away_score: 0,
            confidence: Decimal::new(75, 2),
            reasoning: None,
            source_text: Some("home wins 2-0".to_string()),
            idempotency_key: Some(format!("prediction-{}", Uuid::new_v4())),
        })
        .await
        .unwrap();

    let output = calibration_service
        .settle_match(MatchOutcomeInput {
            match_id,
            home_score: 2,
            away_score: 0,
            winner_team_id: Some(home_id),
            result_source: "official-test".to_string(),
        })
        .await
        .unwrap();

    assert_eq!(output.calibration_records.len(), 1);
    assert_eq!(
        output.calibration_records[0].prediction_id,
        prediction.prediction.id
    );
    assert!(output.calibration_records[0].outcome_correct);
    assert!(output.calibration_records[0].exact_score_correct);
}

#[tokio::test]
async fn memory_write_reuses_existing_record_for_same_idempotency_key() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let user_id = create_user(&pool).await;
    let service = MemoryService::new(repos(pool.clone()));
    let key = format!("memory-{}", Uuid::new_v4());

    let input = WriteMemoryInput {
        user_id,
        session_id: None,
        memory_type: MemoryType::OpinionFragment,
        visibility: VisibilityScope::Private,
        claim: "User likes structured memory".to_string(),
        payload: json!({ "topic": "memory" }),
        confidence: Decimal::new(90, 2),
        importance: Decimal::new(80, 2),
        sensitivity: "low".to_string(),
        source: "test".to_string(),
        source_ref: None,
        idempotency_key: Some(key),
        source_text: None,
        evidence_span: None,
    };

    let first = service.write_memory(input.clone()).await.unwrap();
    let second = service.write_memory(input).await.unwrap();

    assert_eq!(first.memory.id, second.memory.id);
    assert_eq!(first.receipt.id, second.receipt.id);
}

#[tokio::test]
async fn recall_uses_pgvector_when_embeddings_exist() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let user_id = create_user(&pool).await;
    let service = MemoryService::new(repos(pool.clone()));

    service
        .write_memory(WriteMemoryInput {
            user_id,
            session_id: None,
            memory_type: MemoryType::OpinionFragment,
            visibility: VisibilityScope::Private,
            claim: "User strongly trusts Morocco defensive transition".to_string(),
            payload: json!({ "team": "Morocco", "theme": "defensive transition" }),
            confidence: Decimal::new(90, 2),
            importance: Decimal::new(90, 2),
            sensitivity: "low".to_string(),
            source: "test".to_string(),
            source_ref: None,
            idempotency_key: Some(format!("memory-{}", Uuid::new_v4())),
            source_text: None,
            evidence_span: None,
        })
        .await
        .unwrap();

    let hits = service
        .recall(RecallQuery {
            user_id,
            session_id: None,
            query: "Morocco transition defense".to_string(),
            memory_types: vec![MemoryType::OpinionFragment],
            include_public: false,
            limit: 5,
        })
        .await
        .unwrap();

    assert!(!hits.is_empty());
    assert!(hits[0].reason.contains("pgvector"));
    assert!(hits[0].memory.claim.contains("Morocco"));
}

#[tokio::test]
async fn context_bundle_returns_hits_and_usage_instructions() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let user_id = create_user(&pool).await;
    let memory_service = MemoryService::new(repos(pool.clone()));
    let context_service = ContextService::new(memory_service.clone());

    memory_service
        .write_memory(WriteMemoryInput {
            user_id,
            session_id: None,
            memory_type: MemoryType::MetaMemory,
            visibility: VisibilityScope::Private,
            claim: "User prefers direct prediction feedback".to_string(),
            payload: json!({ "style": "direct" }),
            confidence: Decimal::new(95, 2),
            importance: Decimal::new(80, 2),
            sensitivity: "low".to_string(),
            source: "test".to_string(),
            source_ref: None,
            idempotency_key: Some(format!("memory-{}", Uuid::new_v4())),
            source_text: None,
            evidence_span: None,
        })
        .await
        .unwrap();

    let bundle = context_service
        .build_context(ContextBundleRequest {
            recall: RecallQuery {
                user_id,
                session_id: None,
                query: "direct feedback".to_string(),
                memory_types: vec![MemoryType::MetaMemory],
                include_public: false,
                limit: 5,
            },
        })
        .await
        .unwrap();

    assert!(!bundle.hits.is_empty());
    assert!(!bundle.instructions.is_empty());
}

#[tokio::test]
async fn prediction_submit_reuses_existing_revision_for_same_idempotency_key() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let user_id = create_user(&pool).await;
    let (match_id, _, _) = create_match(&pool, Duration::days(1)).await;
    let service = PredictionService::new(repos(pool.clone()));
    let key = format!("prediction-{}", Uuid::new_v4());

    let input = SubmitPrediction {
        user_id,
        session_id: None,
        match_id,
        predicted_home_score: 3,
        predicted_away_score: 1,
        confidence: Decimal::new(65, 2),
        reasoning: Some("idempotent test".to_string()),
        source_text: Some("3-1".to_string()),
        idempotency_key: Some(key),
    };

    let first = service.submit_prediction(input.clone()).await.unwrap();
    let second = service.submit_prediction(input).await.unwrap();

    assert_eq!(first.prediction.id, second.prediction.id);
    assert_eq!(first.revision.id, second.revision.id);
    assert_eq!(first.memory.id, second.memory.id);

    let revision_count = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM prediction_revisions WHERE prediction_id = $1",
    )
    .bind(first.prediction.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(revision_count, 1);
}

#[tokio::test]
async fn walrus_blob_verify_and_restore_roundtrip() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let user_id = create_user(&pool).await;
    let store = MockBlobStore::default();
    let repos = Repositories::new(
        pool.clone(),
        Arc::new(store.clone()),
        Arc::new(DeterministicEmbeddingProvider),
    );
    let service = MemoryService::new(repos);

    let written = service
        .write_memory(WriteMemoryInput {
            user_id,
            session_id: None,
            memory_type: MemoryType::OpinionFragment,
            visibility: VisibilityScope::Private,
            claim: "User trusts Japan in transition".to_string(),
            payload: json!({ "team": "Japan", "theme": "transition" }),
            confidence: Decimal::new(80, 2),
            importance: Decimal::new(70, 2),
            sensitivity: "low".to_string(),
            source: "test".to_string(),
            source_ref: None,
            idempotency_key: Some(format!("memory-{}", Uuid::new_v4())),
            source_text: None,
            evidence_span: None,
        })
        .await
        .unwrap();

    let memory_id = written.memory.id;
    let blob_id = written.memory.walrus_blob_id.clone().unwrap();

    // A freshly written blob verifies against its stored integrity proof.
    let verified = service.verify_memory(memory_id).await.unwrap();
    assert!(verified.verified);
    assert_eq!(verified.walrus_blob_id.as_deref(), Some(blob_id.as_str()));

    // Simulate operational-index loss, then restore from the durable blob.
    sqlx::query("UPDATE memory_records SET embedding = NULL WHERE id = $1")
        .bind(memory_id)
        .execute(&pool)
        .await
        .unwrap();

    let restored = service.restore_memory(memory_id).await.unwrap();
    assert!(restored.verified);
    assert!(restored.embedding_rebuilt);

    let has_embedding = sqlx::query_scalar::<_, bool>(
        "SELECT embedding IS NOT NULL FROM memory_records WHERE id = $1",
    )
    .bind(memory_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(has_embedding);

    // Corrupting the durable blob must make verification fail.
    store.tamper(&blob_id);
    let verified_after_tamper = service.verify_memory(memory_id).await.unwrap();
    assert!(!verified_after_tamper.verified);
}

#[tokio::test]
#[ignore = "requires a live Walrus publisher/aggregator (WALRUS_PUBLISHER_URL / WALRUS_AGGREGATOR_URL)"]
async fn walrus_real_roundtrip() {
    let (Ok(publisher), Ok(aggregator)) = (
        std::env::var("WALRUS_PUBLISHER_URL"),
        std::env::var("WALRUS_AGGREGATOR_URL"),
    ) else {
        return;
    };
    let epochs = std::env::var("WALRUS_EPOCHS")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(1);

    let store = WalrusHttpBlobStore::new(publisher, aggregator, epochs).unwrap();
    let payload = json!({ "schema": "test", "payload": { "team": "Brazil" } });

    let stored = store
        .write_memory_blob(Uuid::new_v4(), &payload)
        .await
        .unwrap();
    assert!(!stored.blob_id.is_empty());

    let verified = store
        .verify_memory_blob(&stored.blob_id, stored.proof.as_deref())
        .await
        .unwrap();
    assert!(verified);

    let read = store.read_memory_blob(&stored.blob_id).await.unwrap();
    assert_eq!(read, payload);
}

#[tokio::test]
async fn agent_chat_recalls_and_persists_memory() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let user_id = create_user(&pool).await;
    let llm = StubLlm {
        reply: "Noted.".to_string(),
        seen_system: Default::default(),
    };
    let memory = MemoryService::new(repos(pool.clone()));
    let agent = AgentService::new(memory, Arc::new(llm.clone()));

    // First turn: a memorable statement is stored (on the durable blob store).
    let first = agent
        .chat(AgentChatInput {
            user_id,
            session_id: None,
            message: "I trust Brazil in knockout games".to_string(),
            history: Vec::new(),
        })
        .await
        .unwrap();
    assert_eq!(first.reply, "Noted.");
    assert!(first.stored_walrus_blob_id.is_some());

    // Second turn: a related query should recall the first statement...
    let second = agent
        .chat(AgentChatInput {
            user_id,
            session_id: None,
            message: "Who should I back in the Brazil match?".to_string(),
            history: Vec::new(),
        })
        .await
        .unwrap();
    assert!(second
        .memories_used
        .iter()
        .any(|memory| memory.claim.contains("Brazil")));

    // ...and that recalled memory must be injected into the system prompt.
    let seen = llm.seen_system.lock().unwrap();
    assert!(seen.last().unwrap().contains("trust Brazil"));
}
