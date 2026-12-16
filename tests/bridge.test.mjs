import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { apply, createDotTools } from '../index.js';
import {directory,threadPage,selectThread} from '../lib/threads.js';
import { normalizeModelSelection } from '../lib/prompt.js';
import { compatible, normalizeRelayUrl, validOperationId, waitForJob } from '../lib/mcp-relay.js';

const base = 'https://relay.invalid/private-prefix';
const token = 'fake-sensitive-token';
const key = '04cf03b7-19ac-4e11-bfb1-61b05ad0173a';
const job = { id: 'job_test_001', status: 'pending' };
const receipt = { ok: true, job, replayed: false, queuedDeliveries: 1 };
const status = {
  ok: true, service: 'dsh-dot-mcp-server', version: '0.2.0', subscriptionCount: 2,
  subscriptions: [{ arguments: { queue: 'default' }, url: base }, { arguments: { queue: 'other' } }],
  outbox: { sent: 1, pending: 0 }, recentJobs: [{ ...job, task: 'private-task', result: token }],
};
const response = (data, code = 200) => Response.json(data, { status: code });
const noLeak = value => assert.doesNotMatch(JSON.stringify(value), /private-prefix|fake-sensitive-token|relay\.invalid|private-task/);

test('read-only directory, archive filtering, duplicate names, stable selection and name binding',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const root=await mkdtemp(join(resolve('tests'),'fixture-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const cache=join(root,'snapshot.json');
  const db=new DatabaseSync(join(root,'state_5.sqlite'));
  db.exec('CREATE TABLE threads(id,title,name,source,updated_at,archived)');
  db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?)').run(key,'not shown','项目 A','vscode',500,0);
  db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?)').run('33333333-3333-4333-8333-333333333333','old','old','vscode',300,1);
  db.close();
  await writeFile(cache,JSON.stringify({device:'workstation',threads:[{id:'22222222-2222-4222-8222-222222222222',title:'项目 A',updatedAt:200}]}));
  const read=device=>directory(device,{host:'workstation',home:root,cache});
  await assert.rejects(read('other'));
  const rows=await read('workstation');
  assert.equal(rows.length,2);
  assert.equal(threadPage(rows,{query:'项目',limit:1}).nextOffset,1);
  assert.throws(()=>selectThread(rows,{thread_name:'项目 A'}),/Ambiguous/);
  assert.throws(()=>selectThread(rows,{thread_name:'改名',selection:rows[0].selection}));
  assert.equal(selectThread(rows,{thread_name:'项目 A',selection:rows[0].selection}),key);
  const calls=[];
  const p=createDotTools({credentials:{resolve:()=>({value:token})}},{mcpRelayUrl:base},{
    directory:read,checkMcpRelayImpl:async()=>({...status,hybridTeams:true}),
    fetchImpl:async(url,init)=>{calls.push(JSON.parse(init.body));return response({ok:true,teams:[]})}
  });
  const list=await p.dotThreadsTool.execute({device:'workstation'});
  assert.ok(!list.content.includes(key)&&!list.content.includes('not shown'));
  const args={team:'demo',agent:'a',device:'workstation',thread_name:'项目 A',confirm:true};
  await assert.rejects(p.dotAttachTool.execute(args),/Ambiguous/);
  assert.equal(calls.length,0);
  assert.equal((await p.dotAttachTool.execute({...args,selection:rows[0].selection})).status,'attached');
  assert.equal(calls[0].thread_id,key);
  assert.ok(!JSON.stringify(calls).includes('项目'));
});

