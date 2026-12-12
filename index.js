/**
 * dsh-dot-bridge — DeepSeek Harness Host plugin
 * Delegates tasks to OpenAI Dot over Slack and collects results via low-latency
 * local file handoff (or Slack thread reply), supporting all models in Dot.
 */

import { randomBytes } from 'node:crypto';
import { mkdir, access, constants as fsConstants } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { BUILTIN_MODEL_ALIASES, buildDotPrompt, normalizeModelSelection } from './lib/prompt.js';
import { authTest, postMessage } from './lib/slack.js';
import { waitForDotResult } from './lib/watcher.js';

export const name = 'dot-bridge';
export const inject = ['tools'];

// Optional Schemastery config schema (provided by the DSH host at runtime).
const schemasteryMod = await import('@deepseek-ai/schemastery').catch(() => null);
const z = schemasteryMod?.default ?? schemasteryMod;

export const Config = z && typeof z.object === 'function'
  ? z.object({
    tokenEnv: z.string().default('SLACK_USER_TOKEN')
      .description('Credential / environment variable name holding the Slack User Token (xoxp-...).'),
    channelId: z.string().default('')
      .description('Default Slack channel or DM ID where OpenAI Dot is present (e.g. C0123456789 or D0123456789).'),
    dotMention: z.string().default('')
      .description('Optional Slack mention prefix for Dot, e.g. <@U0123456789>. Leave empty in a 1:1 DM with Dot.'),
    defaultModel: z.string().default('gpt-6.3-astra')
      .description('Default Dot model (any model name Dot supports, or "auto" to let Dot decide).'),
    defaultReasoningEffort: z.string().default('ultra')
      .description('Default reasoning effort (e.g. ultra, max, xhigh, high, medium, low, auto).'),
    defaultMode: z.union(['subagent', 'direct']).default('subagent')
      .description('subagent: ask Dot to connect to this PC and spawn a subagent; direct: ask Dot directly.'),
    defaultDelivery: z.union(['auto', 'file', 'slack']).default('auto')
      .description('auto: file handoff for subagent mode (with Slack timeout fallback), Slack reply for direct mode.'),
    defaultTimeoutSec: z.number().min(10).max(3600).default(600)
      .description('Default maximum wait time in seconds.'),
    defaultWorkdir: z.string().default('')
      .description('Optional default working directory. Empty uses the current session working directory.'),
    handoffSubdir: z.string().default('.dsh-dot-bridge')
      .description('Subdirectory under workdir used to store task result and completion marker files.'),
    cleanupHandoff: z.boolean().default(false)
      .description('Delete temporary handoff .md/.done files automatically after reading the result.'),
    customAliases: z.dict(z.string()).default({})
      .description('Optional shorthand model aliases, e.g. { "fast": "GPT-6.2" }.'),
  })
  : undefined;

async function resolveSlackToken(ctx, tokenEnv) {
  const keyName = (tokenEnv || 'SLACK_USER_TOKEN').trim();
  const credentials = typeof ctx.get === 'function' ? ctx.get('credentials') : ctx.credentials;
  if (credentials && typeof credentials.resolve === 'function') {
    try {
      const hit = await credentials.resolve(keyName);
      if (hit?.value) return { token: hit.value, source: hit.source || 'dsh-credentials', keyName };
    } catch {
      // Fall back to process.env below.
    }
  }
  const envValue = process.env[keyName];
  if (envValue && envValue.trim()) {
    return { token: envValue.trim(), source: 'env', keyName };
  }
  return { token: '', source: 'missing', keyName };
}

function makeTaskId() {
  const ts = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const rand = randomBytes(3).toString('hex');
  return `dot-${ts}-${rand}`;
}

