use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(type_name = "memory_type", rename_all = "snake_case")]
#[serde(rename_all = "snake_case")]
pub enum MemoryType {
    Prediction,
    OpinionFragment,
    Calibration,
    MetaMemory,
    Provenance,
    SessionSummary,
    MatchOutcome,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(type_name = "memory_status", rename_all = "snake_case")]
#[serde(rename_all = "snake_case")]
pub enum MemoryStatus {
    Active,
    Superseded,
    Expired,
    Deleted,
    Disputed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(type_name = "visibility_scope", rename_all = "snake_case")]
#[serde(rename_all = "snake_case")]
pub enum VisibilityScope {
    Private,
    PublicReceipt,
    AggregateOnly,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryRecord {
    pub id: Uuid,
    pub user_id: Uuid,
    pub session_id: Option<Uuid>,
    pub memory_type: MemoryType,
    pub status: MemoryStatus,
    pub visibility: VisibilityScope,
    pub claim: String,
    pub payload: Value,
    pub confidence: rust_decimal::Decimal,
    pub importance: rust_decimal::Decimal,
    pub sensitivity: String,
    pub source: String,
    pub source_ref: Option<String>,
    pub idempotency_key: Option<String>,
    pub valid_from: DateTime<Utc>,
    pub valid_until: Option<DateTime<Utc>>,
    pub supersedes: Option<Uuid>,
    pub walrus_blob_id: Option<String>,
    pub walrus_proof: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub last_used_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NewMemoryRecord {
    pub user_id: Uuid,
    pub session_id: Option<Uuid>,
    pub memory_type: MemoryType,
    pub visibility: VisibilityScope,
    pub claim: String,
    pub payload: Value,
    pub confidence: rust_decimal::Decimal,
    pub importance: rust_decimal::Decimal,
    pub sensitivity: String,
    pub source: String,
    pub source_ref: Option<String>,
    pub idempotency_key: Option<String>,
    pub valid_until: Option<DateTime<Utc>>,
    pub supersedes: Option<Uuid>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct MemoryReceipt {
    pub id: Uuid,
    pub memory_id: Uuid,
    pub user_id: Uuid,
    pub receipt_text: String,
    pub visibility: VisibilityScope,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecallQuery {
    pub user_id: Uuid,
    pub session_id: Option<Uuid>,
    pub query: String,
    pub memory_types: Vec<MemoryType>,
    pub include_public: bool,
    pub limit: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecallHit {
    pub memory: MemoryRecord,
    pub score: f64,
    pub reason: String,
}