test('hybrid writes require server capability and explicit local targets', async t=>{
  const f=await fixture(t,()=>assert.fail('unexpected write'));
  const args={team:'demo',agents:[{name:'test',environment:'local',device:'Computer',task:'test'}]};
  const preview=await f.dotSpawnTool.execute({...args,dry_run:true});
  assert.equal(preview.model,'gpt-6.3-astra');
  assert.equal(preview.reasoningEffort,'xhigh');
  assert.equal(f.calls.length,0);
  assert.equal((await f.dotSpawnTool.execute(args)).status,'not_submitted');
  assert.deepEqual(f.calls.map(c=>c.path),['/api/status']);
  await assert.rejects(f.dotFollowupTool.execute({team:'demo',tasks:[{agent:'test',task:'next',device:'other'}]}));
  await assert.rejects(f.dotAttachTool.execute({team:'demo',agent:'test',device:'Computer',confirm:true,thread_id:'invalid'}));
});

async function fixture(t, handler, options = {}) {
  const root = resolve('tests');
  const stateDir = await mkdtemp(join(root, 'fixture-'));
  t.after(async () => {
    assert.equal(dirname(stateDir), root);
    assert.ok(stateDir.startsWith(join(root, 'fixture-')));
    await rm(stateDir, { recursive: true });
  });
  const calls = [];
  const fetchImpl = async (url, init) => {
    const path = url.slice(base.length);
    calls.push({ path, url, ...init });
    if (path === '/api/status' && options.status !== false) return response(options.status ?? status);
    return handler(path, init, stateDir);
  };
  const ctx = { credentials: { async resolve() { return { value: token, source: base }; } } };
  const tools = () => createDotTools(ctx, { mcpRelayUrl: base, ...options.config }, { fetchImpl, stateDir: options.stateDir ?? stateDir });
  return { ...tools(), tools, calls, stateDir };
}

async function journalText(dir) {
  const [folder] = await readdir(dir);
  const [file] = await readdir(join(dir, folder));
  return readFile(join(dir, folder, file), 'utf8');
}

test('model aliases, auto, custom, unknown model and URL validation', () => {
  assert.equal(normalizeModelSelection({ model: 'astra-persistent' }).reasoningEffort, 'persistent');
  assert.equal(normalizeModelSelection({ model: 'fast', customAliases: { fast: 'gpt-6.2' } }).model, 'gpt-6.2');
  assert.equal(normalizeModelSelection({ model: 'auto' }).reasoningEffort, 'auto');
  assert.equal(normalizeModelSelection({ model: 'custom' }).model, 'custom');
  assert.equal(normalizeRelayUrl(` ${base}/// `), base);
  assert.equal(normalizeRelayUrl('http://localhost:1234'), 'http://localhost:1234');
  for (const url of ['http://remote.invalid', 'https://user:pass@remote.invalid', `${base}?key=123`, `${base}#x`]) assert.equal(normalizeRelayUrl(url), '');
  assert.equal(compatible('0.11.0'), true);
  assert.equal(compatible('1.0.0'), true);
});

test('offline dry run generates reusable UUID; no credential read, request, journal or task echo', async () => {
  let touched = false;
  const fail = () => { touched = true; throw Error(); };
  const { dotDelegateTool: tool } = createDotTools({ credentials: { resolve: fail } }, { mcpRelayUrl: base }, { fetchImpl: fail });
  const out = await tool.execute({ task: 'private-task', dry_run: true, model: 'astra-ultra' });
  assert.equal(out.status, 'dry_run');
  assert.ok(validOperationId(out.operationId));
  assert.equal(out.model, 'gpt-6.3-astra');
  assert.equal(touched, false);
  noLeak([out, tool.output.render({}, out)]);
});

