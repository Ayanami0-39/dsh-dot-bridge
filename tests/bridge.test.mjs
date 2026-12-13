import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDotPrompt, normalizeModelSelection } from '../lib/prompt.js';
import { buildMimeMessage } from '../lib/email.js';
import { deriveImapHost, decodeMimeBody, stripQuotedReply, extractDshEnvelope } from '../lib/imap.js';
import { waitForDotResult, pickLatestReply } from '../lib/watcher.js';
import { createDotTools } from '../index.js';

test('normalizeModelSelection supports aliases, arbitrary Dot models, and auto', () => {
  const astra = normalizeModelSelection({ model: 'gpt-6.3-astra', reasoningEffort: 'ultra' });
  assert.equal(astra.model, 'GPT-6.3 Astra');
  assert.equal(astra.reasoningEffort, 'Ultra');
  assert.equal(astra.displayLabel, 'GPT-6.3 Astra Ultra');

  const futureModel = normalizeModelSelection({ model: 'GPT-6.4 Orion', reasoningEffort: 'max' });
  assert.equal(futureModel.model, 'GPT-6.4 Orion');
  assert.equal(futureModel.reasoningEffort, 'Max');

  const auto = normalizeModelSelection({ model: 'auto' });
  assert.equal(auto.model, 'auto');
  assert.equal(auto.reasoningEffort, 'auto');
});

test('buildDotPrompt formats atomic file handoff and omits local path in direct slack mode', () => {
  const subPrompt = buildDotPrompt({
    task: 'Audit index.js',
    model: 'GPT-6.3 Astra',
    reasoningEffort: 'Ultra',
    mode: 'subagent',
    transport: 'email',
    workdir: 'C:\\repo',
    resultPath: 'C:\\repo\\.dsh-dot-bridge\\t1.md',
    donePath: 'C:\\repo\\.dsh-dot-bridge\\t1.done',
    readOnly: true,
    delivery: 'file',
    taskId: 'dot-20261213054500-abcd1234',
  });
  assert.match(subPrompt, /GPT-6\.3 Astra Ultra/);
  assert.match(subPrompt, /\.tmp/);
  assert.match(subPrompt, /DONE dot-20261213054500-abcd1234/);
  assert.match(subPrompt, /不需要强制只读沙箱开关/);

  const directPrompt = buildDotPrompt({
    task: 'Summarize RFC',
    model: 'o3',
    reasoningEffort: 'High',
    mode: 'direct',
    transport: 'slack-cdp',
    workdir: 'C:\\secret-local-path',
    delivery: 'slack',
    taskId: 't2',
  });
  assert.doesNotMatch(directPrompt, /secret-local-path/);
  assert.match(directPrompt, /\[dsh-dot-bridge final task_id=t2\]/);
});

test('buildMimeMessage produces valid UTF-8 base64 MIME with threading headers', () => {
  const mime = buildMimeMessage({
    from: 'owner@example.com',
    to: 'mydot@dotmail.com',
    subject: '[DSH t1] 中文主题',
    text: '第一行\n.leading dot line',
    inReplyTo: '<prev@example.com>',
    references: '<prev@example.com>',
  });
  assert.match(mime.raw, /From: owner@example\.com/);
  assert.match(mime.raw, /To: mydot@dotmail\.com/);
  assert.match(mime.raw, /Subject: =\?UTF-8\?B\?/);
  assert.match(mime.raw, /In-Reply-To: <prev@example\.com>/);
  assert.match(mime.raw, /Content-Transfer-Encoding: base64/);
});

test('P0-1: pickLatestReply enforces dotUserId/dotBotId and timestamp lower bound', () => {
  const msgs = [
    { ts: '100.1', user: 'U_ME', text: 'root' },
    { ts: '100.2', user: 'U_OTHER', text: 'someone else' },
    { ts: '100.3', user: 'U_DOT', bot_id: 'B_DOT', text: 'real dot reply' },
  ];
  const hit = pickLatestReply(msgs, { rootTs: '100.1', afterTs: '100.2', dotUserId: 'U_DOT', dotBotId: 'B_DOT' });
  assert.equal(hit?.ts, '100.3');
  const none = pickLatestReply(msgs, { rootTs: '100.1', afterTs: '100.3', dotUserId: 'U_DOT' });
  assert.equal(none, null);
});

