use serde::{Deserialize, Serialize};

use crate::domain::memory::{RecallHit, RecallQuery};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContextBundleRequest {
    pub recall: RecallQuery,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContextBundle {
    pub hits: Vec<RecallHit>,
    pub instructions: Vec<String>,
    pub warnings: Vec<String>,
}
