import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { Registry } from '../src/registry.mjs';
import { ThreadService } from '../src/service.mjs';
import createAdapter from '../conformance/adapter.mjs';

const fixture = new URL('../../conformance/dist/index.js', import.meta.url);
const harness = new URL('harness.js', fixture);

test('0.2.0 fixtures drive engine execution through thread RPCs', {
  skip: !existsSync(fixture) || !existsSync(harness) ? 'Build ../conformance to run its deterministic suite' : false,
}, async t => {
  const pkg = await import(fixture.href);
  const { runSuite } = await import(harness.href);
  const registry = new Registry([{ pkg, source: fixture.href }]);
  const services = new Map(), timers = new Map();
  t.after(() => { for (const timer of timers.values()) clearTimeout(timer); });
  function service(id) {
    if (!services.has(id)) services.set(id, new ThreadService({
      id, registry, checkpoint(doc) { JSON.stringify(doc); },
      rpc(target, method, input) { return service(target).request(method, input); },
      setAlarm(time) {
        clearTimeout(timers.get(id));
        if (time != null) timers.set(id, setTimeout(() => service(id).wake(), Math.max(0, time - Date.now())));
      },
    }));
    return services.get(id);
  }
  const adapter = createAdapter(id => ({
    create: input => service(id).request('create', input),
    send: input => service(id).request('send', input),
    endpoint: input => service(id).request('endpoint', input),
  }));
  const filter = [
    'runtime.steps.chained_results', 'provider.stream.multi_tool_calls', 'hooks.context.assembly_order',
    'tools.uses.declared_list', 'subagents.handlers.throw', 'runtime.stop.max_steps_tool_loop',
  ];
  const result = await runSuite(adapter, { filter, streamProfiles: ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6'], pollMs: 5, timeoutMs: 1500 });
  assert.deepEqual(new Set(result.instances.map(i => i.scenario)), new Set(filter));
  const failures = result.instances.flatMap(s => [...s.errors, ...s.checks.filter(c => c.status !== 'pass')]);
  assert.deepEqual(failures, []);
});
