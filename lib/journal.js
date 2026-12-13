import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { jobStates, validJobId, validOperationId } from './mcp-relay.js';

// Independent files avoid read-modify-write races between concurrent operations.
// A crash after recording intent but before saving the receipt leaves a usable
// operation UUID. History is advisory; only the relay decides remote state.
export function journalFor(base, stateDir) {
  const root = stateDir || join(homedir(), '.dsh-dot-bridge', 'operations');
  const dir = join(root, createHash('sha256').update(base).digest('hex'));

  async function put(operationId, job) {
    if (!isAbsolute(dir) || !validOperationId(operationId)) throw new Error('Invalid recovery settings.');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${operationId}.json`);
    const record = { ts: new Date().toISOString(), operationId, status: 'unconfirmed' };
    if (!job) {
      // Never replace an existing receipt with a new intent on retry or 409.
      try {
        await writeFile(file, JSON.stringify(record), { mode: 0o600, flag: 'wx', flush: true });
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        if (JSON.parse(await readFile(file, 'utf8')).operationId !== operationId) throw err;
      }
      return;
    }
    const tmp = join(dir, `${randomUUID()}.tmp`);
    await writeFile(tmp, JSON.stringify({ ...record, jobId: job.id, status: job.status }), {
      flag: 'wx', mode: 0o600, flush: true,
    });
    await rename(tmp, file);
  }

  async function recent() {
    if (!isAbsolute(dir)) throw new Error('Invalid recovery directory.');
    let files;
    try { files = await readdir(dir); } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    const rows = [];
    for (const file of files) {
      if (!file.endsWith('.json') || !validOperationId(file.slice(0, -5))) continue;
      let row;
      try { row = JSON.parse(await readFile(join(dir, file), 'utf8')); }
      catch { continue; } // A torn write must not hide other operations.
      if (typeof row?.ts !== 'string' || !validOperationId(row.operationId)) continue;
      const { ts, operationId, jobId, status } = row;
      if (file !== `${operationId}.json` || !Number.isFinite(Date.parse(ts))) continue;
      if (status !== 'unconfirmed' && !(validJobId(jobId) && jobStates.includes(status))) continue;
      rows.push({ ts: new Date(ts).toISOString(), operationId, status, ...(validJobId(jobId) && { jobId }) });
    }
    return rows.sort((a, b) => b.ts.localeCompare(a.ts)).slice(0, 10);
  }
  return { put, recent };
}
