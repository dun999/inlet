use std::sync::Arc;

use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use crate::{
    app::{
        memory_service::{MemoryService, WriteMemoryInput},
        AppResult,
    },
    domain::memory::{MemoryType, RecallQuery, VisibilityScope},
    infra::llm::{ChatMessage, LlmClient},
};

#[derive(Debug, Clone, Deserialize)]
pub struct AgentChatInput {
    pub user_id: Uuid,
    pub session_id: Option<Uuid>,
    pub message: String,
    /// Optional in-session conversation so far (for short-term coherence). Long-term
    /// continuity comes from recalled memory, not this list.
    #[serde(default)]
    pub history: Vec<ChatTurn>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ChatTurn {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct UsedMemory {
    pub claim: String,
    pub memory_type: MemoryType,
    pub walrus_blob_id: Option<String>,
    pub score: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct AgentChatOutput {
    pub reply: String,
    pub memories_used: Vec<UsedMemory>,
    pub stored_memory_id: Uuid,
    pub stored_walrus_blob_id: Option<String>,
}

#[derive(Clone)]
pub struct AgentService {
    memory: MemoryService,
    llm: Arc<dyn LlmClient>,
}

impl AgentService {
    pub fn new(memory: MemoryService, llm: Arc<dyn LlmClient>) -> Self {
        Self { memory, llm }
    }

    pub async fn chat(&self, input: AgentChatInput) -> AppResult<AgentChatOutput> {
        // 1. Recall long-term memory relevant to this message.
        let hits = self
            .memory
            .recall(RecallQuery {
                user_id: input.user_id,
                session_id: input.session_id,
                query: input.message.clone(),
                memory_types: Vec::new(),
                include_public: false,
                limit: 6,
            })
            .await?;

        // 2. Build the prompt with the recalled memory as grounding.
        let memory_section = if hits.is_empty() {
            "(no stored memories yet — this may be a new user)".to_string()
        } else {
            hits.iter()
                .map(|hit| format!("- {}", hit.memory.claim.trim()))
                .collect::<Vec<_>>()
                .join("\n")
        };

        let system = format!(
            "You are a World Cup 2026 prediction assistant with persistent long-term memory.\n\
             You help the user reason about teams and matches, make predictions, and you remember \
             their opinions, biases, and past predictions across sessions.\n\
             Be concise, direct, and clear. When the remembered context below is relevant, reference \
             it naturally (for example: \"Last time you said you trust Brazil...\"). \
             Never invent memories; only use what is listed below. Respond naturally as an assistant \
             and do not announce, list, or narrate what you are saving to memory — the app shows that \
             to the user separately.\n\n\
             What you remember about this user:\n{memory_section}"
        );

        let mut messages = Vec::with_capacity(input.history.len() + 2);
        messages.push(ChatMessage::system(system));
        for turn in &input.history {
            messages.push(ChatMessage {
                role: turn.role.clone(),
                content: turn.content.clone(),
            });
        }
        messages.push(ChatMessage::user(input.message.clone()));

        // 3. Ask the model.
        let reply = self.llm.chat(&messages).await?;

        // 4. Persist this turn so it is recalled in future sessions (stored on Walrus).
        let stored = self
            .memory
            .write_memory(WriteMemoryInput {
                user_id: input.user_id,
                session_id: input.session_id,
                memory_type: MemoryType::OpinionFragment,
                visibility: VisibilityScope::Private,
                claim: input.message.clone(),
                payload: json!({ "role": "user", "message": input.message }),
                confidence: Decimal::new(6, 1),
                importance: Decimal::new(5, 1),
                sensitivity: "low".to_string(),
                source: "agent_chat".to_string(),
                source_ref: None,
                idempotency_key: None,
                source_text: Some(input.message.clone()),
                evidence_span: None,
            })
            .await?;

        let memories_used = hits
            .into_iter()
            .map(|hit| UsedMemory {
                claim: hit.memory.claim,
                memory_type: hit.memory.memory_type,
                walrus_blob_id: hit.memory.walrus_blob_id,
                score: hit.score,
            })
            .collect();

        Ok(AgentChatOutput {
            reply,
            memories_used,
            stored_memory_id: stored.memory.id,
            stored_walrus_blob_id: stored.memory.walrus_blob_id,
        })
    }
}
