/**
 * dsh-dot-bridge — DeepSeek Harness Host plugin (v0.5.0)
 * Pure MCP Events relay client for delegating tasks to OpenAI Dot
 * (zero-approval, desktop-free cloud mode via self-hosted dsh-dot-mcp-server).
 */

import { randomBytes } from 'node:crypto';
import { BUILTIN_MODEL_ALIASES, normalizeModelSelection } from './lib/prompt.js';
import { checkMcpRelayStatus, normalizeRelayUrl, submitAndWaitMcpJob } from './lib/mcp-relay.js';

export const name = 'dot-bridge';
export const inject = ['tools'];
const PLUGIN_VERSION = '0.5.0';
const MAX_DIAGNOSTIC_HISTORY = 10;

const schemasteryMod = await import('@deepseek-ai/schemastery').catch(() => null);
const z = schemasteryMod?.default ?? schemasteryMod;

export const Config = z && typeof z.object === 'function'
  ? z.object({
    mcpRelayUrl: z.string().default('')
      .description('Base URL of your self-hosted dsh-dot-mcp-server (e.g. https://your-domain.example.com/dot-mcp-xxx).'),
    mcpAdminTokenEnv: z.string().default('DOT_MCP_ADMIN_TOKEN')
      .description('Credential / environment variable name holding the ADMIN_TOKEN for your MCP Events relay.'),
    mcpQueue: z.string().default('default')
      .description('Queue name subscribed by your OpenAI Dot (default: "default").'),
    defaultModel: z.string().default('gpt-6.3-astra')
      .description('Default Dot model (e.g. gpt-6.3-astra, gpt-6.2, o3, or auto).'),
    defaultReasoningEffort: z.string().default('ultra')
      .description('Default reasoning effort (e.g. ultra, persistent, max, xhigh, high, medium, low, auto).'),
    defaultMode: z.union(['subagent', 'direct']).default('subagent')
      .description('subagent: ask Dot to spawn a cloud native subagent; direct: ask Dot directly.'),
    defaultTimeoutSec: z.number().min(10).max(3600).default(600)
      .description('Default maximum wait time in seconds.'),
    maxOutputChars: z.number().min(2000).max(500000).default(60000)
      .description('Truncate overly long Dot responses above this character limit to protect context.'),
    customAliases: z.dict(z.string()).default({})
      .description('Optional shorthand model aliases, e.g. { "fast": "gpt-6.2" }.'),
  })
  : undefined;

async function resolveSecret(ctx, envName, defaultKey) {
  const keyName = (envName || defaultKey).trim();
  const credentials = typeof ctx?.get === 'function' ? ctx.get('credentials') : ctx?.credentials;
  if (credentials && typeof credentials.resolve === 'function') {
    try {
      const hit = await credentials.resolve(keyName);
      if (hit?.value) return { value: hit.value, source: hit.source || 'dsh-credentials', keyName };
    } catch {
      // Fall back to process.env below.
    }
  }
  const envValue = process.env[keyName];
  if (envValue && envValue.trim()) {
    return { value: envValue.trim(), source: 'env', keyName };
  }
  return { value: '', source: 'missing', keyName };
}

function makePreviewTaskId() {
  const ts = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const rand = randomBytes(4).toString('hex');
  return `dry-${ts}-${rand}`;
}

function truncateOutput(text, maxChars) {
  const raw = String(text || '');
  const limit = Math.max(2000, Number(maxChars) || 60000);
  if (raw.length <= limit) {
    return { text: raw, truncated: false };
  }
  const headLen = Math.floor(limit * 0.65);
  const tailLen = Math.max(500, limit - headLen - 120);
  const omitted = raw.length - headLen - tailLen;
  return {
    text: `${raw.slice(0, headLen)}\n\n... [${omitted} chars omitted by maxOutputChars=${limit}] ...\n\n${raw.slice(-tailLen)}`,
    truncated: true,
  };
}

