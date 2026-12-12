/**
 * dsh-dot-bridge — DeepSeek Harness Host plugin (v0.2.0)
 * Delegates tasks to OpenAI Dot via Dot Email (SMTP) or Slack Background Browser (CDP) / Slack API,
 * collecting results via verified atomic local file handoff or bound Slack thread replies.
 */

import { randomBytes } from 'node:crypto';
import { mkdir, access, constants as fsConstants } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { BUILTIN_MODEL_ALIASES, buildDotPrompt, normalizeModelSelection } from './lib/prompt.js';
import { authTest, postMessage } from './lib/slack.js';
import { sendDotEmail } from './lib/email.js';
import { findSlackCdpTarget, sendSlackMessageViaCdp } from './lib/slack-cdp.js';
import { waitForDotResult } from './lib/watcher.js';

export const name = 'dot-bridge';
export const inject = ['tools'];

const schemasteryMod = await import('@deepseek-ai/schemastery').catch(() => null);
const z = schemasteryMod?.default ?? schemasteryMod;

export const Config = z && typeof z.object === 'function'
  ? z.object({
    transport: z.union(['auto', 'email', 'slack-cdp', 'slack-api']).default('auto')
      .description('Wake-up transport: auto (prefers email, then slack-cdp, then slack-api), email (SMTP to Dot Email), slack-cdp (background Chrome CDP), or slack-api.'),
    dotEmail: z.string().default('')
      .description('Your OpenAI Dot email address (e.g. yourdot@dotmail.com). Must be emailed from your ChatGPT account address.'),
    smtpHost: z.string().default('')
      .description('SMTP server host for sending to Dot Email (e.g. smtp.gmail.com, smtp.qq.com, smtp.office365.com).'),
    smtpPort: z.number().min(1).max(65535).default(465)
      .description('SMTP port (465 for implicit TLS, 587 for STARTTLS).'),
    smtpSecure: z.boolean().default(true)
      .description('Use implicit TLS (true for port 465, false for STARTTLS on port 587).'),
    smtpProxy: z.string().default('')
      .description('Optional HTTP CONNECT proxy for SMTP (e.g. http://127.0.0.1:7890). Falls back to HTTPS_PROXY/HTTP_PROXY env.'),
    smtpUser: z.string().default('')
      .description('SMTP login username (must match your ChatGPT account email address).'),
    smtpPassEnv: z.string().default('DOT_SMTP_PASS')
      .description('Credential / environment variable name holding the SMTP app password or auth code.'),
    emailFrom: z.string().default('')
      .description('Optional From address override; defaults to smtpUser.'),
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
      .description('Require a verified .done marker before marking local handoff completed. Default true.'),
    defaultModel: z.string().default('gpt-6.3-astra')
      .description('Default Dot model (any model name Dot supports, or "auto").'),
    defaultReasoningEffort: z.string().default('ultra')
      .description('Default reasoning effort (e.g. ultra, max, xhigh, high, medium, low, auto).'),
    defaultMode: z.union(['subagent', 'direct']).default('subagent')
      .description('subagent: ask Dot to connect to this PC and spawn a subagent; direct: ask Dot directly.'),
    defaultDelivery: z.union(['auto', 'file', 'slack']).default('auto')
      .description('auto: file handoff for subagent/email mode, Slack reply for direct Slack mode.'),
    defaultTimeoutSec: z.number().min(10).max(3600).default(600)
      .description('Default maximum wait time in seconds.'),
    defaultWorkdir: z.string().default('')
      .description('Optional default working directory. Empty uses the current session working directory.'),
    handoffSubdir: z.string().default('.dsh-dot-bridge')
      .description('Subdirectory under workdir used to store task result and completion marker files.'),
    cleanupHandoff: z.boolean().default(false)
      .description('Delete temporary handoff .md/.done files automatically ONLY after verified completion.'),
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

function resolveEffectiveTransport(requested, config, { emailReady, cdpReady, slackTokenReady }) {
  if (requested && requested !== 'auto') return requested;
  if (config.transport && config.transport !== 'auto') return config.transport;
  if (emailReady) return 'email';
  if (cdpReady) return 'slack-cdp';
  if (slackTokenReady && config.channelId) return 'slack-api';
  return 'email';
}

export function createDotTools(ctx, rawConfig = {}, deps = {}) {
  const config = {
    transport: 'auto',
    dotEmail: '',
    smtpHost: '',
    smtpPort: 465,
    smtpSecure: true,
    smtpProxy: '',
    smtpUser: '',
    smtpPassEnv: 'DOT_SMTP_PASS',
    emailFrom: '',
    cdpUrl: 'http://127.0.0.1:9222',
    tokenEnv: 'SLACK_USER_TOKEN',
    channelId: '',
    dotUserId: '',
    dotBotId: '',
    dotMention: '',
    allowChannelOverride: false,
    strictDoneMarker: true,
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
  const sendEmailImpl = deps.sendEmailImpl ?? sendDotEmail;
  const sendSlackCdpImpl = deps.sendSlackCdpImpl ?? sendSlackMessageViaCdp;
  const findCdpTargetImpl = deps.findCdpTargetImpl ?? findSlackCdpTarget;

  let cachedSenderUserId = '';
  let cachedTokenFingerprint = '';

  const dotDelegateTool = {
    name: 'dot_delegate',
    description:
      'Delegate a task to OpenAI Dot via Dot Email (SMTP) or Slack Background Browser (CDP) and collect its result via verified local file handoff or Slack thread reply. '
      + 'Supports every model and reasoning effort available in Dot (pass any model name or "auto"). '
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
          enum: ['auto', 'email', 'slack-cdp', 'slack-api'],
          description: 'Wake-up transport override: email (SMTP to Dot Email), slack-cdp (background Chrome CDP), slack-api (legacy API), or auto.',
        },
        model: {
          type: 'string',
          description: 'Any model supported by OpenAI Dot (e.g. "gpt-6.3-astra", "gpt-6.2", "gpt-6.1-sol", "o3", or "auto").',
        },
        reasoning_effort: {
          type: 'string',
          description: 'Reasoning effort (e.g. "ultra", "max", "xhigh", "high", "medium", "low", "none", or "auto").',
        },
        mode: {
          type: 'string',
          enum: ['subagent', 'direct'],
          description: 'subagent: ask Dot to connect to this PC and spawn a native subagent; direct: ask Dot directly.',
        },
        workdir: {
          type: 'string',
          description: 'Local working directory for Dot subagent and handoff files. Defaults to current workspace.',
        },
        read_only: {
          type: 'boolean',
          description: 'If true, instruct Dot not to modify existing project files (prompt-level constraint).',
        },
        delivery: {
          type: 'string',
          enum: ['auto', 'file', 'slack'],
          description: 'How to receive the result. Email transport always uses local file handoff.',
        },
        channel_id: {
          type: 'string',
          description: 'Optional Slack channel/DM ID override (blocked unless allowChannelOverride=true in plugin config).',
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
          description: 'If true, build and return the exact prompt, transport, and handoff paths without sending.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['status', 'taskId', 'transport', 'model', 'reasoningEffort', 'mode', 'delivery'],
        properties: {
          status: { type: 'string' },
          taskId: { type: 'string' },
          transport: { type: 'string' },
          model: { type: 'string' },
          reasoningEffort: { type: 'string' },
          mode: { type: 'string' },
          delivery: { type: 'string' },
          source: { type: 'string' },
          destination: { type: 'string' },
          channelId: { type: 'string' },
          threadTs: { type: 'string' },
          messageTs: { type: 'string' },
          messageId: { type: 'string' },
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
            `[dry_run] taskId=${value.taskId} | transport=${value.transport}`,
            `Model (requested): ${value.model} | Reasoning: ${value.reasoningEffort} | Mode: ${value.mode} | Delivery: ${value.delivery}`,
            `Destination: ${value.destination || '(not configured)'}`,
            ...(value.resultPath ? [`Handoff file: ${value.resultPath}`] : []),
            '',
            'Prompt that would be sent to Dot:',
            value.prompt || '',
          ].join('\n');
          return [{ type: 'text', text: summary }];
        }
        const header = [
          `[Dot status=${value.status} | transport=${value.transport} | requested=${value.model}${value.reasoningEffort !== 'auto' ? ` ${value.reasoningEffort}` : ''} | source=${value.source || value.delivery} | ${Math.round((value.elapsedMs || 0) / 1000)}s]`,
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
      const mode = args.mode || config.defaultMode || 'subagent';
      const requestedDelivery = args.delivery || config.defaultDelivery || 'auto';
      const workdir = resolve(args.workdir || config.defaultWorkdir || process.cwd());
      const handoffDir = join(workdir, config.handoffSubdir || '.dsh-dot-bridge');

      // Resolve channel with P0-3 override protection
      const configuredChannel = (config.channelId || '').trim();
      const requestedChannel = (args.channel_id || '').trim();
      if (requestedChannel && requestedChannel !== configuredChannel && !config.allowChannelOverride) {
        throw new Error('Slack channel_id override is disabled (allowChannelOverride=false). Configure channelId in plugin settings.');
      }
      const channelId = requestedChannel || configuredChannel;

      const smtpPassSecret = await resolveSecret(ctx, config.smtpPassEnv, 'DOT_SMTP_PASS');
      const slackTokenSecret = await resolveSecret(ctx, config.tokenEnv, 'SLACK_USER_TOKEN');

      const emailReady = Boolean(config.dotEmail && config.smtpHost && config.smtpUser && smtpPassSecret.value);
      const cdpReady = Boolean(config.cdpUrl && channelId);
      const transport = resolveEffectiveTransport(args.transport, config, {
        emailReady,
        cdpReady,
        slackTokenReady: Boolean(slackTokenSecret.value),
      });

      const delivery = transport === 'email' ? 'file' : requestedDelivery;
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
        transport,
        workdir: (mode === 'subagent' || usesFile) ? workdir : undefined,
        resultPath,
        donePath,
        readOnly: Boolean(args.read_only),
        delivery: usesFile ? 'file' : 'slack',
        dotMention: config.dotMention,
        taskId,
      });

      const destination = transport === 'email'
        ? (config.dotEmail || '').trim()
        : channelId;

      if (args.dry_run) {
        return {
          status: 'dry_run',
          taskId,
          transport,
          model: selection.model,
          reasoningEffort: selection.reasoningEffort,
          mode,
          delivery,
          destination,
          ...(channelId && transport !== 'email' ? { channelId } : {}),
          ...(resultPath ? { resultPath, donePath } : {}),
          prompt,
        };
      }

      if (usesFile) {
        await mkdir(handoffDir, { recursive: true });
      }

      const timeoutSec = Math.min(Math.max(Number(args.timeout_seconds || config.defaultTimeoutSec || 600), 10), 3600);
      let sent = { channel: channelId, ts: '', threadTs: '', messageId: '' };
      let sendWarning = '';

      if (transport === 'email') {
        if (!config.dotEmail || !config.smtpHost || !config.smtpUser || !smtpPassSecret.value) {
          throw new Error(`Incomplete Dot Email SMTP config. Require dotEmail, smtpHost, smtpUser, and credential/env "${config.smtpPassEnv}".`);
        }
        const subject = `[DSH ${taskId}] ${selection.displayLabel}`;
        const effectiveSmtpProxy = (config.smtpProxy || process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '').trim();
        const mailRes = await sendEmailImpl({
          host: config.smtpHost,
          port: config.smtpPort,
          secure: config.smtpSecure,
          proxy: effectiveSmtpProxy || undefined,
          user: config.smtpUser,
          pass: smtpPassSecret.value,
          from: config.emailFrom || config.smtpUser,
          to: config.dotEmail,
          subject,
          text: prompt,
          inReplyTo: args.thread_ts,
          references: args.thread_ts,
          signal: exec?.signal,
        });
        sent.messageId = mailRes.messageId || '';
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
          threadTs: args.thread_ts,
          signal: exec?.signal,
          fetchImpl,
        });
        sent = { ...sent, ...postRes };
        sendWarning = 'Sent via slack-api (chat.postMessage carries bot_id and may be ignored by OpenAI Dot; prefer email or slack-cdp).';
      }

      const outcome = await waitForDotResult({
        resultPath,
        donePath,
        taskId,
        delivery,
        mode,
        strictDoneMarker: config.strictDoneMarker !== false,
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

      const combinedWarning = [sendWarning, outcome.warning].filter(Boolean).join(' ');

      return {
        status: outcome.status || 'completed',
        taskId,
        transport,
        model: selection.model,
        reasoningEffort: selection.reasoningEffort,
        mode,
        delivery,
        source: outcome.source,
        destination,
        ...(sent.channel && transport !== 'email' ? { channelId: sent.channel } : {}),
        ...(sent.threadTs ? { threadTs: sent.threadTs } : {}),
        ...(sent.ts ? { messageTs: sent.ts } : {}),
        ...(sent.messageId ? { messageId: sent.messageId } : {}),
        ...(resultPath ? { resultPath, donePath } : {}),
        elapsedMs: Math.round(outcome.elapsedMs),
        content: outcome.content,
        ...(combinedWarning ? { warning: combinedWarning } : {}),
      };
    },
  };

  const dotStatusTool = {
    name: 'dot_status',
    description:
      'Read-only health check for dsh-dot-bridge: checks Dot Email (SMTP) config, Slack CDP endpoint reachability, '
      + 'Slack API token/auth status, handoff directory writability, and model aliases without leaking secrets or messaging Dot.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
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
          'transport', 'emailConfigured', 'cdpUrl', 'tokenConfigured', 'tokenSource',
          'tokenEnv', 'channelConfigured', 'strictDoneMarker', 'allowChannelOverride',
          'defaultModel', 'defaultReasoningEffort', 'handoffDir', 'handoffWritable', 'builtinAliases',
        ],
        properties: {
          transport: { type: 'string' },
          emailConfigured: { type: 'boolean' },
          dotEmail: { type: 'string' },
          smtpHost: { type: 'string' },
          smtpPassSource: { type: 'string' },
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
          'dsh-dot-bridge v0.2.0 status (read-only):',
          `- Transport preference: ${value.transport}`,
          `- Dot Email (SMTP): ${value.emailConfigured ? `configured (to=${value.dotEmail}, host=${value.smtpHost}, pass=${value.smtpPassSource})` : 'NOT configured'}`,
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
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args, exec) {
      const smtpPass = await resolveSecret(ctx, config.smtpPassEnv, 'DOT_SMTP_PASS');
      const slackTok = await resolveSecret(ctx, config.tokenEnv, 'SLACK_USER_TOKEN');
      const workdir = resolve(args.workdir || config.defaultWorkdir || process.cwd());
      const handoffDir = join(workdir, config.handoffSubdir || '.dsh-dot-bridge');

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
        transport: config.transport || 'auto',
        emailConfigured,
        ...(config.dotEmail ? { dotEmail: config.dotEmail } : {}),
        ...(config.smtpHost ? { smtpHost: config.smtpHost } : {}),
        smtpPassSource: smtpPass.source,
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
        defaultModel: config.defaultModel,
        defaultReasoningEffort: config.defaultReasoningEffort,
        defaultMode: config.defaultMode,
        defaultDelivery: config.defaultDelivery,
        handoffDir,
        handoffWritable,
        builtinAliases: Object.keys(BUILTIN_MODEL_ALIASES),
      };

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
    ctx.logger?.info?.(`${name}: registered dot_delegate and dot_status tools (v0.2.0)`);
    return () => {
      disposeStatus?.();
      disposeDelegate?.();
    };
  });
}
