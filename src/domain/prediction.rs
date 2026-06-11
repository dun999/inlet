use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[sqlx(type_name = "prediction_status", rename_all = "snake_case")]
#[serde(rename_all = "snake_case")]
pub enum PredictionStatus {
    Draft,
    Submitted,
    Frozen,
    Settled,
    Voided,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Prediction {
    pub id: Uuid,
    pub user_id: Uuid,
    pub match_id: Uuid,
    pub status: PredictionStatus,
    pub canonical_revision_id: Option<Uuid>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct PredictionRevision {
    pub id: Uuid,
    pub prediction_id: Uuid,
    pub memory_id: Uuid,
    pub predicted_home_score: i32,
    pub predicted_away_score: i32,
    pub predicted_winner_team_id: Option<Uuid>,
    pub confidence: rust_decimal::Decimal,
    pub reasoning: Option<String>,
    pub submitted_at: DateTime<Utc>,
    pub valid_until: DateTime<Utc>,
    pub supersedes_revision_id: Option<Uuid>,
    pub idempotency_key: Option<String>,
    pub is_canonical: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubmitPrediction {
    pub user_id: Uuid,
    pub session_id: Option<Uuid>,
    pub match_id: Uuid,
    pub predicted_home_score: i32,
    pub predicted_away_score: i32,
    pub confidence: rust_decimal::Decimal,
    pub reasoning: Option<String>,
    pub source_text: Option<String>,
    pub idempotency_key: Option<String>,
}
