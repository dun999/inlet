// ---------------------------------------------------------------------------
// Global serialized + batched Walrus write queue.
//
// Why global, not per-namespace: every user's memories live under ONE shared
// MemWalAccount — a single Sui owned object. Sui processes transactions touching the
// same owned object (the account / sponsored gas coin) one version at a time, so firing
// several `rememberAndWait` calls in parallel makes them contend on that object and the
// relayer's dry-run fails (the `Enoki 400 dry_run_failed (balance::destroy_zero)` errors
// seen in the wild). The safe answer is to serialize durable writes account-wide.
//
// Batching: instead of draining one write at a time, we collect writes that arrive within a
// short window and flush them in ONE `rememberBulkAndWait` (up to `maxBatch` items, per-item
// namespace). The relayer batches an N-item bulk request into ~`2N+K` Sui txns server-side
// using its own wallet pool, so a burst of concurrent saves (the hackathon's crux) lands in a
// single round-trip instead of N serialized ~72s writes. We keep exactly ONE bulk request in
// flight at a time, preserving the no-contention guarantee while collapsing the latency.
//
// Callers get a job id back immediately and poll it; nothing blocks on the chain. A lone write
// (batch of one) still goes through `rememberAndWait`, so the common single-save path is
// behaviourally identical to before. If the relayer ever lacks bulk support we fall back to
// per-item `rememberAndWait` automatically.
// ---------------------------------------------------------------------------
import crypto from 'node:crypto';

export function createWriteQueue({
  memwal,
  onLanded,
  timeoutMs = 120_000,
  batchWindowMs = 150, // how long to let writes accumulate before flushing a batch
  maxBatch = 20, // relayer hard cap is 20 items per rememberBulk call
} = {}) {
  const jobs = new Map(); // jobId -> { ns, items, created }
  const buffer = []; // pending { ns, meta, item } awaiting flush, FIFO
  let depth = 0; // queued-but-not-yet-written count, for backpressure visibility
  let flushing = false; // true while a batch is draining (guarantees one bulk call in flight)
  let timer = null; // pending flush timer
  let bulkSupported = true; // flips false if the relayer rejects rememberBulk

  function enqueue(ns, texts, meta = {}) {
    const jobId = crypto.randomUUID();
    // Callers that mirror by timestamp (the chat path returns `stored_at` and the UI polls for
    // an entry with that exact `at`) pass meta.at so the landed mirror entry matches.
    const items = texts.map((text) => ({
      text,
      at: meta.at || new Date().toISOString(),
      status: 'queued',
      blob_id: null,
      id: null,
      error: null,
    }));
    jobs.set(jobId, { ns, items, created: Date.now() });
    for (const item of items) {
      depth += 1;
      buffer.push({ ns, meta, item });
    }
    scheduleFlush();
    return jobId;
  }

  function scheduleFlush() {
    if (flushing || timer || buffer.length === 0) return;
    timer = setTimeout(() => {
      timer = null;
      flush().catch(() => {});
    }, batchWindowMs);
    timer.unref?.();
  }

  // Drain the buffer in batches of <= maxBatch, one batch in flight at a time.
  async function flush() {
    if (flushing || buffer.length === 0) return;
    flushing = true;
    try {
      while (buffer.length) {
        const batch = buffer.splice(0, maxBatch);
        for (const b of batch) b.item.status = 'writing';
        if (bulkSupported && batch.length > 1) {
          await writeBulk(batch);
        } else {
          await writeOne(batch[0]);
        }
      }
    } finally {
      flushing = false;
      if (buffer.length) scheduleFlush();
    }
  }

  async function writeBulk(batch) {
    try {
      const res = await memwal.rememberBulkAndWait(
        batch.map((b) => ({ text: b.item.text, namespace: b.ns })),
        { timeoutMs }
      );
      const results = res?.results || [];
      batch.forEach((b, i) => {
        const r = results[i];
        if (r && r.status === 'done' && r.blob_id) {
          settle(b, { blob_id: r.blob_id, id: r.id, status: 'stored', pending: false });
        } else {
          // failed/timeout (or a missing result) -> hand to the mirror as pending so the existing
          // write-behind sweep retries it.
          settle(b, { status: 'pending', error: r?.error || r?.status || 'bulk write failed', pending: true });
        }
      });
    } catch (e) {
      if (isUnsupported(e)) {
        // Relayer doesn't speak bulk — degrade to per-item writes for this and every future batch.
        bulkSupported = false;
        for (const b of batch) await writeOne(b);
        return;
      }
      // Whole-batch failure -> mark each pending; the retry sweep backstops them.
      const error = String(e?.message || e);
      for (const b of batch) settle(b, { status: 'failed', error, pending: true });
    }
  }

  async function writeOne(b) {
    try {
      const r = await memwal.rememberAndWait(b.item.text, b.ns, { timeoutMs });
      if (r?.blob_id) {
        settle(b, { blob_id: r.blob_id, id: r.id, status: 'stored', pending: false });
      } else {
        settle(b, { id: r?.id || null, status: 'pending', pending: true });
      }
    } catch (e) {
      settle(b, { status: 'failed', error: String(e?.message || e), pending: true });
    }
  }

  // Finalise one item: update its job-visible fields, drop the depth counter, and fire onLanded
  // with the same shape every caller already relies on ({ ns, item, result, meta, pending }).
  function settle(b, { blob_id = null, id = null, status, error = null, pending }) {
    const { ns, meta, item } = b;
    item.blob_id = blob_id;
    item.id = id;
    item.error = error;
    item.status = status;
    depth -= 1;
    const result = blob_id || id ? { blob_id, id } : null;
    try {
      onLanded?.({ ns, item, result, meta, pending });
    } catch {
      // a throwing mirror must not wedge the queue
    }
  }

  function isUnsupported(e) {
    const s = String(e?.message || e).toLowerCase();
    return s.includes('404') || s.includes('501') || s.includes('not found') || s.includes('cannot post') || s.includes('unsupported');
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
