// ---------------------------------------------------------------------------
// Global serialized Walrus write queue.
//
// Why global, not per-namespace: every user's memories live under ONE shared
// MemWalAccount — a single Sui owned object. Sui processes transactions touching the
// same owned object (the account / sponsored gas coin) one version at a time, so firing
// several `rememberAndWait` calls in parallel makes them contend on that object and the
// relayer's dry-run fails (the `Enoki 400 dry_run_failed (balance::destroy_zero)` errors
// seen in the wild). The safe answer is to serialize durable writes account-wide and let
// the slow (~72s) mainnet writes drain one at a time. Recall stays instant because the hot
// Postgres tier is written synchronously at enqueue, before the durable write lands.
//
// Callers get a job id back immediately and poll it; nothing blocks on the chain.
// ---------------------------------------------------------------------------
import crypto from 'node:crypto';

export function createWriteQueue({ memwal, onLanded, timeoutMs = 120_000 } = {}) {
  const jobs = new Map(); // jobId -> { ns, items, created }
  let chain = Promise.resolve(); // single FIFO across ALL namespaces and jobs
  let depth = 0; // queued-but-not-yet-written count, for backpressure visibility

  function enqueue(ns, texts, meta = {}) {
    const jobId = crypto.randomUUID();
    // Callers that mirror by timestamp (the chat path returns `stored_at` and the UI polls for
    // an entry with that exact `at`) pass meta.at so the landed mirror entry matches.
    const items = texts.map((text) => ({ text, at: meta.at || new Date().toISOString(), status: 'queued', blob_id: null, id: null, error: null }));
    jobs.set(jobId, { ns, items, created: Date.now() });
    for (const item of items) {
      depth += 1;
      chain = chain
        .then(async () => {
          item.status = 'writing';
          try {
            const r = await memwal.rememberAndWait(item.text, ns, { timeoutMs });
            item.blob_id = r?.blob_id || null;
            item.id = r?.id || null;
            item.status = item.blob_id ? 'stored' : 'pending';
            onLanded?.({ ns, item, result: r, meta, pending: !item.blob_id });
          } catch (e) {
            item.status = 'failed';
            item.error = String(e?.message || e);
            // Hand it to the mirror as pending so the existing write-behind sweep retries it.
            onLanded?.({ ns, item, result: null, meta, pending: true });
          } finally {
            depth -= 1;
          }
        })
        .catch(() => {
          depth -= 1;
        });
    }
    return jobId;
  }

  function getJob(id) {
    const j = jobs.get(id);
    if (!j) return null;
    return {
      id,
      namespace: j.ns,
      created_at: new Date(j.created).toISOString(),
      done: j.items.every((i) => i.status === 'stored' || i.status === 'pending' || i.status === 'failed'),
      items: j.items.map(({ text, at, status, blob_id, error }) => ({ text, at, status, blob_id, error })),
    };
  }

  const pendingDepth = () => depth;

  // Forget finished jobs after an hour so the map cannot grow unbounded.
  setInterval(() => {
    const cutoff = Date.now() - 3600_000;
    for (const [id, j] of jobs) if (j.created < cutoff) jobs.delete(id);
  }, 600_000).unref?.();

  return { enqueue, getJob, pendingDepth };
}
