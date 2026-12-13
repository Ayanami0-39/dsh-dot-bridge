/**
 * HTTP client for the self-hosted dsh-dot-mcp-server (MCP Events relay).
 * Submits jobs to /api/jobs, long-polls /api/jobs/:id?wait=1 in bounded chunks,
 * and checks /api/status without exposing credentials.
 */

export function normalizeRelayUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

function buildAuthHeaders(token, extra = {}) {
  const headers = { ...extra };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

async function fetchJson(url, { method = 'GET', headers = {}, body, timeoutMs = 30000, signal, fetchImpl = fetch } = {}) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) {
      throw new Error('Request aborted');
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new Error(`HTTP timeout after ${timeoutMs}ms`)), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: text };
    }
    if (!res.ok) {
      const detail = data?.error || text.slice(0, 300) || `HTTP ${res.status}`;
      const err = new Error(`MCP relay ${method} ${url} failed (${res.status}): ${detail}`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

export async function checkMcpRelayStatus({ relayUrl, token, timeoutMs = 12000, signal, fetchImpl = fetch }) {
  const base = normalizeRelayUrl(relayUrl);
  if (!base) throw new Error('mcpRelayUrl is empty.');
  const data = await fetchJson(`${base}/api/status`, {
    method: 'GET',
    headers: buildAuthHeaders(token, { Accept: 'application/json' }),
    timeoutMs,
    signal,
    fetchImpl,
  });
  return {
    ok: Boolean(data?.ok),
    service: data?.service || '',
    version: data?.version || '',
    subscriptionCount: Number(data?.subscriptionCount ?? 0),
    subscriptions: Array.isArray(data?.subscriptions) ? data.subscriptions : [],
    recentJobs: Array.isArray(data?.recentJobs) ? data.recentJobs : [],
  };
}

export async function submitAndWaitMcpJob({
  relayUrl,
  token,
  queue = 'default',
  task,
  model = 'gpt-6.3-astra',
  reasoningEffort = 'ultra',
  mode = 'subagent',
  readOnly = true,
  metadata = {},
  timeoutMs = 600000,
  pollChunkSec = 55,
  signal,
  fetchImpl = fetch,
}) {
  const base = normalizeRelayUrl(relayUrl);
  if (!base) throw new Error('mcpRelayUrl is empty.');
  if (!task || !String(task).trim()) throw new Error('task must be non-empty.');

  const startedAt = Date.now();
  const createRes = await fetchJson(`${base}/api/jobs`, {
    method: 'POST',
    headers: buildAuthHeaders(token, { 'Content-Type': 'application/json', Accept: 'application/json' }),
    body: {
      queue,
      task,
      model,
      reasoning_effort: reasoningEffort,
      mode,
      read_only: readOnly,
      metadata,
    },
    timeoutMs: 30000,
    signal,
    fetchImpl,
  });

  const job = createRes?.job;
  const jobId = job?.id;
  if (!jobId) {
    throw new Error('MCP relay did not return job.id');
  }

  const deliveries = Array.isArray(createRes?.deliveries) ? createRes.deliveries : (job?.deliveries || []);
  const warnings = [];
  if (deliveries.length === 0) {
    warnings.push(`No active Dot MCP Events subscription found for queue "${queue}". Ensure your Dot is subscribed to job.created.`);
  } else if (!deliveries.some((d) => d.accepted)) {
    const errs = deliveries.map((d) => d.error || `HTTP ${d.status}`).join('; ');
    warnings.push(`Webhook delivery to OpenAI Connectors was not accepted (${errs}).`);
  }

  const deadline = startedAt + Math.max(1000, Number(timeoutMs) || 600000);
  let latestJob = job;

  while (latestJob.status !== 'completed' && latestJob.status !== 'failed') {
    if (signal?.aborted) {
      return {
        status: 'cancelled',
        source: 'mcp-events',
        jobId,
        deliveries,
        elapsedMs: Date.now() - startedAt,
        content: latestJob.result || '',
        warning: [...warnings, 'Cancelled while waiting for Dot MCP job completion.'].join(' '),
      };
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return {
        status: 'timed_out',
        source: 'mcp-events',
        jobId,
        deliveries,
        elapsedMs: Date.now() - startedAt,
        content: latestJob.result || '',
        warning: [
          ...warnings,
          `Timed out after ${Math.round((Date.now() - startedAt) / 1000)}s while job ${jobId} was in status="${latestJob.status}".`,
        ].join(' '),
      };
    }
    const chunkSec = Math.max(1, Math.min(pollChunkSec, Math.ceil(remainingMs / 1000)));
    const pollRes = await fetchJson(`${base}/api/jobs/${encodeURIComponent(jobId)}?wait=1&timeout=${chunkSec}`, {
      method: 'GET',
      headers: buildAuthHeaders(token, { Accept: 'application/json' }),
      timeoutMs: (chunkSec + 15) * 1000,
      signal,
      fetchImpl,
    });
    if (pollRes?.job) {
      latestJob = pollRes.job;
    }
  }

  return {
    status: latestJob.status === 'failed' ? 'failed' : 'completed',
    source: 'mcp-events',
    jobId,
    deliveries,
    actualModel: latestJob.actual_model || '',
    actualReasoningEffort: latestJob.actual_reasoning_effort || '',
    notes: latestJob.notes || '',
    elapsedMs: Date.now() - startedAt,
    content: latestJob.result || '',
    ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}),
  };
}
