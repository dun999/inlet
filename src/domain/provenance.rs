use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct ProvenanceRecord {
    pub id: Uuid,
    pub memory_id: Uuid,
    pub user_id: Uuid,
    pub session_id: Option<Uuid>,
    pub source_type: String,
    pub source_text: Option<String>,
    pub evidence_span: Option<String>,
    pub extraction_method: String,
    pub extraction_confidence: rust_decimal::Decimal,
    pub temporal_validity: rust_decimal::Decimal,
    pub dispute_status: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NewProvenanceRecord {
    pub memory_id: Uuid,
    pub user_id: Uuid,
    pub session_id: Option<Uuid>,
    pub source_type: String,
    pub source_text: Option<String>,
    pub evidence_span: Option<String>,
    pub extraction_method: String,
    pub extraction_confidence: rust_decimal::Decimal,
    pub temporal_validity: rust_decimal::Decimal,
}
