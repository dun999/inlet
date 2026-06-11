use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use serde_json::Value;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::app::{AppError, AppResult};

#[derive(Debug, Clone)]
pub struct StoredBlob {
    pub blob_id: String,
    pub proof: Option<String>,
}

#[async_trait]
pub trait MemoryBlobStore: Send + Sync + 'static {
    async fn write_memory_blob(&self, memory_id: Uuid, payload: &Value) -> AppResult<StoredBlob>;
    async fn read_memory_blob(&self, blob_id: &str) -> AppResult<Value>;
    async fn verify_memory_blob(&self, blob_id: &str, proof: Option<&str>) -> AppResult<bool>;
}

#[derive(Debug, Clone, Default)]
pub struct LocalWalrusStub;

#[async_trait]
impl MemoryBlobStore for LocalWalrusStub {
    async fn write_memory_blob(&self, memory_id: Uuid, _payload: &Value) -> AppResult<StoredBlob> {
        Ok(StoredBlob {
            blob_id: format!("local-walrus-stub:{memory_id}"),
            proof: Some("local-proof-placeholder".to_string()),
        })
    }

    async fn read_memory_blob(&self, _blob_id: &str) -> AppResult<Value> {
        Err(AppError::Storage(
            "LocalWalrusStub does not persist blob bodies".to_string(),
        ))
    }

    async fn verify_memory_blob(&self, _blob_id: &str, _proof: Option<&str>) -> AppResult<bool> {
        Ok(true)
    }
}

/// Real adapter over the Walrus HTTP publisher/aggregator interface.
///
/// Writes go to the publisher (`PUT {publisher}/v1/blobs`) and reads come from the
/// aggregator (`GET {aggregator}/v1/blobs/{blob_id}`). The integrity `proof` is a
/// sha256 over the exact bytes stored, so a re-fetch can detect storage/transit
/// corruption end-to-end without needing Sui RPC. Stronger on-chain availability
/// verification (querying the Sui blob object) is a deliberate follow-up.
#[derive(Debug, Clone)]
pub struct WalrusHttpBlobStore {
    client: reqwest::Client,
    publisher_url: String,
    aggregator_url: String,
    epochs: u32,
}

impl WalrusHttpBlobStore {
    pub fn new(publisher_url: String, aggregator_url: String, epochs: u32) -> AppResult<Self> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|error| {
                AppError::Storage(format!("failed to build Walrus HTTP client: {error}"))
            })?;
        Ok(Self {
            client,
            publisher_url: publisher_url.trim_end_matches('/').to_string(),
            aggregator_url: aggregator_url.trim_end_matches('/').to_string(),
            epochs,
        })
    }

    async fn fetch_blob_bytes(&self, blob_id: &str) -> AppResult<Option<Vec<u8>>> {
        let url = format!("{}/v1/blobs/{}", self.aggregator_url, blob_id);
        let response = self
            .client
            .get(&url)
            .send()
            .await
            .map_err(|error| AppError::Storage(format!("walrus aggregator request failed: {error}")))?;
        if !response.status().is_success() {
            return Ok(None);
        }
        let bytes = response
            .bytes()
            .await
            .map_err(|error| AppError::Storage(format!("failed to read walrus blob body: {error}")))?;
        Ok(Some(bytes.to_vec()))
    }
}

#[async_trait]
impl MemoryBlobStore for WalrusHttpBlobStore {
    async fn write_memory_blob(&self, _memory_id: Uuid, payload: &Value) -> AppResult<StoredBlob> {
        let bytes = serde_json::to_vec(payload)
            .map_err(|error| AppError::Storage(format!("failed to serialize memory blob: {error}")))?;
        let proof = sha256_hex(&bytes);

        let url = format!("{}/v1/blobs?epochs={}", self.publisher_url, self.epochs);
        let response = self
            .client
            .put(&url)
            .body(bytes)
            .send()
            .await
            .map_err(|error| AppError::Storage(format!("walrus publisher request failed: {error}")))?;

        if !response.status().is_success() {
            let status = response.status();
            let detail = response.text().await.unwrap_or_default();
            return Err(AppError::Storage(format!(
                "walrus publisher returned {status}: {detail}"
            )));
        }

        let body: Value = response.json().await.map_err(|error| {
            AppError::Storage(format!("walrus publisher returned invalid JSON: {error}"))
        })?;
        let blob_id = parse_blob_id(&body)?;

        Ok(StoredBlob {
            blob_id,
            proof: Some(proof),
        })
    }

