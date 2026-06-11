use chrono::Utc;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};

use crate::{
    app::{AppError, AppResult},
    domain::{
        memory::{MemoryReceipt, MemoryRecord, MemoryType, NewMemoryRecord, VisibilityScope},
        prediction::{Prediction, PredictionRevision, SubmitPrediction},
        provenance::NewProvenanceRecord,
    },
    infra::{
        db::{self, Repositories},
        embedding::embedding_text,
    },
};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubmitPredictionOutput {
    pub prediction: Prediction,
    pub revision: PredictionRevision,
    pub memory: MemoryRecord,
    pub receipt: MemoryReceipt,
}

#[derive(Clone)]
pub struct PredictionService {
    repos: Repositories,
}

impl PredictionService {
    pub fn new(repos: Repositories) -> Self {
        Self { repos }
    }

    pub async fn submit_prediction(
        &self,
        input: SubmitPrediction,
    ) -> AppResult<SubmitPredictionOutput> {
        if input.predicted_home_score < 0 || input.predicted_away_score < 0 {
            return Err(AppError::InvalidRequest(
                "scores must be non-negative".to_string(),
            ));
        }
        if input.confidence < Decimal::ZERO || input.confidence > Decimal::ONE {
            return Err(AppError::InvalidRequest(
                "confidence must be between 0 and 1".to_string(),
            ));
        }

        let kickoff = db::match_kickoff(&self.repos.pool, input.match_id).await?;
        if Utc::now() >= kickoff {
            return Err(AppError::InvalidRequest(
                "prediction deadline has passed for this match".to_string(),
            ));
        }

        let predicted_winner_team_id = db::predicted_winner_team_id(
            &self.repos.pool,
            input.match_id,
            input.predicted_home_score,
            input.predicted_away_score,
        )
        .await?;

        let mut tx = self.repos.pool.begin().await?;
        let prediction = db::upsert_prediction(&mut tx, input.user_id, input.match_id).await?;

        if let Some(revision) = db::prediction_revision_by_idempotency_key(
            &self.repos.pool,
            prediction.id,
            input.idempotency_key.as_deref(),
        )
        .await?
        {
            let prediction = db::prediction_by_id(&self.repos.pool, prediction.id)
                .await?
                .ok_or(AppError::NotFound("prediction"))?;
            let memory = db::memory_by_id(&self.repos.pool, revision.memory_id)
                .await?
                .ok_or(AppError::NotFound("prediction memory"))?;
            let receipt = db::receipt_for_memory(&self.repos.pool, memory.id)
                .await?
                .ok_or(AppError::NotFound("prediction receipt"))?;
            tx.rollback().await?;
            return Ok(SubmitPredictionOutput {
                prediction,
                revision,
                memory,
                receipt,
            });
        }

        let current_revision =
            db::current_canonical_revision(&self.repos.pool, prediction.id).await?;

        let payload = db::prediction_payload(
            input.match_id,
            input.predicted_home_score,
            input.predicted_away_score,
            predicted_winner_team_id,
            input.confidence,
            input.reasoning.as_deref(),
        );

        let claim = format!(
            "User predicted match {} as {}-{} with confidence {}",
            input.match_id,
            input.predicted_home_score,
            input.predicted_away_score,
            input.confidence
        );

        let mut memory = db::create_memory_record(
            &mut tx,
            &NewMemoryRecord {
                user_id: input.user_id,
                session_id: input.session_id,
                memory_type: MemoryType::Prediction,
                visibility: VisibilityScope::Private,
                claim,
                payload: payload.clone(),
                confidence: input.confidence,
                importance: Decimal::new(9, 1),
                sensitivity: "medium".to_string(),
                source: "user_prediction".to_string(),
                source_ref: Some(input.match_id.to_string()),
                idempotency_key: input.idempotency_key.clone(),
                valid_until: Some(kickoff),
                supersedes: current_revision.as_ref().map(|revision| revision.memory_id),
            },
        )
        .await?;

        let blob = self
            .repos
            .blob_store
            .write_memory_blob(memory.id, &payload)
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
                source_type: "user_prediction".to_string(),
                source_text: input.source_text.clone(),
                evidence_span: input.source_text.clone(),
                extraction_method: "structured_prediction_submit".to_string(),
                extraction_confidence: Decimal::ONE,
                temporal_validity: Decimal::ONE,
            },
        )
        .await?;

        let revision = db::create_prediction_revision(
            &mut tx,
            prediction.id,
            memory.id,
            input.predicted_home_score,
            input.predicted_away_score,
            predicted_winner_team_id,
            input.confidence,
            input.reasoning.as_deref(),
            kickoff,
            current_revision.map(|revision| revision.id),
            input.idempotency_key.as_deref(),
        )
        .await?;

        let receipt = db::create_receipt(
            &mut tx,
            memory.id,
            input.user_id,
            &format!(
                "Prediction saved: match {} {}-{}, confidence {}.",
                input.match_id,
                input.predicted_home_score,
                input.predicted_away_score,
                input.confidence
            ),
            VisibilityScope::Private,
        )
        .await?;

        tx.commit().await?;
        Ok(SubmitPredictionOutput {
            prediction,
            revision,
            memory,
            receipt,
        })
    }
}
