import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { defineController, defineThreadEndpoint } from '@standardagents/spec';
import { dispatch } from '../src/endpoints.mjs';
import { Registry } from '../src/registry.mjs';

const auth = { caller: { id: 'owner', username: 'owner', role: 'user' }, threadAccess: true };

function context(pkg, state = {}) {
  return {
    registry: new Registry([{ pkg, source: 'npm' }]),
    doc: { id: 'thread', packageId: pkg.__meta.packageId },
    state, auth,
  };
}

test('dispatch uses the original request, an at-rest state, and the verified caller', async () => {
  let calls = 0;
  const req = new Request('https://example.test/threads/thread/item/a%20b?q=two', { method: 'POST', body: 'body' });
  const response = new Response('result', { status: 201, headers: { 'x-result': 'present' } });
  const ctx = context({
    __meta: { packageId: 'test', entryAgents: [] },
    threadEndpoints: {
      'item/[id].post': async () => defineThreadEndpoint(async (request, state, params, identity) => {
        calls++;
        assert.equal(request, req);
        assert.equal(await request.text(), 'body');
        assert.equal(state.execution, null);
        assert.equal(state.threadId, 'thread');
        assert.deepEqual({ ...params }, { id: 'a b' });
        assert.deepEqual(identity, auth);
        return response;
      }),
    },
  }, { threadId: 'thread', execution: { side: 'a' } });
  ctx.auth = { caller: { ...auth.caller, token: 'private' }, threadAccess: false };
  assert.equal((await dispatch(ctx, req, 'item/a%20b')).status, 403);
  ctx.auth.threadAccess = true;
  assert.equal(await dispatch(ctx, req, 'item/a%20b?q=two'), response);
  assert.equal(calls, 1);
  assert.deepEqual(ctx.state.execution, { side: 'a' });
});

test('directory index outranks an empty catch-all and routes controllers with their declared access', async () => {
  const publicController = route => defineController(({ params }) => ({ route, params }), { access: 'public' });
  const ctx = context({
    __meta: { packageId: 'test', entryAgents: [] },
    threadEndpoints: {
      'dir/[*]': async () => publicController('catch'),
      'dir/index': async () => publicController('index'),
    },
  });
  delete ctx.auth;
  const get = path => dispatch(ctx, new Request('https://example.test/' + path), path);
  assert.deepEqual(await (await get('dir')).json(), { route: 'index', params: {} });
  assert.deepEqual(await (await get('dir/one/two')).json(), { route: 'catch', params: { '*': 'one/two' } });
  assert.equal((await get('dir/%zz')).status, 400);
  const missing = await get('none');
  assert.equal(missing.status, 404);
  assert.equal(typeof (await missing.json()).error.message, 'string');
  ctx.doc = {};
  assert.equal((await get('dir')).status, 400);
  ctx.doc = null;
  assert.equal((await get('dir')).status, 404);
});

const suite = new URL('../../conformance/dist/', import.meta.url);
test('published fixture drive steps for routing and access', {
  skip: !existsSync(new URL('index.js', suite)) || !existsSync(new URL('harness.js', suite)),
}, async t => {
  const pkg = await import(new URL('index.js', suite));
  const { listInstances } = await import(new URL('harness.js', suite));
  const instances = listInstances({ filter: ['endpoints.routing.', 'endpoints.access.levels'] });
  assert.ok(instances.length >= 7);
  for (const { instance } of instances) {
    await t.test(instance.scenario.id, async () => {
      const values = new Map();
      const ctx = context(pkg, {
        getValue: async key => values.get(key) ?? null,
        setValue: async (key, value) => values.set(key, value),
      });
      const checks = new Set();
      for (const step of instance.scenario.drive) {
        assert.equal(step.op, 'endpoint');
        const path = step.path.replaceAll('{code}', instance.code);
        ctx.auth = step.auth === 'none' ? undefined : auth;
        const req = new Request('https://example.test/threads/thread/' + path, {
          method: step.method, body: step.body === undefined ? undefined : JSON.stringify(step.body),
        });
        const response = await dispatch(ctx, req, path);
        const text = await response.text();
        const body = JSON.parse(text);
        for (const check of step.expect({ status: response.status, text, body })) {
          assert.ok(check.ok, check.id + ' ' + (check.detail ?? ''));
          checks.add(check.id);
        }
      }
      await instance.scenario.audit?.(ctx.state, {
        eq: (_state, id, actual, expected) => { assert.deepEqual(actual, expected, id); checks.add(id); },
      });
      assert.deepEqual([...checks].sort(), Object.keys(instance.scenario.checks).sort());
    });
  }
});
