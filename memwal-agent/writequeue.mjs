// ---------------------------------------------------------------------------
// Global serialized + batched Walrus write queue, with live per-write status.
//
// Why global, not per-namespace: every user's memories live under ONE shared
// MemWalAccount — a single Sui owned object. Sui processes transactions touching the
// same owned object (the account / sponsored gas coin) one version at a time, so firing
// several writes in parallel makes them contend on that object and the relayer's dry-run
// fails (the `Enoki 400 dry_run_failed (balance::destroy_zero)` errors seen in the wild).
// The safe answer is to serialize durable writes account-wide.
//
// Batching: instead of draining one write at a time, we collect writes that arrive within a
// short window and submit them in ONE `rememberBulkAsync` (up to `maxBatch` items, per-item
// namespace). The relayer fans an N-item bulk request into ~`2N+K` Sui txns server-side with
// its own wallet pool, so a burst of concurrent saves (the hackathon's crux) lands in a single
// round-trip instead of N serialized ~80s writes. Exactly ONE bulk request is in flight at a
// time, preserving the no-contention guarantee while collapsing the latency.
//
// Live status: rather than blocking until the write lands, we submit async and poll the relayer
// with `getRememberBulkStatus`, reporting each job's real state (queued -> running -> uploaded ->
// stored / failed) through `onProgress`. That is what lets the UI show an honest, self-updating
// "writing to Walrus" status instead of a stale guess.
//
// Lifecycle callbacks (all optional):
//   onEnqueue({ ns, item, meta })            fired synchronously when an item is buffered, so a
//                                            caller can show it (e.g. an optimistic mirror row)
//                                            before the chain write starts.
//   onProgress({ ns, item, meta, status })   fired when the relayer-reported status changes.
//   onLanded({ ns, item, result, meta, pending })  fired once, at the terminal state.
//
// Fallbacks: if the relayer lacks the async/bulk endpoints we degrade to blocking
// `rememberBulkAndWait`, then to per-item `rememberAndWait` — so correctness never depends on
// the optimisation being available.
// ---------------------------------------------------------------------------
import crypto from 'node:crypto';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TERMINAL = new Set(['done', 'failed', 'not_found']);

