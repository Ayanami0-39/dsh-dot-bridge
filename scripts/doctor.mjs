import { readFile } from 'node:fs/promises';
import { createDotTools } from '../index.js';

// Default to a credential-free, network-free bundle self-test.
const args = process.argv.slice(2);
if (args.length === 0) {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const tools = createDotTools({}, {}, { fetchImpl: async () => { throw new Error('Offline'); } });
  const sample = await tools.dotDelegateTool.execute({ task: 'fixture', dry_run: true });
  const skill = await readFile(new URL('../skills/dot-bridge/SKILL.md', import.meta.url), 'utf8');
  const names = Object.values(tools).map(t => t.name);
  if (sample.status !== 'dry_run' || !names.every(name => skill.includes(name))) throw new Error('Bundle self-test failed.');
  console.log(JSON.stringify({ version: manifest.version, node: process.version, tools: names, offline: true, dryRun: 'ok' }));
} else if (args.length === 1 && args[0] === '--relay') {
  const { dotStatusTool } = createDotTools({}, {
    mcpRelayUrl: process.env.DOT_MCP_RELAY_URL, mcpQueue: process.env.DOT_MCP_QUEUE || 'default',
    stateDir: process.env.DOT_MCP_STATE_DIR || '',
  });
  const result = await dotStatusTool.execute({});
  console.log(JSON.stringify(result, null, 2));
  if (!result.mcpCompatible || !result.mcpQueueSubscriptionCount || result.journalError) process.exitCode = 1;
} else {
  console.error('Usage: npm run doctor [-- --relay]');
  process.exitCode = 2;
}