test('P0-2: strictDoneMarker rejects half-written file without .done and returns partial on timeout without deleting', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dot-bridge-'));
  try {
    const resultPath = join(dir, 'task-partial.md');
    const donePath = join(dir, 'task-partial.done');
    await writeFile(resultPath, 'Half written content', 'utf8');

    const res = await waitForDotResult({
      resultPath,
      donePath,
      taskId: 'dot-20261213054500-11112222',
      delivery: 'file',
      strictDoneMarker: true,
      cleanup: true,
      timeoutMs: 180,
      pollIntervalMs: 30,
    });
    assert.equal(res.status, 'partial');
    assert.equal(res.source, 'file-partial');
    assert.equal(res.content, 'Half written content');
    // Must NOT delete file on partial/timeout even when cleanup=true
    await access(resultPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P0-1: auto subagent timeout returns timed_out (never completed) when only Slack ack exists', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dot-bridge-'));
  try {
    const resultPath = join(dir, 'task3.md');
    const donePath = join(dir, 'task3.done');
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        ok: true,
        messages: [
          { ts: '100.1', user: 'U_ME', text: 'prompt' },
          { ts: '100.2', user: 'U_DOT', bot_id: 'B_DOT', text: '收到，正在启动子代理。' },
        ],
      }),
    });

    const res = await waitForDotResult({
      resultPath,
      donePath,
      delivery: 'auto',
      mode: 'subagent',
      slack: {
        token: 'xoxp-test',
        channel: 'D123',
        threadTs: '100.1',
        afterTs: '100.1',
        dotUserId: 'U_DOT',
        fetchImpl: mockFetch,
      },
      timeoutMs: 200,
      pollIntervalMs: 40,
      slackPollIntervalMs: 40,
    });
    assert.equal(res.status, 'timed_out');
    assert.equal(res.source, 'slack-diagnostic');
    assert.ok(res.warning);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Email transport + verified .done marker completes cleanly and blocks channel override (P0-3)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dot-bridge-'));
  try {
    const mockCtx = {
      get(key) {
        if (key === 'credentials') {
          return {
            async resolve(name) {
              if (name === 'DOT_SMTP_PASS') return { value: 'super-secret-smtp-pass', source: 'stored' };
              return undefined;
            },
          };
        }
        return undefined;
      },
    };

    let sentMail = null;
    const sendEmailImpl = async (opts) => {
      sentMail = opts;
      // Simulate Dot writing result + done marker after receiving email
      const mPath = opts.text.match(/重命名为 ([^\n]+)/)?.[1]?.replace(/。$/, '');
      const dPath = opts.text.match(/完成标记文件 ([^，\n]+)/)?.[1];
      const tid = opts.text.match(/task_id=([^\]]+)/)?.[1];
      setTimeout(async () => {
        await writeFile(mPath, '# Audited by Astra Ultra\nOK', 'utf8');
        await writeFile(dPath, `DONE ${tid}`, 'utf8');
      }, 40);
      return { ok: true, messageId: '<msg1@example.com>' };
    };

    const { dotDelegateTool, dotStatusTool } = createDotTools(
      mockCtx,
      {
        transport: 'auto',
        dotEmail: 'mydot@dotmail.com',
        smtpHost: 'smtp.gmail.com',
        smtpUser: 'owner@gmail.com',
        channelId: 'D_BOUND',
        allowChannelOverride: false,
      },
      {
        sendEmailImpl,
        checkImapImpl: async () => ({ ok: true, uidNext: 100 }),
        fetchEmailReplyImpl: async () => null,
      },
    );

    // P0-3: channel override must be blocked
    await assert.rejects(
      dotDelegateTool.execute({ task: 'hi', channel_id: 'D_EVIL', workdir: dir, dry_run: true }, {}),
      /override is disabled/,
    );

    // Auto transport picks email and completes via verified .done marker
    const res = await dotDelegateTool.execute({ task: 'Audit repo', workdir: dir, timeout_seconds: 10 }, {});
    assert.equal(res.status, 'completed');
    assert.equal(res.transport, 'email');
    assert.equal(res.source, 'file');
    assert.equal(sentMail.to, 'mydot@dotmail.com');
    assert.match(res.content, /Audited by Astra Ultra/);

    // Status never leaks SMTP password and records recentRuns diagnostics
    const st = await dotStatusTool.execute({ workdir: dir, check_cdp: false, check_slack: false }, {});
    assert.equal(st.emailConfigured, true);
    assert.equal(st.imapReachable, true);
    assert.equal(st.recentRuns?.length, 1);
    const rendered = dotStatusTool.output.render({}, st)[0].text;
    assert.doesNotMatch(rendered, /super-secret-smtp-pass/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Slack CDP transport sends via mock CDP and completes via verified .done marker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dot-bridge-'));
  try {
    let cdpCalled = false;
    const sendSlackCdpImpl = async (opts) => {
      cdpCalled = true;
      const mPath = opts.text.match(/重命名为 ([^\n]+)/)?.[1]?.replace(/。$/, '');
      const dPath = opts.text.match(/完成标记文件 ([^，\n]+)/)?.[1];
      setTimeout(async () => {
        await writeFile(mPath, '# CDP Result\nDone', 'utf8');
        await writeFile(dPath, `DONE ${opts.taskId}`, 'utf8');
      }, 40);
      return { channel: opts.channelId, ts: '200.1', threadTs: '200.1', method: 'send_button' };
    };

    const { dotDelegateTool } = createDotTools(
      {},
      { transport: 'slack-cdp', cdpUrl: 'http://127.0.0.1:9222', channelId: 'D_BOUND' },
      { sendSlackCdpImpl },
    );

    const res = await dotDelegateTool.execute({ task: 'Run via CDP', workdir: dir, timeout_seconds: 10 }, {});
    assert.equal(cdpCalled, true);
    assert.equal(res.status, 'completed');
    assert.equal(res.transport, 'slack-cdp');
    assert.match(res.content, /CDP Result/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('v0.3.0: IMAP helpers derive host, decode multipart base64, strip quotes, and verify DSH envelope', () => {
  assert.equal(deriveImapHost('smtp.gmail.com'), 'imap.gmail.com');
  assert.equal(deriveImapHost('smtp.office365.com'), 'outlook.office365.com');
  assert.equal(deriveImapHost('smtp.custom.org'), 'imap.custom.org');

  const inner = 'DSH-BEGIN v=1 task=dot-123 nonce=abcd1234\n# Cloud Answer\nVerified OK\nDSH-END task=dot-123 nonce=abcd1234\n\n---\nSent by a dot, a personal assistant in ChatGPT.\n\nOn Sun, wrote:\n> old prompt';
  const b64 = Buffer.from(inner, 'utf8').toString('base64');
  const rawMultipart = `--BOUND123\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64}\r\n--BOUND123--`;
  const decoded = decodeMimeBody(rawMultipart, { 'content-type': 'multipart/alternative; boundary="BOUND123"' });
  const stripped = stripQuotedReply(decoded);
  assert.doesNotMatch(stripped, /Sent by a dot/);
  assert.doesNotMatch(stripped, /old prompt/);

  const env = extractDshEnvelope(stripped, { taskId: 'dot-123', nonce: 'abcd1234' });
  assert.equal(env.found, true);
  assert.equal(env.verified, true);
  assert.equal(env.content, '# Cloud Answer\nVerified OK');

  const badEnv = extractDshEnvelope(stripped, { taskId: 'dot-123', nonce: 'wrong999' });
  assert.equal(badEnv.found, false);
  assert.equal(badEnv.mismatch, 'nonce');
});

test('v0.3.0: cloud execution completes desktop-free via IMAP reply without writing local files', async () => {
  const mockCtx = {
    get(key) {
      if (key === 'credentials') {
        return {
          async resolve(name) {
            if (name === 'DOT_SMTP_PASS') return { value: 'app-pass', source: 'stored' };
            return undefined;
          },
        };
      }
      return undefined;
    },
  };

  let capturedPrompt = '';
  const sendEmailImpl = async (opts) => {
    capturedPrompt = opts.text;
    return { ok: true, messageId: opts.messageId };
  };
  const fetchEmailReplyImpl = async ({ taskId, nonce }) => ({
    uid: 205,
    messageId: '<reply@dotmail.com>',
    subject: `Re: [DSH ${taskId}]`,
    verifiedEnvelope: true,
    threadMatched: true,
    content: `Cloud Astra Ultra answer for ${taskId} (${nonce})`,
  });

  const { dotDelegateTool } = createDotTools(
    mockCtx,
    {
      transport: 'email',
      dotEmail: 'mydot@dotmail.com',
      smtpHost: 'smtp.gmail.com',
      smtpUser: 'owner@gmail.com',
      imapPollIntervalSec: 2,
    },
    {
      sendEmailImpl,
      checkImapImpl: async () => ({ ok: true, uidNext: 200 }),
      fetchEmailReplyImpl,
    },
  );

  const res = await dotDelegateTool.execute({
    task: 'Analyze distributed consensus',
    execution: 'cloud',
    model: 'astra-persistent',
    timeout_seconds: 10,
  }, {});
  assert.equal(res.status, 'completed');
  assert.equal(res.execution, 'cloud');
  assert.equal(res.delivery, 'email');
  assert.equal(res.source, 'email');
  assert.equal(res.model, 'GPT-6.3 Astra');
  assert.equal(res.reasoningEffort, 'Persistent');
  assert.equal(res.verifiedEnvelope, true);
  assert.equal(res.resultPath, undefined);
  assert.match(capturedPrompt, /无需连接本地电脑/);
  assert.match(capturedPrompt, /DSH-BEGIN v=1/);
  assert.match(res.content, /Cloud Astra Ultra answer/);
});

test('v0.3.0: continue_task chains In-Reply-To/References and maxOutputChars truncates while saving full text', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dot-bridge-v3-'));
  try {
    const mockCtx = {
      get(key) {
        if (key === 'credentials') {
          return {
            async resolve(name) {
              if (name === 'DOT_SMTP_PASS') return { value: 'app-pass', source: 'stored' };
              return undefined;
            },
          };
        }
        return undefined;
      },
    };

    const sentMails = [];
    let callNo = 0;
    const sendEmailImpl = async (opts) => {
      sentMails.push(opts);
      return { ok: true, messageId: opts.messageId };
    };
    const fetchEmailReplyImpl = async ({ taskId }) => {
      callNo += 1;
      return {
        uid: 300 + callNo,
        messageId: `<dot-reply-${callNo}@dotmail.com>`,
        subject: `Re: [DSH ${taskId}]`,
        verifiedEnvelope: true,
        threadMatched: true,
        content: callNo === 1 ? 'A'.repeat(2500) : 'Follow-up answer OK',
      };
    };

    const { dotDelegateTool } = createDotTools(
      mockCtx,
      {
        transport: 'email',
        dotEmail: 'mydot@dotmail.com',
        smtpHost: 'smtp.gmail.com',
        smtpUser: 'owner@gmail.com',
        imapPollIntervalSec: 2,
        maxOutputChars: 800,
      },
      {
        sendEmailImpl,
        checkImapImpl: async () => ({ ok: true, uidNext: 300 }),
        fetchEmailReplyImpl,
      },
    );

    const first = await dotDelegateTool.execute({
      task: 'First turn',
      execution: 'cloud',
      workdir: dir,
      timeout_seconds: 10,
    }, {});
    assert.equal(first.status, 'completed');
    assert.equal(first.truncated, true);
    assert.equal(first.originalChars, 2500);
    assert.ok(first.savedPath);
    await access(first.savedPath);

    const second = await dotDelegateTool.execute({
      task: 'Second turn',
      execution: 'cloud',
      continue_task: 'latest',
      workdir: dir,
      timeout_seconds: 10,
    }, {});
    assert.equal(second.status, 'completed');
    assert.equal(second.continuedFrom, first.taskId);
    assert.equal(sentMails.length, 2);
    assert.equal(sentMails[1].inReplyTo, '<dot-reply-1@dotmail.com>');
    assert.match(sentMails[1].references, /<dot-reply-1@dotmail\.com>/);
    assert.match(sentMails[1].subject, /^Re: /);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('v0.4.0: MCP Events relay transport is preferred in auto mode and completes via long-poll', async () => {
  const mockCtx = {
    get(key) {
      if (key === 'credentials') {
        return {
          async resolve(name) {
            if (name === 'DOT_MCP_ADMIN_TOKEN') return { value: 'test-admin-secret', source: 'dsh-credentials' };
            return null;
          },
        };
      }
      return undefined;
    },
  };

  const requests = [];
  let pollCount = 0;
  const mockFetch = async (url, init = {}) => {
    requests.push({ url, method: init.method || 'GET', auth: init.headers?.Authorization || '' });
    if (url.endsWith('/api/status')) {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            ok: true,
            service: 'dsh-dot-bridge-mcp',
            version: '0.1.0',
            subscriptionCount: 1,
            subscriptions: [{ id: 'sub_1', name: 'job.created' }],
            recentJobs: [],
          });
        },
      };
    }
    if (url.endsWith('/api/jobs') && init.method === 'POST') {
      return {
        ok: true,
        status: 201,
        async text() {
          return JSON.stringify({
            ok: true,
            job: { id: 'job_test_1', status: 'pending', deliveries: [{ subscriptionId: 'sub_1', accepted: true, status: 200 }] },
            deliveries: [{ subscriptionId: 'sub_1', accepted: true, status: 200 }],
          });
        },
      };
    }
    if (url.includes('/api/jobs/job_test_1?wait=1')) {
      pollCount += 1;
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            ok: true,
            job: {
              id: 'job_test_1',
              status: 'completed',
              result: 'MCP_RELAY_OK',
              actual_model: 'gpt-6.3-astra',
              actual_reasoning_effort: 'ultra',
              notes: 'cloud subagent',
            },
          });
        },
      };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const { dotDelegateTool, dotStatusTool } = createDotTools(
    mockCtx,
    {
      transport: 'auto',
      mcpRelayUrl: 'https://relay.example.com/dot-mcp/',
      mcpAdminTokenEnv: 'DOT_MCP_ADMIN_TOKEN',
      mcpQueue: 'default',
    },
    { fetchImpl: mockFetch },
  );

  const status = await dotStatusTool.execute({ check_cdp: false, check_imap: false, check_slack: false }, {});
  assert.equal(status.mcpConfigured, true);
  assert.equal(status.mcpReachable, true);
  assert.equal(status.mcpSubscriptionCount, 1);

  const res = await dotDelegateTool.execute({ task: 'Verify MCP relay', timeout_seconds: 30 }, {});
  assert.equal(res.status, 'completed');
  assert.equal(res.transport, 'mcp');
  assert.equal(res.execution, 'cloud');
  assert.equal(res.delivery, 'mcp');
  assert.equal(res.jobId, 'job_test_1');
  assert.equal(res.actualModel, 'gpt-6.3-astra');
  assert.equal(res.actualReasoningEffort, 'ultra');
  assert.equal(res.content, 'MCP_RELAY_OK');
  assert.equal(pollCount, 1);
  assert.ok(requests.every((r) => r.auth === 'Bearer test-admin-secret'));
});
