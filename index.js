/**
 * dsh-dot-bridge — DeepSeek Harness Host plugin (v0.4.0)
 * Delegates tasks to OpenAI Dot via self-hosted MCP Events relay (preferred, desktop-free),
 * Dot Email (SMTP + read-only IMAP), or Slack Background Browser (CDP) / Slack API.
 */

import { randomBytes } from 'node:crypto';
import { mkdir, access, writeFile, constants as fsConstants } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { checkMcpRelayStatus, normalizeRelayUrl, submitAndWaitMcpJob } from './lib/mcp-relay.js';
import { BUILTIN_MODEL_ALIASES, buildDotPrompt, normalizeModelSelection } from './lib/prompt.js';
import { authTest, postMessage } from './lib/slack.js';
import { sendDotEmail } from './lib/email.js';
import { checkImapMailbox, deriveImapHost, fetchMatchingDotReply } from './lib/imap.js';
import { findThreadEntry, saveThreadEntry, truncateHeadTail } from './lib/store.js';
import { findSlackCdpTarget, sendSlackMessageViaCdp } from './lib/slack-cdp.js';
import { waitForDotResult } from './lib/watcher.js';

export const name = 'dot-bridge';
export const inject = ['tools'];
const PLUGIN_VERSION = '0.4.0';
const MAX_DIAGNOSTIC_HISTORY = 10;

const schemasteryMod = await import('@deepseek-ai/schemastery').catch(() => null);
const z = schemasteryMod?.default ?? schemasteryMod;

