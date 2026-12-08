import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { Registry } from '../src/registry.mjs';
import { createState } from '../src/state.mjs';

const fixture = new URL('../../conformance/dist/index.js', import.meta.url);
const skip = existsSync(fixture) ? false : 'Build the sibling conformance package to run its 0.2.0 probes';

test('published-package storage probes exercise KV, messages, and the virtual filesystem', { skip }, async () => {
  const pkg = await import(fixture.href);
  const packageId = pkg.__meta.packageId;
  const registry = new Registry([{ pkg, source: fixture.href }]);
  const ctx = { registry, save() {}, doc: { id: 'storage', packageId, agentId: 'main', side: 'a', queue: [], messages: [] } };
  ctx.state = await createState(ctx);
  function fixtureName(kind, prefix) {
    const name = Object.keys(pkg[kind]).find(key => key.startsWith(prefix + '_'));
    assert.ok(name, 'Missing fixture ' + prefix);
    return name;
  }
  async function probeTool(prefix) {
    const name = fixtureName('tools', prefix);
    const tool = await pkg.tools[name]();
    assert.equal((await tool.execute(ctx.state, {})).status, 'success');
    return name;
  }
  function check(observations) {
    assert.ok(observations.length);
    assert.deepEqual(observations.filter(obs => !obs.ok), []);
  }
  async function endpoint(suffix) {
    const key = Object.keys(pkg.threadEndpoints).find(name => name.endsWith('/' + suffix + '.post'));
    assert.ok(key, 'Missing endpoint fixture ' + suffix);
    const handler = await pkg.threadEndpoints[key]();
    const response = await handler(new Request('https://test.invalid/storage', { method: 'POST', body: '{}' }), ctx.state, {});
    assert.equal(response.status, 200);
    check((await response.json()).obs);
  }

  await endpoint('msg/seed');
  await endpoint('msg/query');
  const write = await probeTool('kv_write');
  const hook = await pkg.hooks[fixtureName('hooks', 'kv_hook')]();
  await hook.execute(ctx.state, { function: { name: write } });
  await probeTool('kv_read');
  await endpoint('kv/check');
  await probeTool('fs_basic');
  await endpoint('fs/rest');
  // Rehydrate just like an actor activating from its persisted document.
  ctx.doc = JSON.parse(JSON.stringify(ctx.doc));
  ctx.state = await createState(ctx);
  await probeTool('kv_turn2');
  await probeTool('fs_turn2');
  await probeTool('fs_move');
  await probeTool('fs_search');
  await probeTool('fs_stream');
  check(await ctx.state.getValue('sact:obs'));
});
