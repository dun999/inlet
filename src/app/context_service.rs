use crate::{
    app::{memory_service::MemoryService, AppResult},
    domain::context::{ContextBundle, ContextBundleRequest},
};

#[derive(Clone)]
pub struct ContextService {
    memory_service: MemoryService,
}

impl ContextService {
    pub fn new(memory_service: MemoryService) -> Self {
        Self { memory_service }
    }

    pub async fn build_context(&self, request: ContextBundleRequest) -> AppResult<ContextBundle> {
        let hits = self.memory_service.recall(request.recall).await?;
        let warnings = hits
            .iter()
            .filter(|hit| hit.score < 0.5)
            .map(|hit| format!("Low-confidence memory candidate: {}", hit.memory.id))
            .collect();

        Ok(ContextBundle {
            hits,
            instructions: vec![
                "Use exact prediction memories for direct prediction questions.".to_string(),
                "Do not treat stale, expired, deleted, disputed, or superseded memories as current truth.".to_string(),
                "When using a memory, cite its claim and provenance-friendly reason.".to_string(),
                "If memory evidence is weak, ask for confirmation instead of inventing continuity.".to_string(),
            ],
            warnings,
        })
    }
}
