import test from 'node:test';
import assert from 'node:assert/strict';
import { createDotTools } from '../index.js';
import { normalizeModelSelection } from '../lib/prompt.js';
import { normalizeRelayUrl } from '../lib/mcp-relay.js';

test('normalizeModelSelection supports aliases, arbitrary Dot models, and auto', () => {
  const astra = normalizeModelSelection({ model: 'astra-ultra' });
  assert.equal(astra.model, 'gpt-6.3-astra');
  assert.equal(astra.reasoningEffort, 'ultra');
  assert.equal(astra.displayLabel, 'GPT-6.3 Astra Ultra');

  const custom = normalizeModelSelection({
    model: 'fast',
    customAliases: { fast: 'gpt-6.2' },
    defaultReasoningEffort: 'high',
  });
  assert.equal(custom.model, 'gpt-6.2');
  assert.equal(custom.reasoningEffort, 'high');
  assert.equal(custom.displayLabel, 'GPT-6.2 High');

  const autoSel = normalizeModelSelection({ model: 'auto' });
  assert.equal(autoSel.model, 'auto');
  assert.equal(autoSel.reasoningEffort, 'auto');
});

test('normalizeRelayUrl trims whitespace and trailing slashes', () => {
  assert.equal(normalizeRelayUrl(' https://example.com/dot-mcp/// '), 'https://example.com/dot-mcp');
});

test('dot_delegate dry_run previews payload without calling relay', async () => {
  let fetchCalled = false;
  const { dotDelegateTool } = createDotTools(
    { credentials: { async resolve() { return { value: 'secret-tok', source: 'file' }; } } },
    { mcpRelayUrl: 'https://relay.example.com/dot-mcp', mcpQueue: 'default' },
    { fetchImpl: async () => { fetchCalled = true; throw new Error('should not call fetch'); } },
  );
  const res = await dotDelegateTool.execute({ task: 'Analyze architecture', model: 'astra-ultra', dry_run: true }, {});
  assert.equal(fetchCalled, false);
  assert.equal(res.status, 'dry_run');
  assert.equal(res.model, 'gpt-6.3-astra');
  assert.equal(res.reasoningEffort, 'ultra');
  assert.equal(res.queue, 'default');
  const rendered = dotDelegateTool.output.render({}, res)[0].text;
  assert.match(rendered, /\[dry_run\]/);
  assert.match(rendered, /GPT-6.3 Astra Ultra/);
});

test('dot_delegate submits job to MCP Events relay and completes via long-poll', async () => {
  let pollCount = 0;
  const seenAuth = [];
  const fakeFetch = async (url, init = {}) => {
    seenAuth.push(init.headers?.Authorization || '');
    if (url.endsWith('/api/status')) {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ ok: true, service: 'dsh-dot-bridge-mcp', version: '0.1.0', subscriptionCount: 1 });
        },
      };
    }
    if (url.endsWith('/api/jobs') && init.method === 'POST') {
      const body = JSON.parse(init.body);
      assert.equal(body.model, 'gpt-6.3-astra');
      assert.equal(body.reasoning_effort, 'ultra');
      assert.equal(body.queue, 'default');
      return {
        ok: true,
        status: 201,
        async text() {
          return JSON.stringify({
            ok: true,
            job: { id: 'job_test_001', status: 'pending', queue: 'default', task: body.task },
            deliveries: [{ subscriptionId: 'sub_1', accepted: true, status: 202 }],
          });
        },
      };
    }
    if (url.includes('/api/jobs/job_test_001?wait=1')) {
      pollCount += 1;
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            ok: true,
            job: {
              id: 'job_test_001',
              status: 'completed',
              result: 'MCP_RELAY_OK',
              actual_model: 'gpt-6.3-astra',
              actual_reasoning_effort: 'ultra',
            },
          });
        },
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const { dotDelegateTool, dotStatusTool } = createDotTools(
    { credentials: { async resolve(k) { return k === 'DOT_MCP_ADMIN_TOKEN' ? { value: 'tok-123', source: 'file' } : null; } } },
    { mcpRelayUrl: 'https://relay.example.com/dot-mcp', mcpQueue: 'default' },
    { fetchImpl: fakeFetch },
  );

  const st = await dotStatusTool.execute({ check_mcp: true }, {});
  assert.equal(st.mcpReachable, true);
  assert.equal(st.mcpSubscriptionCount, 1);
  assert.equal(st.version, '0.5.0');

  const res = await dotDelegateTool.execute({ task: 'Compute 1+1', model: 'gpt-6.3-astra', reasoning_effort: 'ultra' }, {});
  assert.equal(res.status, 'completed');
  assert.equal(res.taskId, 'job_test_001');
  assert.equal(res.content, 'MCP_RELAY_OK');
  assert.equal(res.actualModel, 'gpt-6.3-astra');
  assert.equal(pollCount, 1);
  assert.ok(seenAuth.every((h) => h === 'Bearer tok-123'));
});

test('dot_delegate truncates overly long output per maxOutputChars', async () => {
  const longText = 'A'.repeat(3500);
  const { dotDelegateTool } = createDotTools(
    { credentials: { async resolve() { return { value: 'tok-123', source: 'env' }; } } },
    { mcpRelayUrl: 'https://relay.example.com/dot-mcp', maxOutputChars: 2000 },
    {
      submitMcpJobImpl: async () => ({
        status: 'completed',
        jobId: 'job_long_1',
        content: longText,
        elapsedMs: 1200,
      }),
    },
  );
  const res = await dotDelegateTool.execute({ task: 'Long output' }, {});
  assert.equal(res.truncated, true);
  assert.match(res.content, /chars omitted by maxOutputChars=2000/);
});