    async fn read_memory_blob(&self, blob_id: &str) -> AppResult<Value> {
        let bytes = self
            .fetch_blob_bytes(blob_id)
            .await?
            .ok_or_else(|| AppError::Storage(format!("walrus blob {blob_id} not retrievable")))?;
        serde_json::from_slice(&bytes)
            .map_err(|error| AppError::Storage(format!("walrus blob is not valid JSON: {error}")))
    }

    async fn verify_memory_blob(&self, blob_id: &str, proof: Option<&str>) -> AppResult<bool> {
        let Some(bytes) = self.fetch_blob_bytes(blob_id).await? else {
            return Ok(false);
        };
        match proof {
            Some(expected) => Ok(sha256_hex(&bytes) == expected),
            // No stored commitment: a retrievable, well-formed blob is the best we can assert.
            None => Ok(serde_json::from_slice::<Value>(&bytes).is_ok()),
        }
    }
}

/// Selects the blob store from the environment. Defaults to the offline stub so
/// local/dev/test stay self-contained; the real adapter is opt-in via env.
pub fn blob_store_from_env() -> Arc<dyn MemoryBlobStore> {
    let publisher_url = std::env::var("WALRUS_PUBLISHER_URL").unwrap_or_default();
    if publisher_url.trim().is_empty() {
        return Arc::new(LocalWalrusStub);
    }

    let aggregator_url = std::env::var("WALRUS_AGGREGATOR_URL").unwrap_or_default();
    if aggregator_url.trim().is_empty() {
        tracing::warn!(
            "WALRUS_PUBLISHER_URL is set but WALRUS_AGGREGATOR_URL is missing; using local stub"
        );
        return Arc::new(LocalWalrusStub);
    }

    let epochs = std::env::var("WALRUS_EPOCHS")
        .ok()
        .and_then(|value| value.parse::<u32>().ok())
        .unwrap_or(5);

    match WalrusHttpBlobStore::new(publisher_url, aggregator_url, epochs) {
        Ok(store) => {
            tracing::info!("using Walrus HTTP blob store");
            Arc::new(store)
        }
        Err(error) => {
            tracing::warn!(%error, "failed to build Walrus HTTP blob store; using local stub");
            Arc::new(LocalWalrusStub)
        }
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Extracts the blob id from a Walrus publisher response, which is either a
/// `newlyCreated` (first store) or `alreadyCertified` (re-store) shape.
fn parse_blob_id(body: &Value) -> AppResult<String> {
    if let Some(blob_id) = body
        .get("newlyCreated")
        .and_then(|value| value.get("blobObject"))
        .and_then(|value| value.get("blobId"))
        .and_then(Value::as_str)
    {
        return Ok(blob_id.to_string());
    }
    if let Some(blob_id) = body
        .get("alreadyCertified")
        .and_then(|value| value.get("blobId"))
        .and_then(Value::as_str)
    {
        return Ok(blob_id.to_string());
    }
    Err(AppError::Storage(format!(
        "walrus publisher response missing blobId: {body}"
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn sha256_hex_is_stable_and_hex() {
        let hash = sha256_hex(b"walrus");
        assert_eq!(hash.len(), 64);
        assert!(hash.chars().all(|ch| ch.is_ascii_hexdigit()));
        assert_eq!(sha256_hex(b"walrus"), hash);
        assert_ne!(sha256_hex(b"walrus!"), hash);
    }

    #[test]
    fn parse_blob_id_handles_newly_created() {
        let body = json!({
            "newlyCreated": { "blobObject": { "id": "0xabc", "blobId": "BLOB123" } }
        });
        assert_eq!(parse_blob_id(&body).unwrap(), "BLOB123");
    }

    #[test]
    fn parse_blob_id_handles_already_certified() {
        let body = json!({ "alreadyCertified": { "blobId": "BLOB456" } });
        assert_eq!(parse_blob_id(&body).unwrap(), "BLOB456");
    }

    #[test]
    fn parse_blob_id_errors_without_blob_id() {
        let body = json!({ "unexpected": true });
        assert!(parse_blob_id(&body).is_err());
    }
}