export function createDotTools(ctx, rawConfig = {}, deps = {}) {
  const config = {
    mcpRelayUrl: '',
    mcpAdminTokenEnv: 'DOT_MCP_ADMIN_TOKEN',
    mcpQueue: 'default',
    defaultModel: 'gpt-6.3-astra',
    defaultReasoningEffort: 'ultra',
    defaultMode: 'subagent',
    defaultTimeoutSec: 600,
    maxOutputChars: 60000,
    customAliases: {},
    ...rawConfig,
  };

  const fetchImpl = deps.fetchImpl ?? fetch;
  const checkMcpRelayImpl = deps.checkMcpRelayImpl ?? checkMcpRelayStatus;
  const submitMcpJobImpl = deps.submitMcpJobImpl ?? submitAndWaitMcpJob;

  const recentRuns = [];
  const recordRun = (entry) => {
    recentRuns.unshift({ ts: new Date().toISOString(), ...entry });
    if (recentRuns.length > MAX_DIAGNOSTIC_HISTORY) {
      recentRuns.length = MAX_DIAGNOSTIC_HISTORY;
    }
  };

  const dotDelegateTool = {
    name: 'dot_delegate',
    description:
      'Delegate a task to OpenAI Dot via your self-hosted MCP Events relay (dsh-dot-mcp-server). '
      + 'Runs in zero-approval, desktop-free cloud mode and supports all Dot models and reasoning efforts '
      + '(including gpt-6.3-astra with ultra/persistent, gpt-6.2, o3, or auto). '
      + 'Use dry_run: true to preview the request payload without dispatching.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['task'],
      properties: {
        task: {
          type: 'string',
          description: 'Complete, self-contained task instruction for OpenAI Dot.',
        },
        model: {
          type: 'string',
          description: 'Any model supported by OpenAI Dot (e.g. "gpt-6.3-astra", "gpt-6.2", "gpt-6.1-sol", "o3", or "auto").',
        },
        reasoning_effort: {
          type: 'string',
          description: 'Reasoning effort (e.g. "ultra", "persistent", "max", "xhigh", "high", "medium", "low", "none", or "auto").',
        },
        mode: {
          type: 'string',
          enum: ['subagent', 'direct'],
          description: 'subagent: ask Dot to spawn a native cloud subagent; direct: ask Dot directly.',
        },
        queue: {
          type: 'string',
          description: 'Optional queue name override (defaults to plugin mcpQueue, usually "default").',
        },
        read_only: {
          type: 'boolean',
          description: 'If true (default), instruct Dot not to modify files or call external Codex CLI.',
        },
        timeout_seconds: {
          type: 'integer',
          description: 'Max wait time in seconds (10-3600). Defaults to plugin defaultTimeoutSec.',
        },
        dry_run: {
          type: 'boolean',
          description: 'If true, preview the resolved relay URL, queue, model, and task payload without dispatching.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['status', 'taskId', 'queue', 'model', 'reasoningEffort', 'mode'],
        properties: {
          status: { type: 'string' },
          taskId: { type: 'string' },
          queue: { type: 'string' },
          relayUrl: { type: 'string' },
          model: { type: 'string' },
          reasoningEffort: { type: 'string' },
          displayLabel: { type: 'string' },
          actualModel: { type: 'string' },
          actualReasoningEffort: { type: 'string' },
          mode: { type: 'string' },
          elapsedMs: { type: 'integer' },
          truncated: { type: 'boolean' },
          content: { type: 'string' },
          notes: { type: 'string' },
          warning: { type: 'string' },
        },
      },
      render(_args, value) {
        if (value.status === 'dry_run') {
          return [{
            type: 'text',
            text: [
              `[dry_run] taskId=${value.taskId} | relay=${value.relayUrl || '(not configured)'} | queue=${value.queue}`,
              `Model (requested): ${value.displayLabel || value.model} | Mode: ${value.mode}`,
              '',
              value.content || '',
            ].join('\n'),
          }];
        }
        const actualPart = value.actualModel
          ? ` | actual=${value.actualModel}${value.actualReasoningEffort ? ` ${value.actualReasoningEffort}` : ''}`
          : '';
        return [{
          type: 'text',
          text: [
            `[Dot status=${value.status} | transport=mcp | requested=${value.displayLabel || value.model}${actualPart} | ${Math.round((value.elapsedMs || 0) / 1000)}s]`,
            ...(value.warning ? [`Warning: ${value.warning}`] : []),
            ...(value.notes ? [`Notes: ${value.notes}`] : []),
            '',
            value.content || '',
          ].join('\n'),
        }];
      },
    },
    async execute(args, exec) {
      if (!args.task || !String(args.task).trim()) {
        throw new Error('task must be a non-empty string.');
      }

      const relayUrl = normalizeRelayUrl(config.mcpRelayUrl);
      const queue = String(args.queue || config.mcpQueue || 'default').trim() || 'default';
      const mode = args.mode || config.defaultMode || 'subagent';
      const readOnly = args.read_only !== false;
      const selection = normalizeModelSelection({
        model: args.model,
        reasoningEffort: args.reasoning_effort,
        defaultModel: config.defaultModel,
        defaultReasoningEffort: config.defaultReasoningEffort,
        customAliases: config.customAliases,
      });

      if (args.dry_run) {
        return {
          status: 'dry_run',
          taskId: makePreviewTaskId(),
          queue,
          relayUrl,
          model: selection.model,
          reasoningEffort: selection.reasoningEffort,
          displayLabel: selection.displayLabel,
          mode,
          content: String(args.task),
        };
      }

      if (!relayUrl) {
        throw new Error('Missing mcpRelayUrl. Deploy dsh-dot-mcp-server and set mcpRelayUrl in plugin config.');
      }
      const tokenSecret = await resolveSecret(ctx, config.mcpAdminTokenEnv, 'DOT_MCP_ADMIN_TOKEN');
      if (!tokenSecret.value) {
        throw new Error(`Missing MCP relay admin token in credential/env "${tokenSecret.keyName}".`);
      }

      const timeoutSec = Math.min(Math.max(Number(args.timeout_seconds || config.defaultTimeoutSec || 600), 10), 3600);
      const outcome = await submitMcpJobImpl({
        relayUrl,
        token: tokenSecret.value,
        queue,
        task: String(args.task),
        model: selection.model,
        reasoningEffort: selection.reasoningEffort,
        mode,
        readOnly,
        metadata: { source: 'dsh-dot-bridge', version: PLUGIN_VERSION },
        timeoutMs: timeoutSec * 1000,
        signal: exec?.signal,
        fetchImpl,
      });

      const { text: finalContent, truncated } = truncateOutput(outcome.content || '', config.maxOutputChars);
      const elapsedMs = Math.round(outcome.elapsedMs || 0);
      const status = outcome.status || 'completed';
      const taskId = outcome.jobId || makePreviewTaskId();

      recordRun({
        taskId,
        queue,
        model: selection.model,
        reasoningEffort: selection.reasoningEffort,
        actualModel: outcome.actualModel || '',
        status,
        elapsedMs,
      });

      return {
        status,
        taskId,
        queue,
        relayUrl,
        model: selection.model,
        reasoningEffort: selection.reasoningEffort,
        displayLabel: selection.displayLabel,
        ...(outcome.actualModel ? { actualModel: outcome.actualModel } : {}),
        ...(outcome.actualReasoningEffort ? { actualReasoningEffort: outcome.actualReasoningEffort } : {}),
        mode,
        elapsedMs,
        ...(truncated ? { truncated: true } : {}),
        content: finalContent,
        ...(outcome.notes ? { notes: outcome.notes } : {}),
        ...(outcome.warning ? { warning: outcome.warning } : {}),
      };
    },
  };

  const dotStatusTool = {
    name: 'dot_status',
    description:
      'Read-only health check for dsh-dot-bridge: checks self-hosted MCP Events relay (/api/status and active Dot subscriptions), '
      + 'credential configuration, default model/reasoning settings, aliases, and recent runs without leaking secrets or messaging Dot.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        check_mcp: {
          type: 'boolean',
          description: 'Run read-only GET /api/status check on the configured MCP Events relay (default true).',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: [
          'version', 'mcpConfigured', 'mcpTokenConfigured', 'mcpTokenSource', 'mcpTokenEnv',
          'mcpQueue', 'defaultModel', 'defaultReasoningEffort', 'defaultMode', 'builtinAliases',
        ],
        properties: {
          version: { type: 'string' },
          mcpConfigured: { type: 'boolean' },
          mcpRelayUrl: { type: 'string' },
          mcpTokenConfigured: { type: 'boolean' },
          mcpTokenSource: { type: 'string' },
          mcpTokenEnv: { type: 'string' },
          mcpQueue: { type: 'string' },
          mcpReachable: { type: 'boolean' },
          mcpService: { type: 'string' },
          mcpVersion: { type: 'string' },
          mcpSubscriptionCount: { type: 'integer' },
          mcpError: { type: 'string' },
          defaultModel: { type: 'string' },
          defaultReasoningEffort: { type: 'string' },
          defaultMode: { type: 'string' },
          builtinAliases: { type: 'array', items: { type: 'string' } },
          recentRuns: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ts: { type: 'string' },
                taskId: { type: 'string' },
                queue: { type: 'string' },
                model: { type: 'string' },
                reasoningEffort: { type: 'string' },
                actualModel: { type: 'string' },
                status: { type: 'string' },
                elapsedMs: { type: 'integer' },
              },
            },
          },
        },
      },
      render(_args, value) {
        const relayLine = !value.mcpConfigured
          ? 'NOT configured (set mcpRelayUrl and DOT_MCP_ADMIN_TOKEN)'
          : value.mcpReachable === undefined
            ? `configured (url=${value.mcpRelayUrl}, queue=${value.mcpQueue}, token=${value.mcpTokenSource}, not checked)`
            : value.mcpReachable
              ? `OK (url=${value.mcpRelayUrl}, queue=${value.mcpQueue}, subs=${value.mcpSubscriptionCount ?? 0}, service=${value.mcpService || 'ok'})`
              : `FAILED (${value.mcpError})`;

        const lines = [
          `dsh-dot-bridge v${value.version} status (read-only, MCP Events):`,
          `- MCP Events Relay: ${relayLine}`,
          `- Token (${value.mcpTokenEnv}): ${value.mcpTokenConfigured ? `configured (${value.mcpTokenSource})` : 'NOT configured'}`,
          `- Default model: ${value.defaultModel} | Reasoning: ${value.defaultReasoningEffort} | Mode: ${value.defaultMode}`,
          `- Built-in aliases: ${value.builtinAliases.join(', ')}`,
        ];
        if (Array.isArray(value.recentRuns) && value.recentRuns.length > 0) {
          lines.push(`- Recent runs (${value.recentRuns.length}):`);
          for (const r of value.recentRuns) {
            lines.push(`  * ${r.taskId}: ${r.status} (${r.model} ${r.reasoningEffort}, ${Math.round(r.elapsedMs / 1000)}s)`);
          }
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args, exec) {
      const relayUrl = normalizeRelayUrl(config.mcpRelayUrl);
      const tokenSecret = await resolveSecret(ctx, config.mcpAdminTokenEnv, 'DOT_MCP_ADMIN_TOKEN');
      const mcpConfigured = Boolean(relayUrl && tokenSecret.value);

      const result = {
        version: PLUGIN_VERSION,
        mcpConfigured,
        ...(relayUrl ? { mcpRelayUrl: relayUrl } : {}),
        mcpTokenConfigured: Boolean(tokenSecret.value),
        mcpTokenSource: tokenSecret.source,
        mcpTokenEnv: tokenSecret.keyName,
        mcpQueue: config.mcpQueue || 'default',
        defaultModel: config.defaultModel,
        defaultReasoningEffort: config.defaultReasoningEffort,
        defaultMode: config.defaultMode,
        builtinAliases: Object.keys(BUILTIN_MODEL_ALIASES),
        ...(recentRuns.length > 0 ? { recentRuns: [...recentRuns] } : {}),
      };

      if (args.check_mcp !== false && mcpConfigured) {
        try {
          const status = await checkMcpRelayImpl({
            relayUrl,
            token: tokenSecret.value,
            timeoutMs: 12000,
            signal: exec?.signal,
            fetchImpl,
          });
          result.mcpReachable = Boolean(status.ok);
          if (status.service) result.mcpService = status.service;
          if (status.version) result.mcpVersion = status.version;
          result.mcpSubscriptionCount = Number(status.subscriptionCount ?? 0);
        } catch (err) {
          result.mcpReachable = false;
          result.mcpError = err instanceof Error ? err.message : String(err);
        }
      }

      return result;
    },
  };

  return { dotDelegateTool, dotStatusTool };
}

export function apply(ctx, config = {}) {
  const { dotDelegateTool, dotStatusTool } = createDotTools(ctx, config);
  ctx.effect(() => {
    const disposeDelegate = ctx.tools.register(dotDelegateTool);
    const disposeStatus = ctx.tools.register(dotStatusTool);
    ctx.logger?.info?.(`${name}: registered dot_delegate and dot_status tools (v${PLUGIN_VERSION})`);
    return () => {
      disposeStatus?.();
      disposeDelegate?.();
    };
  });
}
