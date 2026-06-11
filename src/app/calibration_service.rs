use rust_decimal::prelude::{FromPrimitive, ToPrimitive};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use crate::{
    app::AppResult,
    domain::{
        calibration::{CalibrationRecord, MatchOutcomeInput},
        memory::{MemoryRecord, MemoryType, NewMemoryRecord, VisibilityScope},
        provenance::NewProvenanceRecord,
    },
    infra::{
        db::{self, Repositories},
        embedding::embedding_text,
    },
};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SettlementOutput {
    pub outcome_id: Uuid,
    pub calibration_records: Vec<CalibrationRecord>,
}

#[derive(Clone)]
pub struct CalibrationService {
    repos: Repositories,
}

impl CalibrationService {
    pub fn new(repos: Repositories) -> Self {
        Self { repos }
    }

    pub async fn settle_match(&self, input: MatchOutcomeInput) -> AppResult<SettlementOutput> {
        let mut tx = self.repos.pool.begin().await?;
        let outcome_id = sqlx::query_scalar::<_, Uuid>(
            r#"
            INSERT INTO match_outcomes (match_id, home_score, away_score, winner_team_id, result_source)
            VALUES ($1,$2,$3,$4,$5)
            ON CONFLICT (match_id) DO UPDATE SET
                home_score = EXCLUDED.home_score,
                away_score = EXCLUDED.away_score,
                winner_team_id = EXCLUDED.winner_team_id,
                result_source = EXCLUDED.result_source,
                settled_at = now()
            RETURNING id
            "#,
        )
        .bind(input.match_id)
        .bind(input.home_score)
        .bind(input.away_score)
        .bind(input.winner_team_id)
        .bind(&input.result_source)
        .fetch_one(&mut *tx)
        .await?;

        let revisions =
            sqlx::query_as::<_, (Uuid, Uuid, Uuid, Uuid, i32, i32, Option<Uuid>, Decimal)>(
                r#"
            SELECT p.id, p.user_id, p.match_id, pr.id, pr.predicted_home_score,
                pr.predicted_away_score, pr.predicted_winner_team_id, pr.confidence
            FROM predictions p
            JOIN prediction_revisions pr ON pr.id = p.canonical_revision_id
            WHERE p.match_id = $1
            "#,
            )
            .bind(input.match_id)
            .fetch_all(&mut *tx)
            .await?;

        let mut records = Vec::with_capacity(revisions.len());
        for (
            prediction_id,
            user_id,
            match_id,
            revision_id,
            pred_home,
            pred_away,
            pred_winner,
            confidence,
        ) in revisions
        {
            let outcome_correct = pred_winner == input.winner_team_id;
            let exact_score_correct =
                pred_home == input.home_score && pred_away == input.away_score;
            let goal_error =
                (pred_home - input.home_score).abs() + (pred_away - input.away_score).abs();
            let probability = confidence.to_f64().unwrap_or(0.0);
            let observed = if outcome_correct { 1.0 } else { 0.0 };
            let brier =
                Decimal::from_f64((probability - observed).powi(2)).unwrap_or(Decimal::ZERO);

            let payload = json!({
                "prediction_id": prediction_id,
                "revision_id": revision_id,
                "match_id": match_id,
                "outcome_correct": outcome_correct,
                "exact_score_correct": exact_score_correct,
                "goal_error": goal_error,
                "confidence": confidence.to_string(),
                "brier_like_score": brier.to_string(),
            });

            let mut memory: MemoryRecord = db::create_memory_record(
                &mut tx,
                &NewMemoryRecord {
                    user_id,
                    session_id: None,
                    memory_type: MemoryType::Calibration,
                    visibility: VisibilityScope::Private,
                    claim: format!(
                        "Prediction {} settled for match {}",
                        prediction_id, match_id
                    ),
                    payload: payload.clone(),
                    confidence: Decimal::ONE,
                    importance: Decimal::new(8, 1),
                    sensitivity: "medium".to_string(),
                    source: "official_match_settlement".to_string(),
                    source_ref: Some(input.result_source.clone()),
                    idempotency_key: Some(format!("settlement:{outcome_id}:{prediction_id}")),
                    valid_until: None,
                    supersedes: None,
                },
            )
            .await?;
            let blob = self
                .repos
                .blob_store
                .write_memory_blob(memory.id, &payload)
                .await?;
            memory = db::attach_walrus_reference(
                &mut tx,
                memory.id,
                &blob.blob_id,
                blob.proof.as_deref(),
            )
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
                    user_id,
                    session_id: None,
                    source_type: "official_result".to_string(),
                    source_text: Some(input.result_source.clone()),
                    evidence_span: None,
                    extraction_method: "match_settlement".to_string(),
                    extraction_confidence: Decimal::ONE,
                    temporal_validity: Decimal::ONE,
                },
            )
            .await?;

            let record = sqlx::query_as::<_, CalibrationRecord>(
                r#"
                INSERT INTO calibration_records (
                    user_id, prediction_id, revision_id, match_id, outcome_id, memory_id,
                    outcome_correct, exact_score_correct, goal_error, confidence, brier_like_score
                ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
                ON CONFLICT (prediction_id, outcome_id) DO UPDATE SET memory_id = EXCLUDED.memory_id
                RETURNING id, user_id, prediction_id, revision_id, match_id, outcome_id, memory_id,
                    outcome_correct, exact_score_correct, goal_error, confidence, brier_like_score,
                    segment_tags, settled_at
                "#,
            )
            .bind(user_id)
            .bind(prediction_id)
            .bind(revision_id)
            .bind(match_id)
            .bind(outcome_id)
            .bind(memory.id)
            .bind(outcome_correct)
            .bind(exact_score_correct)
            .bind(goal_error)
            .bind(confidence)
            .bind(brier)
            .fetch_one(&mut *tx)
            .await?;
            records.push(record);
        }

        tx.commit().await?;
        Ok(SettlementOutput {
            outcome_id,
            calibration_records: records,
        })
    }
}
