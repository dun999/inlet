use std::sync::Arc;

use axum::{
    extract::{Request, State},
    http::{header::AUTHORIZATION, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use crate::{
    app::{
        agent_service::{AgentChatInput, AgentService},
        calibration_service::CalibrationService,
        context_service::ContextService,
        memory_service::{MemoryService, WriteMemoryInput},
        prediction_service::PredictionService,
        AppError,
    },
    domain::{
        calibration::MatchOutcomeInput, context::ContextBundleRequest, memory::RecallQuery,
        prediction::SubmitPrediction,
    },
    infra::{
        db::{self, Repositories},
        embedding::DeterministicEmbeddingProvider,
        llm, walrus,
    },
};

#[derive(Clone)]
pub struct ApiState {
    pool: PgPool,
    memory_service: MemoryService,
    prediction_service: PredictionService,
    calibration_service: CalibrationService,
    context_service: ContextService,
    agent_service: AgentService,
}

impl ApiState {
    pub fn new(pool: PgPool) -> Self {
        let repos = Repositories::new(
            pool.clone(),
            walrus::blob_store_from_env(),
            Arc::new(DeterministicEmbeddingProvider),
        );
        let memory_service = MemoryService::new(repos.clone());
        let agent_service = AgentService::new(memory_service.clone(), llm::llm_from_env());
        Self {
            pool,
            context_service: ContextService::new(memory_service.clone()),
            agent_service,
            memory_service,
            prediction_service: PredictionService::new(repos.clone()),
            calibration_service: CalibrationService::new(repos),
        }
    }
}

#[derive(Debug, Deserialize)]
struct MemoryIdRequest {
    memory_id: Uuid,
}

#[derive(Debug, Deserialize)]
struct CreateUserRequest {
    #[serde(default)]
    external_ref: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ListMemoriesRequest {
    user_id: Uuid,
    #[serde(default)]
    limit: Option<i64>,
}

pub fn router(state: ApiState) -> Router {
    let auth = AuthConfig {
        token: std::env::var("API_AUTH_TOKEN")
            .ok()
            .filter(|token| !token.is_empty()),
    };
    if auth.token.is_none() {
        tracing::warn!("API_AUTH_TOKEN is not set; API authentication is DISABLED");
    }

    // Everything except /health requires a bearer token.
    let protected = Router::new()
        .route("/users", post(create_user))
        .route("/memories", post(write_memory))
        .route("/memories/list", post(list_memories))
        .route("/memories/verify", post(verify_memory))
        .route("/memories/restore", post(restore_memory))
        .route("/recall", post(recall))
        .route("/context/build", post(build_context))
        .route("/predictions", post(submit_prediction))
        .route("/matches/settle", post(settle_match))
        .route("/agent/chat", post(agent_chat))
        .route_layer(middleware::from_fn_with_state(auth, require_auth));

    Router::new()
        .route("/health", get(health))
        .merge(protected)
        .with_state(state)
}

async fn health() -> Json<serde_json::Value> {
    Json(json!({ "status": "ok" }))
}

async fn write_memory(
    State(state): State<ApiState>,
    Json(input): Json<WriteMemoryInput>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let output = state.memory_service.write_memory(input).await?;
    Ok(Json(json!(output)))
}

async fn verify_memory(
    State(state): State<ApiState>,
    Json(input): Json<MemoryIdRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let output = state.memory_service.verify_memory(input.memory_id).await?;
    Ok(Json(json!(output)))
}

async fn restore_memory(
    State(state): State<ApiState>,
    Json(input): Json<MemoryIdRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let output = state.memory_service.restore_memory(input.memory_id).await?;
    Ok(Json(json!(output)))
}

async fn recall(
    State(state): State<ApiState>,
    Json(input): Json<RecallQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let output = state.memory_service.recall(input).await?;
    Ok(Json(json!({ "hits": output })))
}

async fn build_context(
    State(state): State<ApiState>,
    Json(input): Json<ContextBundleRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let output = state.context_service.build_context(input).await?;
    Ok(Json(serde_json::to_value(output).map_err(|error| {
        ApiError(AppError::InvalidRequest(error.to_string()))
    })?))
}

async fn submit_prediction(
    State(state): State<ApiState>,
    Json(input): Json<SubmitPrediction>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let output = state.prediction_service.submit_prediction(input).await?;
    Ok(Json(json!(output)))
}

async fn settle_match(
    State(state): State<ApiState>,
    Json(input): Json<MatchOutcomeInput>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let output = state.calibration_service.settle_match(input).await?;
    Ok(Json(json!(output)))
}

async fn agent_chat(
    State(state): State<ApiState>,
    Json(input): Json<AgentChatInput>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let output = state.agent_service.chat(input).await?;
    Ok(Json(json!(output)))
}

async fn create_user(
    State(state): State<ApiState>,
    Json(input): Json<CreateUserRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let id = db::upsert_user(&state.pool, input.external_ref.as_deref()).await?;
    Ok(Json(json!({ "id": id, "external_ref": input.external_ref })))
}

async fn list_memories(
    State(state): State<ApiState>,
    Json(input): Json<ListMemoriesRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let limit = input.limit.unwrap_or(50).clamp(1, 200);
    let memories = db::list_memories(&state.pool, input.user_id, limit).await?;
    Ok(Json(json!({ "memories": memories })))
}

struct ApiError(AppError);

impl From<AppError> for ApiError {
    fn from(error: AppError) -> Self {
        Self(error)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status = match self.0 {
            AppError::NotFound(_) => StatusCode::NOT_FOUND,
            AppError::InvalidRequest(_) => StatusCode::BAD_REQUEST,
            AppError::Database(_) | AppError::Storage(_) => StatusCode::INTERNAL_SERVER_ERROR,
            AppError::Upstream(_) => StatusCode::BAD_GATEWAY,
        };
        let body = Json(json!({ "error": self.0.to_string() }));
        (status, body).into_response()
    }
}

#[derive(Clone)]
struct AuthConfig {
    token: Option<String>,
}

/// Requires `Authorization: Bearer <API_AUTH_TOKEN>` on protected routes. When no
/// token is configured, auth is disabled (a startup warning is logged).
async fn require_auth(State(auth): State<AuthConfig>, request: Request, next: Next) -> Response {
    if let Some(expected) = auth.token.as_deref() {
        let authorized = request
            .headers()
            .get(AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.strip_prefix("Bearer "))
            .map(|token| ct_eq(token.as_bytes(), expected.as_bytes()))
            .unwrap_or(false);
        if !authorized {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "unauthorized" })),
            )
                .into_response();
        }
    }
    next.run(request).await
}

/// Constant-time byte comparison so token checks do not leak via timing.
fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::ct_eq;

    #[test]
    fn ct_eq_matches_only_identical_bytes() {
        assert!(ct_eq(b"secret-token", b"secret-token"));
        assert!(ct_eq(b"", b""));
        assert!(!ct_eq(b"secret-token", b"secret-toker"));
        assert!(!ct_eq(b"secret", b"secret-token"));
        assert!(!ct_eq(b"", b"x"));
    }
}
