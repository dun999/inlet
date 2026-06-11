use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::app::{AppError, AppResult};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

impl ChatMessage {
    pub fn system(content: impl Into<String>) -> Self {
        Self {
            role: "system".to_string(),
            content: content.into(),
        }
    }

    pub fn user(content: impl Into<String>) -> Self {
        Self {
            role: "user".to_string(),
            content: content.into(),
        }
    }
}

#[async_trait]
pub trait LlmClient: Send + Sync + 'static {
    async fn chat(&self, messages: &[ChatMessage]) -> AppResult<String>;
    fn enabled(&self) -> bool {
        true
    }
}

/// Client for any OpenAI-compatible `/chat/completions` endpoint (OpenAI, DeepSeek,
/// swiftrouter, etc.). Reads the assistant message `content`; reasoning models that
/// also return `reasoning_content` are handled transparently (we use `content`).
pub struct OpenAiCompatClient {
    client: reqwest::Client,
    base_url: String,
    api_key: String,
    model: String,
    max_tokens: u32,
}

impl OpenAiCompatClient {
    pub fn new(base_url: String, api_key: String, model: String) -> AppResult<Self> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(120))
            .build()
            .map_err(|error| {
                AppError::Upstream(format!("failed to build LLM HTTP client: {error}"))
            })?;
        Ok(Self {
            client,
            base_url: base_url.trim_end_matches('/').to_string(),
            api_key,
            model,
            max_tokens: 1024,
        })
    }
}

#[async_trait]
impl LlmClient for OpenAiCompatClient {
    async fn chat(&self, messages: &[ChatMessage]) -> AppResult<String> {
        let url = format!("{}/chat/completions", self.base_url);
        let body = json!({
            "model": self.model,
            "messages": messages,
            "max_tokens": self.max_tokens,
            "stream": false,
        });

        let response = self
            .client
            .post(&url)
            .bearer_auth(&self.api_key)
            .json(&body)
            .send()
            .await
            .map_err(|error| AppError::Upstream(format!("LLM request failed: {error}")))?;

        if !response.status().is_success() {
            let status = response.status();
            let detail = response.text().await.unwrap_or_default();
            return Err(AppError::Upstream(format!("LLM returned {status}: {detail}")));
        }

        let value: Value = response
            .json()
            .await
            .map_err(|error| AppError::Upstream(format!("LLM returned invalid JSON: {error}")))?;

        let content = parse_chat_content(&value);
        if content.is_empty() {
            return Err(AppError::Upstream(
                "LLM returned an empty completion".to_string(),
            ));
        }
        Ok(content)
    }
}

/// Fallback used when no LLM is configured, so the rest of the app still builds and
/// runs. Any agent call returns a clear error instead of panicking.
pub struct DisabledLlm;

#[async_trait]
impl LlmClient for DisabledLlm {
    async fn chat(&self, _messages: &[ChatMessage]) -> AppResult<String> {
        Err(AppError::Upstream(
            "LLM is not configured (set LLM_API_KEY)".to_string(),
        ))
    }

    fn enabled(&self) -> bool {
        false
    }
}

/// Selects the LLM client from the environment. Defaults to `DisabledLlm` so local
/// dev/test runs need no API key.
pub fn llm_from_env() -> Arc<dyn LlmClient> {
    let api_key = std::env::var("LLM_API_KEY").unwrap_or_default();
    if api_key.trim().is_empty() {
        tracing::warn!("LLM_API_KEY not set; agent chat is disabled");
        return Arc::new(DisabledLlm);
    }
    let base_url =
        std::env::var("LLM_BASE_URL").unwrap_or_else(|_| "https://api.openai.com/v1".to_string());
    let model = std::env::var("LLM_MODEL").unwrap_or_else(|_| "gpt-4o-mini".to_string());

    match OpenAiCompatClient::new(base_url, api_key, model) {
        Ok(client) => {
            tracing::info!("LLM client configured");
            Arc::new(client)
        }
        Err(error) => {
            tracing::warn!(%error, "failed to build LLM client; agent disabled");
            Arc::new(DisabledLlm)
        }
    }
}

fn parse_chat_content(value: &Value) -> String {
    value
        .get("choices")
        .and_then(|choices| choices.get(0))
        .and_then(|choice| choice.get("message"))
        .and_then(|message| message.get("content"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_chat_content_reads_message_content() {
        let value = json!({
            "choices": [
                { "message": { "role": "assistant", "content": "Brazil look strong." } }
            ]
        });
        assert_eq!(parse_chat_content(&value), "Brazil look strong.");
    }

    #[test]
    fn parse_chat_content_handles_missing_content() {
        let value = json!({ "choices": [ { "message": { "role": "assistant" } } ] });
        assert_eq!(parse_chat_content(&value), "");
    }
}