export function createDotTools(ctx, rawConfig = {}, deps = {}) {
  const config = {
    tokenEnv: 'SLACK_USER_TOKEN',
    channelId: '',
    dotMention: '',
    defaultModel: 'gpt-6.3-astra',
    defaultReasoningEffort: 'ultra',
    defaultMode: 'subagent',
    defaultDelivery: 'auto',
    defaultTimeoutSec: 600,
    defaultWorkdir: '',
    handoffSubdir: '.dsh-dot-bridge',
    cleanupHandoff: false,
    customAliases: {},
    ...rawConfig,
  };

  const fetchImpl = deps.fetchImpl ?? fetch;
  let cachedSenderUserId = '';

  const dotDelegateTool = {
    name: 'dot_delegate',
    description:
      'Delegate a task to OpenAI Dot via Slack and collect its result via low-latency local file handoff or Slack thread reply. '
      + 'Supports every model and reasoning effort available in Dot (pass any model name or "auto"). '
      + 'Consumes OpenAI Dot quota (not Codex 5h quota or OpenAI API billing). Use dry_run: true to preview the prompt without sending.',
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
          description:
            'Any model supported by OpenAI Dot (e.g. "gpt-6.3-astra", "gpt-6.2", "gpt-6.1-sol", "gpt-5.4", "o3", "o4-mini", '
            + 'any future Dot model name, or "auto" to let Dot pick). Omit to use plugin defaultModel.',
        },
        reasoning_effort: {
          type: 'string',
          description:
            'Reasoning effort for the selected model (e.g. "ultra", "max", "xhigh", "high", "medium", "low", "none", or "auto"). '
            + 'Omit to use plugin defaultReasoningEffort.',
        },
        mode: {
          type: 'string',
          enum: ['subagent', 'direct'],
          description:
            'subagent: ask Dot to connect to this local PC and spawn a subagent (recommended for repo/code tasks); '
            + 'direct: ask Dot directly without a local subagent.',
        },
        workdir: {
          type: 'string',
          description: 'Local working directory for Dot subagent and handoff files. Defaults to current workspace.',
        },
        read_only: {
          type: 'boolean',
          description: 'If true, instruct Dot not to modify project files or run destructive commands.',
        },
        delivery: {
          type: 'string',
          enum: ['auto', 'file', 'slack'],
          description:
            'How to receive the result. file: watch local handoff file (fastest, no length limit); '
            + 'slack: poll Slack thread reply; auto: file for subagent mode (Slack timeout fallback), slack for direct mode.',
        },
        channel_id: {
          type: 'string',
          description: 'Optional Slack channel/DM ID override for this call.',
        },
        thread_ts: {
          type: 'string',
          description: 'Optional Slack thread_ts returned by a previous dot_delegate call to continue the same Dot thread.',
        },
        timeout_seconds: {
          type: 'integer',
          description: 'Max wait time in seconds (10-3600). Defaults to plugin defaultTimeoutSec.',
        },
        dry_run: {
          type: 'boolean',
          description: 'If true, build and return the exact prompt and handoff paths without calling Slack or spending Dot quota.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['status', 'taskId', 'model', 'reasoningEffort', 'mode', 'delivery'],
        properties: {
          status: { type: 'string' },
          taskId: { type: 'string' },
          model: { type: 'string' },
          reasoningEffort: { type: 'string' },
          mode: { type: 'string' },
          delivery: { type: 'string' },
          source: { type: 'string' },
          channelId: { type: 'string' },
          threadTs: { type: 'string' },
          messageTs: { type: 'string' },
          resultPath: { type: 'string' },
          donePath: { type: 'string' },
          elapsedMs: { type: 'integer' },
          prompt: { type: 'string' },
          content: { type: 'string' },
          warning: { type: 'string' },
        },
      },
      render(_args, value) {
        if (value.status === 'dry_run') {
          const summary = [
            `[dry_run] taskId=${value.taskId}`,
            `Model: ${value.model} | Reasoning: ${value.reasoningEffort} | Mode: ${value.mode} | Delivery: ${value.delivery}`,
            `Channel: ${value.channelId || '(not configured)'}`,
            ...(value.resultPath ? [`Handoff file: ${value.resultPath}`] : []),
            '',
            'Prompt that would be sent to Dot:',
            value.prompt || '',
          ].join('\n');
          return [{ type: 'text', text: summary }];
        }
        const header = [
          `[Dot ${value.model}${value.reasoningEffort !== 'auto' ? ` ${value.reasoningEffort}` : ''} | source=${value.source || value.delivery} | ${Math.round((value.elapsedMs || 0) / 1000)}s | thread_ts=${value.threadTs || 'n/a'}]`,
          ...(value.warning ? [`Warning: ${value.warning}`] : []),
          '',
          value.content || '',
        ].join('\n');
        return [{ type: 'text', text: header }];
      },
    },
    async execute(args, exec) {
      const taskId = makeTaskId();
      const mode = args.mode || config.defaultMode || 'subagent';
      const delivery = args.delivery || config.defaultDelivery || 'auto';
      const channelId = (args.channel_id || config.channelId || '').trim();
      const workdir = resolve(args.workdir || config.defaultWorkdir || process.cwd());
      const handoffDir = join(workdir, config.handoffSubdir || '.dsh-dot-bridge');
      const usesFile = delivery === 'file' || (delivery === 'auto' && mode !== 'direct');
      const resultPath = usesFile ? join(handoffDir, `${taskId}.md`) : undefined;
      const donePath = usesFile ? join(handoffDir, `${taskId}.done`) : undefined;

      const selection = normalizeModelSelection({
        model: args.model,
        reasoningEffort: args.reasoning_effort,
        defaultModel: config.defaultModel,
        defaultReasoningEffort: config.defaultReasoningEffort,
        customAliases: config.customAliases,
      });

      const prompt = buildDotPrompt({
        task: args.task,
        model: selection.model,
        reasoningEffort: selection.reasoningEffort,
        displayLabel: selection.displayLabel,
        mode,
        workdir,
        resultPath,
        donePath,
        readOnly: Boolean(args.read_only),
        delivery: usesFile ? 'file' : 'slack',
        dotMention: config.dotMention,
        taskId,
      });

      if (args.dry_run) {
        return {
          status: 'dry_run',
          taskId,
          model: selection.model,
          reasoningEffort: selection.reasoningEffort,
          mode,
          delivery,
          channelId,
          ...(resultPath ? { resultPath, donePath } : {}),
          prompt,
        };
      }

      const { token } = await resolveSlackToken(ctx, config.tokenEnv);
      if (!token) {
        throw new Error(`Missing Slack token in credential/env "${config.tokenEnv}". Set it before calling dot_delegate.`);
      }
      if (!channelId) {
        throw new Error('Missing Slack channelId. Set channelId in plugin config or pass channel_id.');
      }

      if (!cachedSenderUserId) {
        try {
          const auth = await authTest({ token, signal: exec?.signal, fetchImpl });
          cachedSenderUserId = auth.userId || '';
        } catch {
          // Non-fatal: continue without sender filtering if auth.test fails.
        }
      }

      if (usesFile) {
        await mkdir(handoffDir, { recursive: true });
      }

      const sent = await postMessage({
        token,
        channel: channelId,
        text: prompt,
        threadTs: args.thread_ts,
        signal: exec?.signal,
        fetchImpl,
      });

      const timeoutSec = Math.min(Math.max(Number(args.timeout_seconds || config.defaultTimeoutSec || 600), 10), 3600);

      const outcome = await waitForDotResult({
        resultPath,
        donePath,
        delivery,
        mode,
        slack: {
          token,
          channel: sent.channel,
          threadTs: sent.threadTs,
          afterTs: sent.ts,
          senderUserId: cachedSenderUserId,
          fetchImpl,
        },
        timeoutMs: timeoutSec * 1000,
        cleanup: Boolean(config.cleanupHandoff),
        signal: exec?.signal,
      });

      return {
        status: 'completed',
        taskId,
        model: selection.model,
        reasoningEffort: selection.reasoningEffort,
        mode,
        delivery,
        source: outcome.source,
        channelId: sent.channel,
        threadTs: sent.threadTs,
        messageTs: sent.ts,
        ...(resultPath ? { resultPath, donePath } : {}),
        elapsedMs: Math.round(outcome.elapsedMs),
        content: outcome.content,
        ...(outcome.warning ? { warning: outcome.warning } : {}),
      };
    },
  };

  const dotStatusTool = {
    name: 'dot_status',
    description:
      'Read-only health check for dsh-dot-bridge: verifies Slack token configuration (never prints secrets), '
      + 'optional Slack auth.test connectivity, channel config, handoff directory writability, and built-in model aliases. Does not message Dot or spend quota.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        check_slack: {
          type: 'boolean',
          description: 'Call Slack auth.test to verify token validity (default true).',
        },
        workdir: {
          type: 'string',
          description: 'Optional working directory to check handoff writability.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['tokenConfigured', 'tokenSource', 'tokenEnv', 'channelConfigured', 'defaultModel', 'defaultReasoningEffort', 'handoffDir', 'handoffWritable', 'builtinAliases'],
        properties: {
          tokenConfigured: { type: 'boolean' },
          tokenSource: { type: 'string' },
          tokenEnv: { type: 'string' },
          channelConfigured: { type: 'boolean' },
          channelId: { type: 'string' },
          defaultModel: { type: 'string' },
          defaultReasoningEffort: { type: 'string' },
          defaultMode: { type: 'string' },
          defaultDelivery: { type: 'string' },
          handoffDir: { type: 'string' },
          handoffWritable: { type: 'boolean' },
          slackAuthOk: { type: 'boolean' },
          slackTeam: { type: 'string' },
          slackUser: { type: 'string' },
          slackError: { type: 'string' },
          builtinAliases: { type: 'array', items: { type: 'string' } },
        },
      },
      render(_args, value) {
        const lines = [
          'dsh-dot-bridge status (read-only):',
          `- Slack token (${value.tokenEnv}): ${value.tokenConfigured ? `configured (${value.tokenSource})` : 'NOT configured'}`,
          `- Slack channelId: ${value.channelConfigured ? value.channelId : 'NOT configured'}`,
          ...(value.slackAuthOk !== undefined
            ? [`- Slack auth.test: ${value.slackAuthOk ? `OK (team=${value.slackTeam}, user=${value.slackUser})` : `FAILED (${value.slackError})`}`]
            : []),
          `- Default model: ${value.defaultModel} | Reasoning: ${value.defaultReasoningEffort} | Mode: ${value.defaultMode} | Delivery: ${value.defaultDelivery}`,
          `- Handoff dir: ${value.handoffDir} (${value.handoffWritable ? 'writable' : 'not writable'})`,
          `- Model selection: open pass-through (any Dot model string or "auto"); built-in aliases: ${value.builtinAliases.join(', ')}`,
        ];
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args, exec) {
      const { token, source, keyName } = await resolveSlackToken(ctx, config.tokenEnv);
      const workdir = resolve(args.workdir || config.defaultWorkdir || process.cwd());
      const handoffDir = join(workdir, config.handoffSubdir || '.dsh-dot-bridge');

      let handoffWritable = false;
      try {
        await access(workdir, fsConstants.W_OK);
        handoffWritable = true;
      } catch {
        handoffWritable = false;
      }

      const result = {
        tokenConfigured: Boolean(token),
        tokenSource: source,
        tokenEnv: keyName,
        channelConfigured: Boolean(config.channelId && config.channelId.trim()),
        ...(config.channelId ? { channelId: config.channelId.trim() } : {}),
        defaultModel: config.defaultModel,
        defaultReasoningEffort: config.defaultReasoningEffort,
        defaultMode: config.defaultMode,
        defaultDelivery: config.defaultDelivery,
        handoffDir,
        handoffWritable,
        builtinAliases: Object.keys(BUILTIN_MODEL_ALIASES),
      };

      if (args.check_slack !== false && token) {
        try {
          const auth = await authTest({ token, signal: exec?.signal, fetchImpl });
          result.slackAuthOk = true;
          result.slackTeam = auth.team;
          result.slackUser = auth.user;
        } catch (err) {
          result.slackAuthOk = false;
          result.slackError = err instanceof Error ? err.message : String(err);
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
    ctx.logger?.info?.(`${name}: registered dot_delegate and dot_status tools`);
    return () => {
      disposeStatus?.();
      disposeDelegate?.();
    };
  });
}
