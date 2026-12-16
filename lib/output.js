import { compatible, jobStates, validJobId } from './mcp-relay.js';

export const str = { type: 'string' }, bool = { type: 'boolean' }, int = { type: 'integer' };
export const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const array = items => ({ type: 'array', items });

// Redact before truncation and before returning the canonical value, not just
// in render(): DSH also exposes canonical JSON to programmatic callers.
export function redactor(base, token) {
  const path = base && new URL(base).pathname;
  const parts = [base, path, token, base && new URL(base).origin];
  if (path) {
    try { parts.push(decodeURIComponent(path)); } catch { /* malformed escape */ }
    parts.push(...path.split('/').filter(p => p.length >= 6));
  }
  const needles = [...new Set(parts.filter(p => p && p !== '/'))].sort((a,b) => b.length - a.length);
  return value => {
    let text = typeof value === 'string' ? value : '';
    for (const part of needles) text = text.replaceAll(part, '[redacted]');
    return text.replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]');
  };
}

export function truncate(text, max) {
  if (text.length <= max) return { content: text };
  const head = Math.floor(max * 0.65), tail = max - head - 100;
  return { truncated: true, content: `${text.slice(0, head)}\n[${text.length - head - tail} chars omitted by maxOutputChars=${max}]\n${text.slice(-tail)}` };
}

export const jobOutput = {
  schema: object({
    stage: str, heartbeatAt: str, leaseUntil: str,
    team: str, turn: int, status: str, remoteStatus: str, operationId: str, jobId: str, taskId: str,
    queue: str, model: str, reasoningEffort: str, displayLabel: str, mode: str, readOnly: bool,
    reportedModel: str, reportedReasoningEffort: str, elapsedMs: int, replayed: bool,
    queuedDeliveries: int, content: str, notes: str, truncated: bool, warning: str,
  }, ['status']),
  render(_args, value) {
    const { status, content, notes, warning, ...meta } = value;
    return [{ type: 'text', text: [
      `[${status}] ${JSON.stringify(meta)}`,
      value.displayLabel && `Requested: ${value.displayLabel}`,
      value.reportedModel && 'Reported model is self-reported, not verified.',
      warning, notes, content,
    ].filter(Boolean).join('\n') }];
  },
};

export const statusOutput = {
  schema: object({
    version: str, mcpConfigured: bool, mcpTokenConfigured: bool, mcpTokenSource: str,
    mcpQueue: str, mcpReachable: bool, mcpService: str, mcpVersion: str, mcpCompatible: bool,
    mcpSubscriptionCount: int, mcpQueueSubscriptionCount: int, mcpOutbox: { type: 'object' },
    mcpError: str, journalError: str, defaultModel: str, defaultReasoningEffort: str, defaultMode: str,
    recentRuns: array(object({ ts: str, jobId: str, operationId: str, status: str })),
    recentJobs: array(object({ jobId: str, status: str })), warning: str,
  }, ['version', 'mcpConfigured', 'mcpTokenConfigured', 'mcpQueue']),
  render(_args, value) { return [{ type: 'text', text: JSON.stringify(value, null, 2) }]; },
};

export function healthSummary(status, queue, clean) {
  const subscriptions = Array.isArray(status.subscriptions) ? status.subscriptions : [];
  const matching = subscriptions.filter(s => s?.arguments?.queue === queue).length;
  const outbox = Object.entries(status.outbox || {}).filter(([key, n]) =>
    /^[a-z][a-z_]{0,31}$/i.test(key) && clean(key) === key && Number.isSafeInteger(n) && n >= 0);
  const recentJobs = Array.isArray(status.recentJobs) ? status.recentJobs : [];
  const ok = status.ok === true;
  const supported = ok && compatible(status.version);
  const warning = !supported ? 'Writes blocked: need a healthy relay >= 0.2.0.'
    : !matching ? 'No matching queue subscription. Check job.created in Dot MCP Server.' : '';
  return {
    mcpReachable: ok, mcpCompatible: supported, mcpService: clean(status.service).slice(0, 100),
    mcpVersion: clean(status.version).slice(0, 32),
    mcpSubscriptionCount: Number.isSafeInteger(status.subscriptionCount) ? status.subscriptionCount : subscriptions.length,
    mcpQueueSubscriptionCount: matching, mcpOutbox: Object.fromEntries(outbox.slice(0, 20)),
    recentJobs: recentJobs.filter(j => validJobId(j?.id) && jobStates.includes(j.status))
      .slice(0, 10).map(j => ({ jobId: clean(j.id), status: j.status })),
    ...(warning && { warning }),
  };
}
