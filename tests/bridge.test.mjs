import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDotPrompt, normalizeModelSelection } from '../lib/prompt.js';
import { waitForDotResult } from '../lib/watcher.js';
import { createDotTools } from '../index.js';

test('normalizeModelSelection supports aliases, arbitrary Dot models, and auto', () => {
  const astra = normalizeModelSelection({ model: 'gpt-6.3-astra', reasoningEffort: 'ultra' });
  assert.equal(astra.model, 'GPT-6.3 Astra');
  assert.equal(astra.reasoningEffort, 'Ultra');
  assert.equal(astra.displayLabel, 'GPT-6.3 Astra Ultra');

  const futureModel = normalizeModelSelection({ model: 'GPT-6.4 Orion', reasoningEffort: 'max' });
  assert.equal(futureModel.model, 'GPT-6.4 Orion');
  assert.equal(futureModel.reasoningEffort, 'Max');

  const customAlias = normalizeModelSelection({
    model: 'my-fast',
    customAliases: { 'my-fast': 'GPT-6.2' },
    defaultReasoningEffort: 'low',
  });
  assert.equal(customAlias.model, 'GPT-6.2');
  assert.equal(customAlias.reasoningEffort, 'Low');

  const auto = normalizeModelSelection({ model: 'auto' });
  assert.equal(auto.model, 'auto');
  assert.equal(auto.reasoningEffort, 'auto');
});

test('buildDotPrompt formats subagent file mode and direct slack mode cleanly', () => {
  const subPrompt = buildDotPrompt({
    task: 'Audit index.js for memory leaks',
    model: 'GPT-6.3 Astra',
    reasoningEffort: 'Ultra',
    mode: 'subagent',
    workdir: 'C:\\repo',
    resultPath: 'C:\\repo\\.dsh-dot-bridge\\t1.md',
    donePath: 'C:\\repo\\.dsh-dot-bridge\\t1.done',
    readOnly: true,
    delivery: 'file',
    dotMention: '<@UDOT>',
    taskId: 't1',
  });
  assert.match(subPrompt, /<@UDOT> 连接我的本地电脑/);
  assert.match(subPrompt, /GPT-6\.3 Astra Ultra/);
  assert.match(subPrompt, /只读约束/);
  assert.match(subPrompt, /t1\.md/);
  assert.match(subPrompt, /t1\.done/);

  const directPrompt = buildDotPrompt({
    task: 'Summarize this RFC',
    model: 'o3',
    reasoningEffort: 'High',
    mode: 'direct',
    delivery: 'slack',
    taskId: 't2',
  });
  assert.match(directPrompt, /请使用 o3 High 模型直接完成下面任务/);
  assert.match(directPrompt, /Slack 线程中回复/);
});

test('waitForDotResult resolves immediately on .done marker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dot-bridge-'));
  try {
    const resultPath = join(dir, 'task1.md');
    const donePath = join(dir, 'task1.done');
    const promise = waitForDotResult({
      resultPath,
      donePath,
      delivery: 'file',
      timeoutMs: 5000,
      pollIntervalMs: 50,
      fileSettleMs: 1000,
    });

    setTimeout(async () => {
      await writeFile(resultPath, '# Result\nAll checks passed.', 'utf8');
      await writeFile(donePath, 'DONE', 'utf8');
    }, 60);

    const res = await promise;
    assert.equal(res.source, 'file');
    assert.match(res.content, /All checks passed/);
    assert.ok(res.elapsedMs < 2000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('waitForDotResult falls back to file-settled if .done is omitted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dot-bridge-'));
  try {
    const resultPath = join(dir, 'task2.md');
    const donePath = join(dir, 'task2.done');
    const promise = waitForDotResult({
      resultPath,
      donePath,
      delivery: 'file',
      timeoutMs: 5000,
      pollIntervalMs: 40,
      fileSettleMs: 120,
    });

    setTimeout(async () => {
      await writeFile(resultPath, 'Settled content without done file', 'utf8');
    }, 40);

    const res = await promise;
    assert.equal(res.source, 'file-settled');
    assert.equal(res.content, 'Settled content without done file');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('waitForDotResult in auto subagent mode ignores early Slack ack and falls back on timeout', async () => {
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
          { ts: '100.2', user: 'U_DOT', bot_id: 'B_DOT', text: 'Local PC offline; answering in Slack instead.' },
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
        channel: 'C123',
        threadTs: '100.1',
        afterTs: '100.1',
        senderUserId: 'U_ME',
        fetchImpl: mockFetch,
      },
      timeoutMs: 220,
      pollIntervalMs: 40,
      slackPollIntervalMs: 50,
    });
    assert.equal(res.source, 'slack-fallback');
    assert.match(res.content, /Local PC offline/);
    assert.ok(res.warning);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('waitForDotResult aborts cleanly via AbortSignal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dot-bridge-'));
  try {
    const ac = new AbortController();
    const promise = waitForDotResult({
      resultPath: join(dir, 'never.md'),
      donePath: join(dir, 'never.done'),
      delivery: 'file',
      timeoutMs: 5000,
      pollIntervalMs: 50,
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(new Error('cancelled by user')), 50);
    await assert.rejects(promise, /cancelled by user/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('dot_delegate dry_run and dot_status never leak secrets and support mocked Slack', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dot-bridge-'));
  try {
    const mockCtx = {
      get(key) {
        if (key === 'credentials') {
          return {
            async resolve(name) {
              if (name === 'SLACK_USER_TOKEN') return { value: 'xoxp-super-secret-token', source: 'stored' };
              return undefined;
            },
          };
        }
        return undefined;
      },
    };
    const mockFetch = async (url) => {
      if (String(url).includes('auth.test')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ ok: true, team: 'MyDotWS', user: 'harti', user_id: 'U_ME' }),
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const { dotDelegateTool, dotStatusTool } = createDotTools(
      mockCtx,
      { channelId: 'D999', defaultModel: 'gpt-6.3-astra', defaultReasoningEffort: 'ultra' },
      { fetchImpl: mockFetch },
    );

    const dry = await dotDelegateTool.execute(
      { task: 'Check repo', model: 'GPT-6.2', reasoning_effort: 'high', workdir: dir, dry_run: true },
      {},
    );
    assert.equal(dry.status, 'dry_run');
    assert.equal(dry.model, 'GPT-6.2');
    assert.equal(dry.reasoningEffort, 'High');
    assert.match(dry.prompt, /GPT-6\.2 High/);

    const status = await dotStatusTool.execute({ workdir: dir }, {});
    assert.equal(status.tokenConfigured, true);
    assert.equal(status.slackAuthOk, true);
    assert.equal(status.slackTeam, 'MyDotWS');
    const rendered = dotStatusTool.output.render({}, status)[0].text;
    assert.doesNotMatch(rendered, /xoxp-super-secret-token/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