export const Config = z && typeof z.object === 'function'
  ? z.object({
    transport: z.union(['auto', 'mcp', 'email', 'slack-cdp', 'slack-api']).default('auto')
      .description('Wake-up transport: auto (prefers mcp, then email, then slack-cdp, then slack-api), mcp (self-hosted MCP Events relay), email (SMTP/IMAP), slack-cdp, or slack-api.'),
    mcpRelayUrl: z.string().default('')
      .description('Base URL of your self-hosted dsh-dot-mcp-server relay (e.g. https://host/dot-mcp-...). Preferred when configured.'),
    mcpAdminTokenEnv: z.string().default('DOT_MCP_ADMIN_TOKEN')
      .description('Credential / environment variable name holding the Bearer ADMIN_TOKEN for your MCP relay /api/* endpoints.'),
    mcpQueue: z.string().default('default')
      .description('Queue name for MCP Events job.created subscriptions (default: "default").'),
    dotEmail: z.string().default('')
      .description('Your OpenAI Dot email address (e.g. yourdot@dotmail.com). Must be emailed from your ChatGPT account address.'),
    smtpHost: z.string().default('')
      .description('SMTP server host for sending to Dot Email (e.g. smtp.gmail.com, smtp.qq.com, smtp.office365.com).'),
    smtpPort: z.number().min(1).max(65535).default(465)
      .description('SMTP port (465 for implicit TLS, 587 for STARTTLS).'),
    smtpSecure: z.boolean().default(true)
      .description('Use implicit TLS (true for port 465, false for STARTTLS on port 587).'),
    smtpProxy: z.string().default('')
      .description('Optional HTTP CONNECT proxy for SMTP & IMAP (e.g. http://127.0.0.1:7890). Falls back to HTTPS_PROXY/HTTP_PROXY env.'),
    smtpUser: z.string().default('')
      .description('SMTP/IMAP login username (must match your ChatGPT account email address).'),
    smtpPassEnv: z.string().default('DOT_SMTP_PASS')
      .description('Credential / environment variable name holding the SMTP/IMAP app password or auth code.'),
    emailFrom: z.string().default('')
      .description('Optional From address override; defaults to smtpUser.'),
    imapHost: z.string().default('')
      .description('Optional IMAP server host for reading Dot email replies (auto-derived from smtpHost if empty, e.g. imap.gmail.com).'),
    imapPort: z.number().min(1).max(65535).default(993)
      .description('IMAP port (default 993 for implicit TLS).'),
    imapSecure: z.boolean().default(true)
      .description('Use implicit TLS for IMAP (default true).'),
    imapMailbox: z.string().default('INBOX')
      .description('IMAP mailbox to inspect read-only for Dot replies (default INBOX).'),
    imapPollIntervalSec: z.number().min(2).max(120).default(8)
      .description('Seconds between read-only IMAP polls while waiting for Dot email replies.'),
    cdpUrl: z.string().default('http://127.0.0.1:9222')
      .description('Chrome DevTools Protocol endpoint for slack-cdp background sending (start Chrome with --remote-debugging-port=9222).'),
    tokenEnv: z.string().default('SLACK_USER_TOKEN')
      .description('Credential / environment variable name holding the Slack User Token (xoxp-...) for reading threads or slack-api.'),
    channelId: z.string().default('')
      .description('Bound Slack channel or DM ID where OpenAI Dot is present (e.g. D0123456789).'),
    dotUserId: z.string().default('')
      .description('Optional expected Dot Slack user ID (e.g. U0123456789) for strict reply verification.'),
    dotBotId: z.string().default('')
      .description('Optional expected Dot Slack bot ID (e.g. B0123456789) for strict reply verification.'),
    dotMention: z.string().default('')
      .description('Optional Slack mention prefix for Dot, e.g. <@U0123456789>. Leave empty in a 1:1 DM.'),
    allowChannelOverride: z.boolean().default(false)
      .description('Security guard: allow tool calls to override the configured Slack channelId. Default false.'),
    strictDoneMarker: z.boolean().default(true)
      .description('Require a verified .done marker containing the exact taskId before marking local handoff completed. Default true.'),
    defaultExecution: z.union(['auto', 'cloud', 'local']).default('auto')
      .description('Execution target: cloud (desktop-free, email reply via IMAP), local (Connected Computer + local handoff with IMAP fallback), or auto.'),
    defaultModel: z.string().default('gpt-6.3-astra')
      .description('Default Dot model (any model name Dot supports, or "auto").'),
    defaultReasoningEffort: z.string().default('ultra')
      .description('Default reasoning effort (e.g. ultra, persistent, max, xhigh, high, medium, low, auto).'),
    defaultMode: z.union(['subagent', 'direct']).default('subagent')
      .description('subagent: ask Dot to spawn a native subagent; direct: ask Dot directly.'),
    defaultDelivery: z.union(['auto', 'email', 'file', 'slack']).default('auto')
      .description('auto: email IMAP for cloud mode, file handoff (+ IMAP fallback) for local mode, Slack reply for direct Slack mode.'),
    defaultTimeoutSec: z.number().min(10).max(3600).default(600)
      .description('Default maximum wait time in seconds.'),
    defaultWorkdir: z.string().default('')
      .description('Optional default working directory. Empty uses the current session working directory.'),
    handoffSubdir: z.string().default('.dsh-dot-bridge')
      .description('Subdirectory under workdir used to store task result and completion marker files.'),
    cleanupHandoff: z.boolean().default(false)
      .description('Delete temporary handoff .md/.done files automatically ONLY after verified completion.'),
    maxOutputChars: z.number().min(0).max(500000).default(60000)
      .description('Max characters returned inline to the main model (head+tail truncation; full text saved to .dsh-dot-bridge/<taskId>.md). 0 disables truncation.'),
    customAliases: z.dict(z.string()).default({})
      .description('Optional shorthand model aliases, e.g. { "fast": "GPT-6.2" }.'),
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

function makeTaskId() {
  const ts = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const rand = randomBytes(4).toString('hex');
  return `dot-${ts}-${rand}`;
}

function makeNonce() {
  return randomBytes(4).toString('hex');
}

function makeMessageId(from) {
  const domain = (String(from || '').split('@')[1] || 'localhost').replace(/[^A-Za-z0-9.-]/g, '');
  return `<${Date.now()}.${randomBytes(6).toString('hex')}@${domain}>`;
}

function resolveEffectiveTransport(requested, config, { mcpReady, emailReady, cdpReady, slackTokenReady }) {
  if (requested && requested !== 'auto') return requested;
  if (config.transport && config.transport !== 'auto') return config.transport;
  if (mcpReady) return 'mcp';
  if (emailReady) return 'email';
  if (cdpReady) return 'slack-cdp';
  if (slackTokenReady && config.channelId) return 'slack-api';
  return 'email';
}

function resolveEffectiveProxy(config) {
  return (
    config.smtpProxy
    || process.env.HTTPS_PROXY
    || process.env.https_proxy
    || process.env.HTTP_PROXY
    || process.env.http_proxy
    || ''
  ).trim();
}

export function createDotTools(ctx, rawConfig = {}, deps = {}) {
  const config = {
    transport: 'auto',
    mcpRelayUrl: '',
    mcpAdminTokenEnv: 'DOT_MCP_ADMIN_TOKEN',
    mcpQueue: 'default',
    dotEmail: '',
    smtpHost: '',
    smtpPort: 465,
    smtpSecure: true,
    smtpProxy: '',
    smtpUser: '',
    smtpPassEnv: 'DOT_SMTP_PASS',
    emailFrom: '',
    imapHost: '',
    imapPort: 993,
    imapSecure: true,
    imapMailbox: 'INBOX',
    imapPollIntervalSec: 8,
    cdpUrl: 'http://127.0.0.1:9222',
    tokenEnv: 'SLACK_USER_TOKEN',
    channelId: '',
    dotUserId: '',
    dotBotId: '',
    dotMention: '',
    allowChannelOverride: false,
    strictDoneMarker: true,
    defaultExecution: 'auto',
    defaultModel: 'gpt-6.3-astra',
    defaultReasoningEffort: 'ultra',
    defaultMode: 'subagent',
    defaultDelivery: 'auto',
    defaultTimeoutSec: 600,
    defaultWorkdir: '',
    handoffSubdir: '.dsh-dot-bridge',
    cleanupHandoff: false,
    maxOutputChars: 60000,
    customAliases: {},
    ...rawConfig,
  };

  const fetchImpl = deps.fetchImpl ?? fetch;
  const checkMcpRelayImpl = deps.checkMcpRelayImpl ?? checkMcpRelayStatus;
  const submitMcpJobImpl = deps.submitMcpJobImpl ?? submitAndWaitMcpJob;
  const sendEmailImpl = deps.sendEmailImpl ?? sendDotEmail;
  const checkImapImpl = deps.checkImapImpl ?? checkImapMailbox;
  const fetchEmailReplyImpl = deps.fetchEmailReplyImpl ?? fetchMatchingDotReply;
  const sendSlackCdpImpl = deps.sendSlackCdpImpl ?? sendSlackMessageViaCdp;
  const findCdpTargetImpl = deps.findCdpTargetImpl ?? findSlackCdpTarget;

  let cachedSenderUserId = '';
  let cachedTokenFingerprint = '';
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
      'Delegate a task to OpenAI Dot via self-hosted MCP Events relay (preferred, zero-approval desktop-free cloud mode), Dot Email (SMTP + IMAP), or Slack Background Browser (CDP). '
      + 'Supports every model and reasoning effort available in Dot (including gpt-6.3-astra with ultra/persistent, gpt-6.2, o3, or auto). '
      + 'Use execution: "cloud" for pure cloud tasks without ChatGPT Desktop, or execution: "local" when Dot needs local workspace files. '
      + 'Use dry_run: true to preview the prompt and resolved transport without sending.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['task'],
      properties: {
        task: {
          type: 'string',
          description: 'Complete, self-contained task instruction for OpenAI Dot.',
        },
        transport: {
          type: 'string',
          enum: ['auto', 'mcp', 'email', 'slack-cdp', 'slack-api'],
          description: 'Wake-up transport override: mcp (MCP Events relay), email (SMTP/IMAP), slack-cdp (background Chrome CDP), slack-api (legacy API), or auto.',
        },
        execution: {
          type: 'string',
          enum: ['auto', 'cloud', 'local'],
          description: 'cloud: desktop-free cloud subagent/direct execution with IMAP email reply; local: connect to this PC for local file access (with IMAP fallback); auto: chooses based on delivery/mode.',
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
          description: 'subagent: ask Dot to spawn a native subagent; direct: ask Dot directly.',
        },
        workdir: {
          type: 'string',
          description: 'Local working directory for local execution and handoff files. Ignored in cloud execution mode.',
        },
        read_only: {
          type: 'boolean',
          description: 'If true, instruct Dot not to modify existing project files (prompt-level constraint).',
        },
        delivery: {
          type: 'string',
          enum: ['auto', 'mcp', 'email', 'file', 'slack'],
          description: 'How to receive the result: mcp (MCP Events relay long-poll), email (IMAP reply), file (local atomic .md/.done), slack (Slack thread), or auto.',
        },
        channel_id: {
          type: 'string',
          description: 'Optional Slack channel/DM ID override (blocked unless allowChannelOverride=true in plugin config).',
        },
        continue_task: {
          type: 'string',
          description: 'Continue a previous Dot conversation thread by passing a prior taskId or "latest". Automatically sets email In-Reply-To/References or Slack thread_ts.',
        },
        thread_ts: {
          type: 'string',
          description: 'Optional Slack thread_ts (for slack-api) or email Message-ID (for email In-Reply-To) to continue a thread.',
        },
        timeout_seconds: {
          type: 'integer',
          description: 'Max wait time in seconds (10-3600). Defaults to plugin defaultTimeoutSec.',
        },
        dry_run: {
          type: 'boolean',
          description: 'If true, build and return the exact prompt, transport, execution, and handoff paths without sending.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['status', 'taskId', 'transport', 'execution', 'model', 'reasoningEffort', 'mode', 'delivery'],
        properties: {
          status: { type: 'string' },
          taskId: { type: 'string' },
          transport: { type: 'string' },
          execution: { type: 'string' },
          model: { type: 'string' },
          reasoningEffort: { type: 'string' },
          mode: { type: 'string' },
          delivery: { type: 'string' },
          source: { type: 'string' },
          destination: { type: 'string' },
          jobId: { type: 'string' },
          actualModel: { type: 'string' },
          actualReasoningEffort: { type: 'string' },
          notes: { type: 'string' },
          channelId: { type: 'string' },
          threadTs: { type: 'string' },
          messageTs: { type: 'string' },
          messageId: { type: 'string' },
          replyMessageId: { type: 'string' },
          verifiedEnvelope: { type: 'boolean' },
          resultPath: { type: 'string' },
          donePath: { type: 'string' },
          savedPath: { type: 'string' },
          continuedFrom: { type: 'string' },
          truncated: { type: 'boolean' },
          originalChars: { type: 'integer' },
          elapsedMs: { type: 'integer' },
          prompt: { type: 'string' },
          content: { type: 'string' },
          warning: { type: 'string' },
        },
      },
      render(_args, value) {
        if (value.status === 'dry_run') {
          const summary = [
            `[dry_run] taskId=${value.taskId} | transport=${value.transport} | execution=${value.execution}`,
            `Model (requested): ${value.model} | Reasoning: ${value.reasoningEffort} | Mode: ${value.mode} | Delivery: ${value.delivery}`,
            `Destination: ${value.destination || '(not configured)'}`,
            ...(value.resultPath ? [`Handoff file: ${value.resultPath}`] : []),
            '',
            'Prompt that would be sent to Dot:',
            value.prompt || '',
          ].join('\n');
          return [{ type: 'text', text: summary }];
        }
        const envelopeTag = value.verifiedEnvelope ? ' | envelope=verified' : '';
        const header = [
          `[Dot status=${value.status} | transport=${value.transport} | execution=${value.execution} | requested=${value.model}${value.reasoningEffort !== 'auto' ? ` ${value.reasoningEffort}` : ''} | source=${value.source || value.delivery}${envelopeTag} | ${Math.round((value.elapsedMs || 0) / 1000)}s]`,
          ...(value.warning ? [`Warning: ${value.warning}`] : []),
          '',
          value.content || '',
        ].join('\n');
        return [{ type: 'text', text: header }];
      },
    },
    async execute(args, exec) {
      if (!args.task || !String(args.task).trim()) {
        throw new Error('task must be a non-empty string.');
      }

      const taskId = makeTaskId();
      const nonce = makeNonce();
      const mode = args.mode || config.defaultMode || 'subagent';
      const requestedExecution = args.execution || config.defaultExecution || 'auto';
      const requestedDelivery = args.delivery || config.defaultDelivery || 'auto';
      const workdir = resolve(args.workdir || config.defaultWorkdir || process.cwd());
      const handoffDir = join(workdir, config.handoffSubdir || '.dsh-dot-bridge');
      const threadStorePath = join(handoffDir, 'threads.json');
      const priorThread = args.continue_task
        ? await findThreadEntry(threadStorePath, args.continue_task)
        : null;
      if (args.continue_task && !priorThread) {
        throw new Error(`No saved Dot thread found for continue_task="${args.continue_task}" in ${threadStorePath}.`);
      }

      // Resolve channel with P0-3 override protection
      const configuredChannel = (config.channelId || '').trim();
      const requestedChannel = (args.channel_id || '').trim();
      if (requestedChannel && requestedChannel !== configuredChannel && !config.allowChannelOverride) {
        throw new Error('Slack channel_id override is disabled (allowChannelOverride=false). Configure channelId in plugin settings.');
      }
      const channelId = requestedChannel || configuredChannel;

      const mcpAdminSecret = await resolveSecret(ctx, config.mcpAdminTokenEnv, 'DOT_MCP_ADMIN_TOKEN');
      const smtpPassSecret = await resolveSecret(ctx, config.smtpPassEnv, 'DOT_SMTP_PASS');
      const slackTokenSecret = await resolveSecret(ctx, config.tokenEnv, 'SLACK_USER_TOKEN');

      const mcpRelayUrl = normalizeRelayUrl(config.mcpRelayUrl);
      const mcpQueue = (config.mcpQueue || 'default').trim() || 'default';
      const mcpReady = Boolean(mcpRelayUrl && mcpAdminSecret.value);
      const emailReady = Boolean(config.dotEmail && config.smtpHost && config.smtpUser && smtpPassSecret.value);
      const cdpReady = Boolean(config.cdpUrl && channelId);
      const transport = resolveEffectiveTransport(args.transport, config, {
        mcpReady,
        emailReady,
        cdpReady,
        slackTokenReady: Boolean(slackTokenSecret.value),
      });

      // Resolve execution (cloud vs local) and delivery (mcp vs email vs file vs slack)
      let execution = requestedExecution;
      if (execution === 'auto') {
        if (transport === 'mcp' || requestedDelivery === 'mcp' || requestedDelivery === 'email' || (transport === 'email' && mode === 'direct')) {
          execution = 'cloud';
        } else if (requestedDelivery === 'file') {
          execution = 'local';
        } else if (transport === 'email' && !args.workdir) {
          execution = 'local';
        } else {
          execution = 'local';
        }
      }

      let delivery = requestedDelivery;
      if (transport === 'mcp') {
        delivery = 'mcp';
      } else if (transport === 'email') {
        if (execution === 'cloud') {
          delivery = 'email';
        } else if (delivery === 'auto' || delivery === 'slack' || delivery === 'mcp') {
          delivery = 'file';
        }
      } else if (delivery === 'email' || delivery === 'mcp') {
        delivery = mode === 'direct' ? 'slack' : 'file';
      }

      const usesFile = execution === 'local' && (delivery === 'file' || (delivery === 'auto' && mode !== 'direct'));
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
        execution,
        transport,
        workdir: usesFile ? workdir : undefined,
        resultPath,
        donePath,
        readOnly: Boolean(args.read_only),
        delivery: usesFile ? 'file' : (delivery === 'email' ? 'email' : 'slack'),
        dotMention: config.dotMention,
        taskId,
        nonce,
      });

      const rawModel = (args.model || config.defaultModel || 'gpt-6.3-astra').trim();
      const rawEffort = (args.reasoning_effort || config.defaultReasoningEffort || 'ultra').trim();
      const mcpTask = transport === 'mcp'
        ? (execution === 'cloud'
          ? `[DSH Cloud Delegation | model=${rawModel} | reasoning_effort=${rawEffort} | mode=${mode} | do NOT use Codex or local computer tools]\n${args.task}`
          : args.task)
        : prompt;

      const destination = transport === 'mcp'
        ? (mcpRelayUrl ? `${mcpRelayUrl} (queue=${mcpQueue})` : '')
        : (transport === 'email' ? (config.dotEmail || '').trim() : channelId);

      if (args.dry_run) {
        return {
          status: 'dry_run',
          taskId,
          transport,
          execution,
          model: selection.model,
          reasoningEffort: selection.reasoningEffort,
          mode,
          delivery,
          destination,
          ...(channelId && transport !== 'email' && transport !== 'mcp' ? { channelId } : {}),
          ...(resultPath ? { resultPath, donePath } : {}),
          prompt: transport === 'mcp' ? mcpTask : prompt,
        };
      }

      const timeoutSec = Math.min(Math.max(Number(args.timeout_seconds || config.defaultTimeoutSec || 600), 10), 3600);

      if (transport === 'mcp') {
        if (!mcpRelayUrl) {
          throw new Error('Missing mcpRelayUrl for mcp transport. Configure mcpRelayUrl in plugin settings.');
        }
        if (!mcpAdminSecret.value) {
          throw new Error(`Missing MCP relay admin token in credential/env "${config.mcpAdminTokenEnv}".`);
        }
        const mcpOutcome = await submitMcpJobImpl({
          relayUrl: mcpRelayUrl,
          token: mcpAdminSecret.value,
          queue: mcpQueue,
          task: mcpTask,
          model: rawModel,
          reasoningEffort: rawEffort,
          mode,
          readOnly: args.read_only !== false,
          metadata: {
            taskId,
            execution,
            ...(priorThread ? { continuedFrom: priorThread.taskId } : {}),
          },
          timeoutMs: timeoutSec * 1000,
          signal: exec?.signal,
          fetchImpl,
        });

        const maxOut = Number(config.maxOutputChars ?? 60000);
        const trunc = truncateHeadTail(mcpOutcome.content || '', maxOut);
        let savedPath = '';
        let truncWarning = '';
        if (trunc.truncated) {
          savedPath = join(handoffDir, `${taskId}.md`);
          try {
            await mkdir(handoffDir, { recursive: true });
            await writeFile(savedPath, mcpOutcome.content || '', 'utf8');
          } catch {
            savedPath = '';
          }
          truncWarning = savedPath
            ? `Output truncated (${trunc.originalChars} chars -> ${trunc.text.length} chars); full text saved at ${savedPath}.`
            : `Output truncated (${trunc.originalChars} chars -> ${trunc.text.length} chars).`;
        }
        const combinedWarning = [mcpOutcome.warning, truncWarning].filter(Boolean).join(' ');
        const elapsedMs = Math.round(mcpOutcome.elapsedMs || 0);

        recordRun({
          taskId,
          transport,
          execution,
          model: selection.model,
          reasoningEffort: selection.reasoningEffort,
          status: mcpOutcome.status || 'completed',
          source: mcpOutcome.source || 'mcp-events',
          verifiedEnvelope: false,
          elapsedMs,
        });

        return {
          status: mcpOutcome.status || 'completed',
          taskId,
          transport,
          execution,
          model: selection.model,
          reasoningEffort: selection.reasoningEffort,
          mode,
          delivery,
          source: mcpOutcome.source || 'mcp-events',
          destination,
          ...(mcpOutcome.jobId ? { jobId: mcpOutcome.jobId } : {}),
          ...(mcpOutcome.actualModel ? { actualModel: mcpOutcome.actualModel } : {}),
          ...(mcpOutcome.actualReasoningEffort ? { actualReasoningEffort: mcpOutcome.actualReasoningEffort } : {}),
          ...(mcpOutcome.notes ? { notes: mcpOutcome.notes } : {}),
          ...(priorThread ? { continuedFrom: priorThread.taskId } : {}),
          ...(savedPath ? { savedPath } : {}),
          ...(trunc.truncated ? { truncated: true, originalChars: trunc.originalChars } : {}),
          elapsedMs,
          content: trunc.text,
          ...(combinedWarning ? { warning: combinedWarning } : {}),
        };
      }

      if (usesFile) {
        await mkdir(handoffDir, { recursive: true });
      }

      const effectiveProxy = resolveEffectiveProxy(config);
      const effectiveImapHost = (config.imapHost || deriveImapHost(config.smtpHost)).trim();
      let sent = { channel: channelId, ts: '', threadTs: '', messageId: '' };
      let sendWarning = '';
      let imapSinceUid = 1;

      if (transport === 'email') {
        if (!config.dotEmail || !config.smtpHost || !config.smtpUser || !smtpPassSecret.value) {
          throw new Error(`Incomplete Dot Email SMTP config. Require dotEmail, smtpHost, smtpUser, and credential/env "${config.smtpPassEnv}".`);
        }
        // Capture current IMAP UIDNEXT cursor before sending SMTP so we only scan new replies
        if (effectiveImapHost) {
          try {
            const preCheck = await checkImapImpl({
              host: effectiveImapHost,
              port: config.imapPort,
              secure: config.imapSecure,
              proxy: effectiveProxy || undefined,
              user: config.smtpUser,
              pass: smtpPassSecret.value,
              mailbox: config.imapMailbox || 'INBOX',
              timeoutMs: 12000,
              signal: exec?.signal,
            });
            if (preCheck?.uidNext && preCheck.uidNext > 1) {
              imapSinceUid = preCheck.uidNext;
            }
          } catch {
            // Non-fatal: continue with sinceUid=1
          }
        }
        const preMessageId = makeMessageId(config.emailFrom || config.smtpUser);
        const replyToId = args.thread_ts || priorThread?.replyMessageId || priorThread?.messageId || undefined;
        const refChain = [priorThread?.references, priorThread?.messageId, priorThread?.replyMessageId, args.thread_ts]
          .filter(Boolean)
          .join(' ')
          .split(/\s+/)
          .filter((v, i, arr) => v && arr.indexOf(v) === i)
          .join(' ') || undefined;
        const baseSubject = priorThread?.subject
          ? (priorThread.subject.startsWith('Re:') ? priorThread.subject : `Re: ${priorThread.subject}`)
          : `[DSH ${taskId}] ${selection.displayLabel}`;
        const subject = baseSubject.includes(taskId) ? baseSubject : `${baseSubject} [${taskId}]`;
        sent.subject = subject;
        sent.references = refChain || '';
        const mailRes = await sendEmailImpl({
          host: config.smtpHost,
          port: config.smtpPort,
          secure: config.smtpSecure,
          proxy: effectiveProxy || undefined,
          user: config.smtpUser,
          pass: smtpPassSecret.value,
          from: config.emailFrom || config.smtpUser,
          to: config.dotEmail,
          subject,
          text: prompt,
          messageId: preMessageId,
          inReplyTo: replyToId,
          references: refChain,
          signal: exec?.signal,
        });
        sent.messageId = mailRes.messageId || preMessageId;
      } else if (transport === 'slack-cdp') {
        if (!channelId) {
          throw new Error('Missing Slack channelId for slack-cdp transport. Configure channelId in plugin settings.');
        }
        const cdpRes = await sendSlackCdpImpl({
          cdpUrl: config.cdpUrl,
          channelId,
          text: prompt,
          taskId,
          token: slackTokenSecret.value || undefined,
          fetchImpl,
          signal: exec?.signal,
        });
        sent.channel = cdpRes.channel || channelId;
        sent.ts = cdpRes.ts || '';
        sent.threadTs = cdpRes.threadTs || '';
      } else {
        // Legacy slack-api transport
        const token = slackTokenSecret.value;
        if (!token) {
          throw new Error(`Missing Slack token in credential/env "${config.tokenEnv}".`);
        }
        if (!channelId) {
          throw new Error('Missing Slack channelId. Configure channelId in plugin settings.');
        }
        const fp = `${token.slice(0, 8)}:${token.length}`;
        if (cachedTokenFingerprint !== fp) {
          cachedSenderUserId = '';
          cachedTokenFingerprint = fp;
        }
        if (!cachedSenderUserId) {
          try {
            const auth = await authTest({ token, signal: exec?.signal, fetchImpl });
            cachedSenderUserId = auth.userId || '';
          } catch {
            // Non-fatal
          }
        }
        const postRes = await postMessage({
          token,
          channel: channelId,
          text: prompt,
          threadTs: args.thread_ts || priorThread?.threadTs,
          signal: exec?.signal,
          fetchImpl,
        });
        sent = { ...sent, ...postRes };
        sendWarning = 'Sent via slack-api (chat.postMessage carries bot_id and may be ignored by OpenAI Dot; prefer email or slack-cdp).';
      }

      const emailWatchConfig = (transport === 'email' && effectiveImapHost && config.smtpUser && smtpPassSecret.value)
        ? {
          host: effectiveImapHost,
          port: config.imapPort,
          secure: config.imapSecure,
          proxy: effectiveProxy || undefined,
          user: config.smtpUser,
          pass: smtpPassSecret.value,
          mailbox: config.imapMailbox || 'INBOX',
          fromEmail: config.dotEmail,
          messageId: sent.messageId,
          nonce,
          sinceUid: imapSinceUid,
          pollIntervalMs: Math.max(2, Number(config.imapPollIntervalSec) || 8) * 1000,
          fetchReplyImpl: fetchEmailReplyImpl,
        }
        : undefined;

      const outcome = await waitForDotResult({
        resultPath,
        donePath,
        taskId,
        delivery,
        mode,
        strictDoneMarker: config.strictDoneMarker !== false,
        email: emailWatchConfig,
        slack: (transport !== 'email' && slackTokenSecret.value && sent.threadTs)
          ? {
            token: slackTokenSecret.value,
            channel: sent.channel,
            threadTs: sent.threadTs,
            afterTs: sent.ts,
            senderUserId: cachedSenderUserId,
            dotUserId: (config.dotUserId || '').trim() || undefined,
            dotBotId: (config.dotBotId || '').trim() || undefined,
            fetchImpl,
          }
          : undefined,
        timeoutMs: timeoutSec * 1000,
        cleanup: Boolean(config.cleanupHandoff),
        signal: exec?.signal,
      });

      // Head+tail truncation for oversized outputs (full text preserved on disk)
      const maxOut = Number(config.maxOutputChars ?? 60000);
      const trunc = truncateHeadTail(outcome.content || '', maxOut);
      let savedPath = resultPath || '';
      let truncWarning = '';
      if (trunc.truncated) {
        if (!savedPath) {
          savedPath = join(handoffDir, `${taskId}.md`);
          try {
            await mkdir(handoffDir, { recursive: true });
            await writeFile(savedPath, outcome.content || '', 'utf8');
          } catch {
            savedPath = '';
          }
        }
        truncWarning = savedPath
          ? `Output truncated (${trunc.originalChars} chars -> ${trunc.text.length} chars); full text saved at ${savedPath}.`
          : `Output truncated (${trunc.originalChars} chars -> ${trunc.text.length} chars).`;
      }

      const combinedWarning = [sendWarning, outcome.warning, truncWarning].filter(Boolean).join(' ');
      const elapsedMs = Math.round(outcome.elapsedMs || 0);

      // Persist thread metadata for seamless continue_task follow-ups
      try {
        await saveThreadEntry(threadStorePath, {
          taskId,
          transport,
          execution,
          model: selection.model,
          reasoningEffort: selection.reasoningEffort,
          subject: sent.subject || '',
          messageId: sent.messageId || '',
          replyMessageId: outcome.replyMessageId || '',
          references: [sent.references, sent.messageId, outcome.replyMessageId].filter(Boolean).join(' '),
          threadTs: sent.threadTs || '',
          channelId: channelId || '',
          savedPath: savedPath || '',
        });
      } catch {
        // Non-fatal if workdir is read-only
      }

      recordRun({
        taskId,
        transport,
        execution,
        model: selection.model,
        reasoningEffort: selection.reasoningEffort,
        status: outcome.status || 'completed',
        source: outcome.source || delivery,
        verifiedEnvelope: Boolean(outcome.verifiedEnvelope),
        elapsedMs,
      });

      return {
        status: outcome.status || 'completed',
        taskId,
        transport,
        execution,
        model: selection.model,
        reasoningEffort: selection.reasoningEffort,
        mode,
        delivery,
        source: outcome.source,
        destination,
        ...(priorThread ? { continuedFrom: priorThread.taskId } : {}),
        ...(channelId && transport !== 'email' ? { channelId: sent.channel } : {}),
        ...(sent.threadTs ? { threadTs: sent.threadTs } : {}),
        ...(sent.ts ? { messageTs: sent.ts } : {}),
        ...(sent.messageId ? { messageId: sent.messageId } : {}),
        ...(outcome.replyMessageId ? { replyMessageId: outcome.replyMessageId } : {}),
        ...(outcome.verifiedEnvelope !== undefined ? { verifiedEnvelope: Boolean(outcome.verifiedEnvelope) } : {}),
        ...(resultPath ? { resultPath, donePath } : {}),
        ...(savedPath ? { savedPath } : {}),
        ...(trunc.truncated ? { truncated: true, originalChars: trunc.originalChars } : {}),
        elapsedMs,
        content: trunc.text,
        ...(combinedWarning ? { warning: combinedWarning } : {}),
      };
    },
  };

  const dotStatusTool = {
    name: 'dot_status',
    description:
      'Read-only health check for dsh-dot-bridge: checks self-hosted MCP Events relay (/api/status and active Dot subscriptions), '
      + 'Dot Email (SMTP + IMAP), Slack CDP/API, handoff directory writability, model aliases, and recent runs without leaking secrets or messaging Dot.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        check_mcp: {
          type: 'boolean',
          description: 'Run read-only GET /api/status check on the configured MCP Events relay (default true when configured).',
        },
        check_imap: {
          type: 'boolean',
          description: 'Run read-only IMAP EXAMINE check on owner mailbox (default true when email is configured).',
        },
        check_slack: {
          type: 'boolean',
          description: 'Call Slack auth.test to verify token validity (default true).',
        },
        check_cdp: {
          type: 'boolean',
          description: 'Check Chrome CDP /json/list for a logged-in Slack tab (default true).',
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
        required: [
          'version', 'transport', 'mcpConfigured', 'emailConfigured', 'cdpUrl', 'tokenConfigured', 'tokenSource',
          'tokenEnv', 'channelConfigured', 'strictDoneMarker', 'allowChannelOverride',
          'defaultExecution', 'defaultModel', 'defaultReasoningEffort', 'handoffDir', 'handoffWritable', 'builtinAliases',
        ],
        properties: {
          version: { type: 'string' },
          transport: { type: 'string' },
          mcpConfigured: { type: 'boolean' },
          mcpRelayUrl: { type: 'string' },
          mcpQueue: { type: 'string' },
          mcpTokenSource: { type: 'string' },
          mcpReachable: { type: 'boolean' },
          mcpService: { type: 'string' },
          mcpSubscriptionCount: { type: 'integer' },
          mcpError: { type: 'string' },
          emailConfigured: { type: 'boolean' },
          dotEmail: { type: 'string' },
          smtpHost: { type: 'string' },
          smtpProxy: { type: 'string' },
          smtpPassSource: { type: 'string' },
          imapHost: { type: 'string' },
          imapPort: { type: 'integer' },
          imapReachable: { type: 'boolean' },
          imapUidNext: { type: 'integer' },
          imapError: { type: 'string' },
          cdpUrl: { type: 'string' },
          cdpReachable: { type: 'boolean' },
          cdpSlackTabFound: { type: 'boolean' },
          cdpError: { type: 'string' },
          tokenConfigured: { type: 'boolean' },
          tokenSource: { type: 'string' },
          tokenEnv: { type: 'string' },
          channelConfigured: { type: 'boolean' },
          channelId: { type: 'string' },
          dotUserId: { type: 'string' },
          dotBotId: { type: 'string' },
          strictDoneMarker: { type: 'boolean' },
          allowChannelOverride: { type: 'boolean' },
          defaultExecution: { type: 'string' },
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
          recentRuns: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ts: { type: 'string' },
                taskId: { type: 'string' },
                transport: { type: 'string' },
                execution: { type: 'string' },
                model: { type: 'string' },
                reasoningEffort: { type: 'string' },
                status: { type: 'string' },
                source: { type: 'string' },
                verifiedEnvelope: { type: 'boolean' },
                elapsedMs: { type: 'integer' },
              },
            },
          },
        },
      },
      render(_args, value) {
        const lines = [
          `dsh-dot-bridge v${value.version} status (read-only):`,
          `- Transport preference: ${value.transport} | Default execution: ${value.defaultExecution}`,
          `- MCP Events Relay: ${value.mcpConfigured ? (value.mcpReachable === undefined ? `configured (url=${value.mcpRelayUrl}, queue=${value.mcpQueue}, token=${value.mcpTokenSource})` : (value.mcpReachable ? `OK (url=${value.mcpRelayUrl}, queue=${value.mcpQueue}, subs=${value.mcpSubscriptionCount ?? 0}, service=${value.mcpService || 'mcp'})` : `FAILED (${value.mcpError})`)) : 'NOT configured'}`,
          `- Dot Email (SMTP): ${value.emailConfigured ? `configured (to=${value.dotEmail}, host=${value.smtpHost}, proxy=${value.smtpProxy || 'direct'}, pass=${value.smtpPassSource})` : 'NOT configured'}`, 
          `- Dot Email (IMAP): ${value.imapReachable === undefined ? (value.imapHost ? `configured (${value.imapHost}:${value.imapPort}, not checked)` : 'NOT configured') : (value.imapReachable ? `OK (${value.imapHost}:${value.imapPort}, uidNext=${value.imapUidNext ?? '?'})` : `FAILED (${value.imapError})`)}`,
          `- Slack CDP (${value.cdpUrl}): ${value.cdpReachable === undefined ? 'not checked' : (value.cdpReachable ? `reachable (slackTab=${value.cdpSlackTabFound ? 'found' : 'missing'})` : `unreachable (${value.cdpError})`)}`,
          `- Slack token (${value.tokenEnv}): ${value.tokenConfigured ? `configured (${value.tokenSource})` : 'NOT configured'}`,
          `- Slack channelId: ${value.channelConfigured ? value.channelId : 'NOT configured'} (override=${value.allowChannelOverride ? 'allowed' : 'blocked'})`,
          ...(value.slackAuthOk !== undefined
            ? [`- Slack auth.test: ${value.slackAuthOk ? `OK (team=${value.slackTeam}, user=${value.slackUser})` : `FAILED (${value.slackError})`}`]
            : []),
          `- Strict .done marker: ${value.strictDoneMarker}`,
          `- Default model: ${value.defaultModel} | Reasoning: ${value.defaultReasoningEffort} | Mode: ${value.defaultMode} | Delivery: ${value.defaultDelivery}`,
          `- Handoff dir: ${value.handoffDir} (${value.handoffWritable ? 'writable' : 'not writable'})`,
          `- Built-in aliases: ${value.builtinAliases.join(', ')}`,
        ];
        if (Array.isArray(value.recentRuns) && value.recentRuns.length > 0) {
          lines.push(`- Recent runs (${value.recentRuns.length}):`);
          for (const r of value.recentRuns) {
            lines.push(`  * ${r.taskId}: ${r.status} via ${r.transport}/${r.execution}/${r.source} (${r.model} ${r.reasoningEffort}, ${Math.round(r.elapsedMs / 1000)}s)`);
          }
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args, exec) {
      const mcpAdminSecret = await resolveSecret(ctx, config.mcpAdminTokenEnv, 'DOT_MCP_ADMIN_TOKEN');
      const smtpPass = await resolveSecret(ctx, config.smtpPassEnv, 'DOT_SMTP_PASS');
      const slackTok = await resolveSecret(ctx, config.tokenEnv, 'SLACK_USER_TOKEN');
      const workdir = resolve(args.workdir || config.defaultWorkdir || process.cwd());
      const handoffDir = join(workdir, config.handoffSubdir || '.dsh-dot-bridge');
      const effectiveProxy = resolveEffectiveProxy(config);
      const effectiveImapHost = (config.imapHost || deriveImapHost(config.smtpHost)).trim();
      const mcpRelayUrl = normalizeRelayUrl(config.mcpRelayUrl);
      const mcpQueue = (config.mcpQueue || 'default').trim() || 'default';
      const mcpConfigured = Boolean(mcpRelayUrl && mcpAdminSecret.value);

      let handoffWritable = false;
      try {
        await access(handoffDir, fsConstants.W_OK);
        handoffWritable = true;
      } catch {
        try {
          await access(workdir, fsConstants.W_OK);
          handoffWritable = true;
        } catch {
          handoffWritable = false;
        }
      }

      const emailConfigured = Boolean(config.dotEmail && config.smtpHost && config.smtpUser && smtpPass.value);
      const result = {
        version: PLUGIN_VERSION,
        transport: config.transport || 'auto',
        mcpConfigured,
        ...(mcpRelayUrl ? { mcpRelayUrl } : {}),
        mcpQueue,
        mcpTokenSource: mcpAdminSecret.source,
        emailConfigured,
        ...(config.dotEmail ? { dotEmail: config.dotEmail } : {}),
        ...(config.smtpHost ? { smtpHost: config.smtpHost } : {}),
        ...(effectiveProxy ? { smtpProxy: effectiveProxy } : {}),
        smtpPassSource: smtpPass.source,
        ...(effectiveImapHost ? { imapHost: effectiveImapHost, imapPort: Number(config.imapPort) || 993 } : {}),
        cdpUrl: config.cdpUrl || 'http://127.0.0.1:9222',
        tokenConfigured: Boolean(slackTok.value),
        tokenSource: slackTok.source,
        tokenEnv: slackTok.keyName,
        channelConfigured: Boolean(config.channelId && config.channelId.trim()),
        ...(config.channelId ? { channelId: config.channelId.trim() } : {}),
        ...(config.dotUserId ? { dotUserId: config.dotUserId.trim() } : {}),
        ...(config.dotBotId ? { dotBotId: config.dotBotId.trim() } : {}),
        strictDoneMarker: config.strictDoneMarker !== false,
        allowChannelOverride: Boolean(config.allowChannelOverride),
        defaultExecution: config.defaultExecution || 'auto',
        defaultModel: config.defaultModel,
        defaultReasoningEffort: config.defaultReasoningEffort,
        defaultMode: config.defaultMode,
        defaultDelivery: config.defaultDelivery,
        handoffDir,
        handoffWritable,
        builtinAliases: Object.keys(BUILTIN_MODEL_ALIASES),
        ...(recentRuns.length > 0 ? { recentRuns: [...recentRuns] } : {}),
      };

      if (args.check_mcp !== false && mcpConfigured) {
        try {
          const mcpRes = await checkMcpRelayImpl({
            relayUrl: mcpRelayUrl,
            token: mcpAdminSecret.value,
            timeoutMs: 12000,
            signal: exec?.signal,
            fetchImpl,
          });
          result.mcpReachable = Boolean(mcpRes?.ok);
          if (mcpRes?.service) result.mcpService = mcpRes.service;
          result.mcpSubscriptionCount = Number(mcpRes?.subscriptionCount ?? 0);
        } catch (err) {
          result.mcpReachable = false;
          result.mcpError = err instanceof Error ? err.message : String(err);
        }
      }

      if (args.check_imap !== false && emailConfigured && effectiveImapHost) {
        try {
          const imapRes = await checkImapImpl({
            host: effectiveImapHost,
            port: config.imapPort,
            secure: config.imapSecure,
            proxy: effectiveProxy || undefined,
            user: config.smtpUser,
            pass: smtpPass.value,
            mailbox: config.imapMailbox || 'INBOX',
            timeoutMs: 12000,
            signal: exec?.signal,
          });
          result.imapReachable = true;
          if (imapRes?.uidNext) result.imapUidNext = imapRes.uidNext;
        } catch (err) {
          result.imapReachable = false;
          result.imapError = err instanceof Error ? err.message : String(err);
        }
      }

      if (args.check_cdp !== false && config.cdpUrl) {
        try {
          await findCdpTargetImpl({ cdpUrl: config.cdpUrl, channelId: config.channelId, fetchImpl, signal: exec?.signal });
          result.cdpReachable = true;
          result.cdpSlackTabFound = true;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          result.cdpReachable = msg.includes('No logged-in Slack tab found');
          result.cdpSlackTabFound = false;
          result.cdpError = msg;
        }
      }

      if (args.check_slack !== false && slackTok.value) {
        try {
          const auth = await authTest({ token: slackTok.value, signal: exec?.signal, fetchImpl });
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
    ctx.logger?.info?.(`${name}: registered dot_delegate and dot_status tools (v${PLUGIN_VERSION})`);
    return () => {
      disposeStatus?.();
      disposeDelegate?.();
    };
  });
}