export function createWriteQueue({
  memwal,
  onLanded,
  onEnqueue,
  onProgress,
  timeoutMs = 120_000,
  batchWindowMs = 150, // how long to let writes accumulate before flushing a batch
  maxBatch = 20, // relayer hard cap is 20 items per rememberBulk call
  pollIntervalMs = 2500, // how often to poll relayer job status while a batch drains
} = {}) {
  const jobs = new Map(); // jobId -> { ns, items, created }
  const buffer = []; // pending { ns, meta, item } awaiting flush, FIFO
  let depth = 0; // queued-but-not-yet-written count, for backpressure visibility
  let flushing = false; // true while a batch is draining (guarantees one bulk call in flight)
  let timer = null; // pending flush timer
  let asyncSupported = true; // rememberBulkAsync + getRememberBulkStatus polling
  let bulkSupported = true; // blocking rememberBulkAndWait fallback

  function enqueue(ns, texts, meta = {}) {
    const jobId = crypto.randomUUID();
    // Callers that mirror by timestamp (the chat path returns `stored_at` and the UI polls for
    // an entry with that exact `at`) pass meta.at so the landed mirror entry matches. `key` is a
    // stable per-item handle so a caller's mirror row can be updated in place across the
    // enqueue -> progress -> landed lifecycle instead of being appended only at the end.
    const items = texts.map((text) => ({
      key: crypto.randomUUID(),
      text,
      at: meta.at || new Date().toISOString(),
      status: 'queued',
      blob_id: null,
      id: null,
      error: null,
    }));
    jobs.set(jobId, { ns, items, created: Date.now() });
    // `ns` is the mirror key the lifecycle callbacks see; `walrusNs` is the namespace the relayer
    // actually writes to. They match for normal memories, but dossiers mirror under 'profile:<ns>'
    // while living in '<ns>-profile' on Walrus — so the queue can serialize dossier writes with
    // everyone else's (killing the cross-write 429 contention) without conflating the two.
    const walrusNs = meta.walrusNs || ns;
    for (const item of items) {
      depth += 1;
      buffer.push({ ns, walrusNs, meta, item });
      try {
        onEnqueue?.({ ns, item, meta });
      } catch {
        // a throwing mirror must not block enqueue
      }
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
        for (const b of batch) progress(b, 'writing');
        if (asyncSupported) await writeAsyncBatch(batch);
        else if (bulkSupported && batch.length > 1) await writeBulkBlocking(batch);
        else await writeOne(batch[0]);
      }
    } finally {
      flushing = false;
      if (buffer.length) scheduleFlush();
    }
  }

  // Primary path: submit async, then poll the relayer for real per-job status until terminal.
  async function writeAsyncBatch(batch) {
    let jobIds;
    try {
      const acc = await memwal.rememberBulkAsync(batch.map((b) => ({ text: b.item.text, namespace: b.walrusNs })));
      jobIds = acc?.job_ids || [];
    } catch (e) {
      if (isUnsupported(e)) {
        asyncSupported = false;
        if (bulkSupported && batch.length > 1) return writeBulkBlocking(batch);
        for (const b of batch) await writeOne(b);
        return;
      }
      const error = String(e?.message || e);
      // The submit threw (network/429/etc.) — we don't know the relayer state. Mark `pending` so the
      // write-behind sweep retries; never `failed` (a recoverable write must not look dead in the UI).
      for (const b of batch) settle(b, { status: 'pending', error, pending: true });
      return;
    }
    if (jobIds.length !== batch.length) {
      // Can't map results to items reliably — fall back to a blocking write for correctness.
      if (bulkSupported && batch.length > 1) return writeBulkBlocking(batch);
      for (const b of batch) await writeOne(b);
      return;
    }
    batch.forEach((b, i) => {
      b.item.id = jobIds[i];
      progress(b, 'running');
    });

    const remaining = new Map(batch.map((b) => [b.item.id, b]));
    const deadline = Date.now() + timeoutMs;
    while (remaining.size && Date.now() < deadline) {
      await sleep(pollIntervalMs);
      let results;
      try {
        results = (await memwal.getRememberBulkStatus([...remaining.keys()]))?.results || [];
      } catch {
        continue; // transient poll error — keep waiting until the deadline
      }
      for (const s of results) {
        const b = remaining.get(s.job_id);
        if (!b) continue;
        if (s.status === 'done' && s.blob_id) {
          settle(b, { blob_id: s.blob_id, id: s.job_id, status: 'stored', pending: false });
          remaining.delete(s.job_id);
        } else if (s.status === 'failed') {
          // A genuine relayer 'failed' on this poll. In practice these ALWAYS land on a retry (the
          // write-behind sweep owns that), so hand it over as `pending` — never brand the mirror row
          // 'failed', which the UI would surface as a scary, frozen "retrying" note for a write that
          // is in fact still on its way to Walrus.
          settle(b, { id: s.job_id, status: 'pending', error: s.error || s.status, pending: true });
          remaining.delete(s.job_id);
        } else if (s.status !== 'not_found' && s.status !== b.item.status) {
          // 'not_found' is eventual-consistency noise — the async job isn't registered yet, or it
          // finished and the relayer garbage-collected it. It is NOT a terminal failure (the
          // analyze() path already treats it the same way). Keep polling; the deadline path below
          // hands any genuinely-unresolved write to the sweep as `pending`.
          progress(b, s.status); // running | uploaded | pending — surface the real relayer state
        }
      }
    }
    // Anything still unfinished at the deadline is handed to the write-behind sweep as pending.
    for (const b of remaining.values()) settle(b, { id: b.item.id, status: 'pending', error: 'write status timeout', pending: true });
  }

  // Fallback A: blocking bulk write (no intermediate states, but still batched).
  async function writeBulkBlocking(batch) {
    try {
      const res = await memwal.rememberBulkAndWait(
        batch.map((b) => ({ text: b.item.text, namespace: b.walrusNs })),
        { timeoutMs }
      );
      const results = res?.results || [];
      batch.forEach((b, i) => {
        const r = results[i];
        if (r && r.status === 'done' && r.blob_id) settle(b, { blob_id: r.blob_id, id: r.id, status: 'stored', pending: false });
        else settle(b, { status: 'pending', error: r?.error || r?.status || 'bulk write failed', pending: true });
      });
    } catch (e) {
      if (isUnsupported(e)) {
        bulkSupported = false;
        for (const b of batch) await writeOne(b);
        return;
      }
      const error = String(e?.message || e);
      // Recoverable: hand to the sweep as `pending`, not `failed`. See writeAsyncBatch for why.
      for (const b of batch) settle(b, { status: 'pending', error, pending: true });
    }
  }

  // Fallback B: single durable write.
  async function writeOne(b) {
    try {
      const r = await memwal.rememberAndWait(b.item.text, b.walrusNs, { timeoutMs });
      if (r?.blob_id) settle(b, { blob_id: r.blob_id, id: r.id, status: 'stored', pending: false });
      else settle(b, { id: r?.id || null, status: 'pending', pending: true });
    } catch (e) {
      // Recoverable: hand to the sweep as `pending`, not `failed`. See writeAsyncBatch for why.
      settle(b, { status: 'pending', error: String(e?.message || e), pending: true });
    }
  }

  // Report a (non-terminal) status change for an item.
  function progress(b, status) {
    if (b.item.status === status) return;
    b.item.status = status;
    try {
      onProgress?.({ ns: b.ns, item: b.item, meta: b.meta, status });
    } catch {
      // ignore mirror errors
    }
  }

  // Finalise one item: update its job-visible fields, drop the depth counter, and fire onLanded
  // with the same shape every caller already relies on ({ ns, item, result, meta, pending }).
  function settle(b, { blob_id = null, id = null, status, error = null, pending }) {
    const { ns, meta, item } = b;
    item.blob_id = blob_id;
    if (id != null) item.id = id;
    item.error = error;
    item.status = status;
    depth -= 1;
    const result = blob_id || item.id ? { blob_id, id: item.id } : null;
    try {
      onLanded?.({ ns, item, result, meta, pending });
    } catch {
      // a throwing mirror must not wedge the queue
    }
  }

  function isUnsupported(e) {
    const s = String(e?.message || e).toLowerCase();
    return s.includes('404') || s.includes('501') || s.includes('not found') || s.includes('cannot post') || s.includes('unsupported') || s.includes('is not a function');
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
