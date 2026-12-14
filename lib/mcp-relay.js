// Only this module handles HTTP. Never forward server text, request URLs or native
// exceptions to the tool executor (which may persist them in a session log).
import { setTimeout as delay } from 'node:timers/promises';

export function normalizeRelayUrl(url) {
  const base = String(url || '').trim().replace(/\/+$/, '');
  if (!base) return '';
  try {
    const parsed = new URL(base);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
    if ((parsed.protocol === 'https:' || (parsed.protocol === 'http:' && local)) &&
        !parsed.username && !parsed.password && !/[?#\\]/.test(base)) {
      return parsed.href.replace(/\/+$/, '');
    }
  } catch { /* invalid configuration */ }
  return '';
}

export const validJobId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
export const validOperationId = id => typeof id === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id);
export const jobStates = ['pending', 'claimed', 'completed', 'failed', 'cancelled'];
const count = n => Number.isSafeInteger(n) && n >= 0;

export function compatible(version) {
  const parts = typeof version === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?$/.exec(version);
  return Boolean(parts && (Number(parts[1]) > 0 || Number(parts[2]) >= 2));
}

export class RelayError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}
export const safeError = err => err instanceof RelayError ? err.message : 'Relay request failed.';

export async function request(client, path, { method = 'GET', body, operationId, timeoutMs = 12000 } = {}) {
  const { relayUrl, token, signal, fetchImpl = fetch } = client;
  const base = normalizeRelayUrl(relayUrl);
  if (!base || !token) throw new RelayError('Check mcpRelayUrl and ADMIN_TOKEN configuration.');
  const timer = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timer]) : timer;
  try {
    combined.throwIfAborted();
    const res = await fetchImpl(`${base}/api/${path}`, {
      method, signal: combined, redirect: 'error', cache: 'no-store',
      headers: {
        Authorization: `Bearer ${token}`, Accept: 'application/json',
        ...(operationId && { 'Idempotency-Key': operationId }),
        ...(body && { 'Content-Type': 'application/json' }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    if (!res.ok) {
      const status = Number.isInteger(res.status) ? res.status : 0;
      await res.body?.cancel?.().catch(() => {});
      throw new RelayError(`Relay HTTP ${status}.`, status);
    }
    if (res.status !== 200 && !(operationId && res.status === 201)) throw new RelayError('Unexpected HTTP response.');
    const data = JSON.parse(await res.text());
    if (data?.ok !== true) throw new RelayError('Invalid relay response.');
    return data;
  } catch (err) {
    if (err instanceof RelayError) throw err;
    throw new RelayError(signal?.aborted ? 'Request interrupted.' : timer.aborted ? 'Request timed out.' : 'Network or invalid JSON response.');
  }
}

export async function checkMcpRelayStatus(client) {
  return request(client, 'status', { timeoutMs: client.timeoutMs || 12000 });
}

export async function requireCompatible(client, check = checkMcpRelayStatus, hybrid = false) {
  const status = await check(client);
  if (hybrid && status?.hybridTeams!==true) throw new RelayError('Hybrid teams require the extended relay 0.4.0 or newer.');
  if (status?.ok !== true || !compatible(status.version)) {
    throw new RelayError('Relay >= 0.2.0 required; write blocked. Upgrade the server first.');
  }
}

function parseJob(data, expectedId) {
  const job = data.job;
  if (!validJobId(job?.id) || (expectedId && job.id !== expectedId) || !jobStates.includes(job.status)) {
    throw new RelayError('Invalid job response.');
  }
  return job;
}

// The caller records the operation *before* this POST and checks compatibility
// on every submission (including retries). Never auto-retry an ambiguous write.
export async function submitMcpJob(client, operationId, body) {
  if (!validOperationId(operationId)) throw new RelayError('Invalid operation UUID.');
  const data = await request(client, 'jobs', { method: 'POST', body, operationId, timeoutMs: 30000 });
  const job = parseJob(data);
  if (typeof data.replayed !== 'boolean' || !count(data.queuedDeliveries)) {
    throw new RelayError('Invalid submission receipt.');
  }
  return { job, replayed: data.replayed, queuedDeliveries: data.queuedDeliveries };
}

export async function lookupMcpJob(client, { jobId, operationId }) {
  if (operationId && validOperationId(operationId)) return parseJob(await request(client, `operations/${operationId}`));
  if (!validJobId(jobId)) throw new RelayError('Invalid job ID.');
  return parseJob(await request(client, `jobs/${jobId}`), jobId);
}

export async function cancelMcpJob(client, jobId) {
  if (!validJobId(jobId)) throw new RelayError('Invalid job ID.');
  return parseJob(await request(client, `jobs/${jobId}/cancel`, { method: 'POST' }), jobId);
}

export async function waitForJob(client, initial, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let job = initial;
  while (['pending', 'claimed'].includes(job.status)) {
    const remaining = deadline - Date.now();
    if (client.signal?.aborted) return { job, stopped: 'stopped_waiting' };
    if (remaining <= 0) return { job, stopped: 'timed_out' };
    const seconds = Math.min(55, Math.ceil(remaining / 1000));
    const before = Date.now();
    try {
      const path = `jobs/${job.id}?wait=1&timeout=${seconds}`;
      const data = await request(client, path, { timeoutMs: Math.min(remaining, (seconds + 10) * 1000) });
      job = parseJob(data, job.id);
      // Some servers return immediately on pending jobs. Avoid a tight loop.
      if (['pending', 'claimed'].includes(job.status) && Date.now() - before < 150) {
        await delay(Math.min(remaining, 200), undefined, { signal: client.signal });
      }
    } catch (err) {
      if (client.signal?.aborted) return { job, stopped: 'stopped_waiting' };
      if (Date.now() >= deadline) return { job, stopped: 'timed_out' };
      return { job, stopped: 'wait_error', error: safeError(err) };
    }
  }
  return { job };
}
