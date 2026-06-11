pub mod agent_service;
pub mod calibration_service;
pub mod context_service;
pub mod memory_service;
pub mod prediction_service;

use thiserror::Error;

pub type AppResult<T> = Result<T, AppError>;

#[derive(Debug, Error)]
pub enum AppError {
    #[error("not found: {0}")]
    NotFound(&'static str),
    #[error("invalid request: {0}")]
    InvalidRequest(String),
    #[error("database error: {0}")]
    Database(#[from] sqlx::Error),
    #[error("storage error: {0}")]
    Storage(String),
    #[error("upstream service error: {0}")]
    Upstream(String),
}