test('Bearer, preflight, persisted UUID before POST, v0.2 body, async receipt, long-poll and model labels', async t => {
  let intent;
  const { dotDelegateTool: tool, calls, stateDir } = await fixture(t, async (path, init, dir) => {
    if (path === '/api/jobs') {
      intent = await journalText(dir);
      return response(receipt, 201);
    }
    return response({ ok: true, job: { ...job, status: 'completed', result: 'OK', actual_model: 'other', actual_reasoning_effort: 'low' } });
  });
  const out = await tool.execute({ task: 'private-task', model: 'astra-ultra' });
  assert.equal(out.status, 'completed');
  assert.equal(out.taskId, job.id);
  assert.equal(out.jobId, job.id);
  assert.equal(out.queuedDeliveries, 1);
  assert.equal(out.replayed, false);
  assert.equal(out.content, 'OK');
  assert.equal(out.reportedModel, 'other');
  assert.equal(out.reportedReasoningEffort, 'low');
  assert.equal(out.model, 'gpt-6.3-astra');
  assert.equal(out.warning, undefined);
  assert.deepEqual(calls.map(c => c.path), ['/api/status', '/api/jobs', `/api/jobs/${job.id}?wait=1&timeout=55`]);
  assert.ok(calls.every(c => c.url.startsWith(base) && c.headers.Authorization === `Bearer ${token}` && c.redirect === 'error'));
  assert.equal(calls[1].method, 'POST');
  assert.equal(calls[1].headers['Idempotency-Key'], out.operationId);
  assert.deepEqual(JSON.parse(calls[1].body), { task: 'private-task', queue: 'default', model: 'gpt-6.3-astra', reasoning_effort: 'ultra', mode: 'subagent', read_only: true, metadata: { source: 'dsh-dot-bridge' } });
  assert.equal(JSON.parse(intent).operationId, out.operationId);
  const saved = await journalText(stateDir);
  assert.equal(JSON.parse(saved).status, 'completed');
  const rendered = tool.output.render({}, out)[0].text;
  assert.ok(rendered.includes(job.id) && rendered.includes(out.operationId) && rendered.includes('self-reported'));
  noLeak([intent, saved, out, rendered]);
});

test('0.1, absent/malformed versions, unhealthy status and prerelease block all writes', async t => {
  for (const bad of [{ ok: false, version: '1.0' }, ...['0.1.9', undefined, '0.2.0-rc.1', '0.2.0oops'].map(version => ({ ok: true, version }))]) {
    const f = await fixture(t, null, { status: bad });
    assert.equal((await f.dotDelegateTool.execute({ task: 'x' })).status, 'not_submitted');
    assert.equal((await f.dotCancelTool.execute({ job_id: job.id, confirm: true })).status, 'cancel_not_sent');
    assert.ok(f.calls.every(c => c.method === 'GET'));
    assert.deepEqual(await readdir(f.stateDir), []);
  }
});

test('status reports compatibility, per-queue subscription and outbox counts only', async t => {
  const f = await fixture(t);
  const tool = f.dotStatusTool;
  const out = await tool.execute({});
  assert.equal(out.version, '0.11.0');
  assert.equal(out.mcpCompatible, true);
  assert.equal(out.mcpSubscriptionCount, 2);
  assert.equal(out.mcpQueueSubscriptionCount, 1);
  assert.deepEqual(out.mcpOutbox, status.outbox);
  assert.equal((await tool.execute({ queue: 'missing' })).mcpQueueSubscriptionCount, 0);
  noLeak([out, tool.output.render({}, out)]);
  const local = await tool.execute({ check_mcp: false });
  assert.equal(local.mcpReachable, undefined);
  assert.equal(f.calls.length, 2);
});

test('lost receipt: restart finds intent, recover by operation without POST, replay original key, reject conflict', async t => {
  let sent = 0;
  const f = await fixture(t, path => {
    if (path === `/api/operations/${key}`) return response({ ok: true, job });
    if (++sent === 1) throw Error(base + token);
    if (sent === 2) return response({ ...receipt, replayed: true, queuedDeliveries: 0 });
    return response({ error: token }, 409);
  });
  const args = { task: 'x', operation_id: key, wait: false };
  const first = await f.dotDelegateTool.execute(args);
  assert.equal(first.status, 'submission_unknown');
  assert.equal(first.operationId, key);
  const restart = f.tools();
  const recent = (await restart.dotStatusTool.execute({ check_mcp: false })).recentRuns[0];
  assert.equal(recent.status, 'unconfirmed');
  assert.equal(recent.operationId, key);
  const lookup = await restart.dotJobTool.execute({ operation_id: key });
  assert.equal(lookup.jobId, job.id);
  assert.equal(sent, 1);
  const second = await restart.dotDelegateTool.execute(args);
  assert.equal(second.replayed, true);
  assert.match(second.warning, /No delivery queued/);
  const conflict = await f.dotDelegateTool.execute({ ...args, task: 'edited' });
  assert.equal(conflict.status, 'conflict');
  assert.ok(f.calls.filter(c => c.method === 'POST').every(c => c.headers['Idempotency-Key'] === key));
  assert.equal(JSON.parse(await journalText(f.stateDir)).jobId, job.id);
  noLeak([first, second, lookup, conflict]);
});

