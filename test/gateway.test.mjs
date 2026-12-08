import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createGateway } from '../src/gateway.mjs';

test('the HTTP boundary derives identity from its bearer and preserves endpoint payloads', async t => {
  const calls = [];
  const gateway = createGateway({ owner: 'example-credential' }, id => ({
    endpoint: async input => {
      calls.push({ id, ...input });
      return { status: 201, headers: [['content-type', 'application/octet-stream']], body: input.body ?? '' };
    },
  }));
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => new Promise(resolve => gateway.close(resolve)));
  const base = 'http://127.0.0.1:' + gateway.address().port;
  for (const [token, expected] of [['bogus', null], ['example-credential', { id: 'owner' }]]) {
    const res = await fetch(base + '/threads/demo/upload/a%20b?tag=x', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'x-user-id': 'impostor' },
      body: new Uint8Array([0, 128, 255]),
    });
    assert.equal(res.status, 201);
    assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [0, 128, 255]);
    assert.deepEqual(calls.at(-1).caller, expected);
    assert.equal(calls.at(-1).path, 'upload/a%20b?tag=x');
    assert.equal(calls.at(-1).id, 'demo');
  }
  assert.equal((await fetch(base + '/threads/')).status, 404);
  assert.equal(calls.length, 2);
});
