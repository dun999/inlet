use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MatchOutcomeInput {
    pub match_id: Uuid,
    pub home_score: i32,
    pub away_score: i32,
    pub winner_team_id: Option<Uuid>,
    pub result_source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct CalibrationRecord {
    pub id: Uuid,
    pub user_id: Uuid,
    pub prediction_id: Uuid,
    pub revision_id: Uuid,
    pub match_id: Uuid,
    pub outcome_id: Uuid,
    pub memory_id: Uuid,
    pub outcome_correct: bool,
    pub exact_score_correct: bool,
    pub goal_error: i32,
    pub confidence: rust_decimal::Decimal,
    pub brier_like_score: rust_decimal::Decimal,
    pub segment_tags: Vec<String>,
    pub settled_at: DateTime<Utc>,
}
