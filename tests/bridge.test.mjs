import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDotPrompt, normalizeModelSelection } from '../lib/prompt.js';
import { buildMimeMessage } from '../lib/email.js';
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
      { sendEmailImpl },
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

    // Status never leaks SMTP password
    const st = await dotStatusTool.execute({ workdir: dir, check_cdp: false, check_slack: false }, {});
    assert.equal(st.emailConfigured, true);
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