test('malformed submission or mismatched job id is not treated as success', async t => {
  const f = await fixture(t, () => response({ ok: true, job }));
  assert.equal((await f.dotDelegateTool.execute({ task: 'x' })).status, 'submission_unknown');
  assert.equal((await f.dotJobTool.execute({ job_id: 'different' })).status, 'lookup_error');
});

test('poll interruption preserves claimed status and IDs without cancel', async t => {
  const ac = new AbortController();
  const f = await fixture(t, path => {
    if (path === '/api/jobs') return response({ ...receipt, job: { ...job, status: 'claimed' } });
    ac.abort();
    throw Error(token);
  });
  const out = await f.dotDelegateTool.execute({ task: 'x' }, { signal: ac.signal });
  assert.equal(out.status, 'stopped_waiting');
  assert.equal(out.remoteStatus, 'claimed');
  assert.equal(out.jobId, job.id);
  assert.equal(f.calls.filter(c => c.method === 'POST').length, 1);
  noLeak(out);
});

test('elapsed local deadline and failed poll remain distinguishable from remote cancellation', async t => {
  assert.equal((await waitForJob({}, job, 0)).stopped, 'timed_out');
  const f = await fixture(t, path => path.includes('?') ? response({ error: token }, 503) : response({ ok: true, job }));
  const out = await f.dotJobTool.execute({ job_id: job.id, wait: true });
  assert.equal(out.status, 'wait_error');
  assert.equal(out.remoteStatus, 'pending');
  assert.ok(f.calls.every(c => c.method === 'GET'));
  noLeak(out);
});

test('cancel requires explicit confirmation, only returns cancelled if confirmed by relay', async t => {
  let n = 0;
  const f = await fixture(t, () => n++ === 0 ? response({ ok: true, job: { ...job, status: 'cancelled' } }) : response({}, 500));
  const args = { job_id: job.id, confirm: true };
  await assert.rejects(f.dotCancelTool.execute({ job_id: job.id }));
  assert.equal(f.calls.length, 0);
  assert.equal((await f.dotCancelTool.execute(args)).status, 'cancelled');
  assert.equal(f.calls[1].path, `/api/jobs/${job.id}/cancel`);
  assert.equal(f.calls[1].method, 'POST');
  assert.equal((await f.dotCancelTool.execute(args)).status, 'cancel_unknown');
});

test('invalid parameters fail before network, including traversal-like IDs', async t => {
  const f = await fixture(t);
  await assert.rejects(f.dotDelegateTool.execute({ task: 'x', operation_id: 'invalid' }));
  await assert.rejects(f.dotDelegateTool.execute({ task: 'x', timeout_seconds: 0 }));
  await assert.rejects(f.dotJobTool.execute({ operation_id: key, job_id: 'job' }));
  await assert.rejects(f.dotJobTool.execute({ job_id: '../x' }));
  assert.equal(f.calls.length, 0);
});

test('pending with zero queued deliveries returns immediately; damaged journal row is isolated', async t => {
  const f = await fixture(t, () => response({ ...receipt, queuedDeliveries: 0 }));
  const out = await f.dotDelegateTool.execute({ task: 'x' });
  assert.equal(out.status, 'pending');
  assert.match(out.warning, /No delivery queued/);
  assert.equal(f.calls.length, 2);
  const [folder] = await readdir(f.stateDir);
  await writeFile(join(f.stateDir, folder, `${key}.json`), '{');
  const recent = await f.tools().dotStatusTool.execute({ check_mcp: false });
  assert.equal(recent.recentRuns[0].operationId, out.operationId);
});

test('a failed recovery journal blocks submission', async t => {
  const f = await fixture(t, null, { stateDir: 'relative' });
  assert.equal((await f.dotDelegateTool.execute({ task: 'x' })).status, 'not_submitted');
  assert.equal(f.calls.length, 1);
});

test('failed, cancelled and completed stop polling; redact and truncate canonical values and render', async t => {
  for (const state of ['failed', 'cancelled', 'completed']) {
    const f = await fixture(t, () => response({ ...receipt, queuedDeliveries: 0, job: { ...job, status: state,
      result: `${base} ${token} ${'A'.repeat(3000)} private-prefix`, notes: `Bearer ${token}`, actual_model: token } }),
    { config: { maxOutputChars: 2000 } });
    const out = await f.dotDelegateTool.execute({ task: 'x' });
    assert.equal(out.status, state);
    assert.equal(out.truncated, true);
    assert.ok(out.content.length <= 2000);
    assert.equal(f.calls.length, 2);
    assert.equal(out.warning, undefined);
    noLeak([out, f.dotDelegateTool.output.render({}, out)]);
  }
});

test('a relay URL without its private prefix stays redacted in results and rendering', async t => {
  const f = await fixture(t, () => response({ ok: true, job: { ...job, status: 'completed', result: `${new URL(base).origin}/health OK` } }));
  const tool = f.dotJobTool;
  const out = await tool.execute({ job_id: job.id });
  assert.equal(out.content, '[redacted]/health OK');
  noLeak([out, tool.output.render({}, out)]);
});

test('HTTP error text, invalid JSON, network exceptions and subscription data do not leak', async t => {
  for (const handler of [() => response({ error: base + token }, 401), () => new Response(base), () => { throw Error(base); }]) {
    const f = await fixture(t, handler, { status: false });
    const out = await f.dotStatusTool.execute({});
    assert.equal(out.mcpReachable, false);
    noLeak([out, f.dotStatusTool.output.render({}, out)]);
  }
});

test('DSH Host registers all tools, optional skill and owned disposers', () => {
  const names = [], disposers = [];
  const effect = fn => disposers.push(fn());
  const register = item => { names.push(item.name); return () => names.pop(); };
  apply({ effect, tools: { register }, inject: (deps, fn) => {
    assert.deepEqual(deps, ['skills']);
    fn({ effect, skills: { register(skill) { assert.match(skill.content, /dot_cancel/); return register(skill); } } });
  } });
  assert.deepEqual(names, ['dot_delegate', 'dot_status', 'dot_job', 'dot_cancel', 'dot_spawn', 'dot_followup', 'dot_list', 'dot_close', 'dot_attach', 'dot_threads', 'dot_restore', 'dot-bridge']);
  disposers.reverse().forEach(fn => fn());
  assert.equal(names.length, 0);
});

test('desktop snapshot rejects missing pages and preserves confirmed archive markers',async t=>{
  const {sync}=await import('../scripts/sync-threads.mjs');
  const dir=await mkdtemp(join(resolve('tests'),'fixture-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'cache.json');
  const save=(active,archived=[])=>sync({complete:true,device:'PC',active,archived},path,'PC');
  const record={id:key,title:'title',updatedAt:123};
  save([record]);
  assert.throws(()=>save([]));
  assert.deepEqual(JSON.parse(await readFile(path)).threads,[record]);
  assert.equal(save([],[key]).archived,1);
  assert.equal(save([]).archived,1);
  assert.equal(save([record]).archived,0);
});
