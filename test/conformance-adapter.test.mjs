import assert from 'node:assert/strict';
import test from 'node:test';
import createAdapter from '../conformance/adapter.mjs';

test('SACT adapter addresses the created actor and preserves endpoint bytes, identity and URL', async () => {
  const calls = [];
  const payload = Buffer.from([0, 255, 127]);
  const adapter = createAdapter(id => ({
    create: async options => { calls.push(options); return { threadId: id }; },
    send: async input => { calls.push({ id, input }); },
    endpoint: async input => {
      calls.push({ id, input });
      return { headers: [['content-type', 'application/octet-stream']], status: 201, body: payload.toString('base64') };
    },
  }));
  const { threadId } = await adapter.createThread({ agent: 'entry', packageId: '@scope/pkg' });
  const [created] = calls;
  assert.equal(created.packageId, '@scope/pkg');
  assert.equal(created.agent, 'entry');
  let nextOwner;
  await createAdapter(() => ({
    create: async options => { nextOwner = options.ownerId; },
  })).createThread({ agent: 'entry', packageId: '@scope/pkg' });
  assert.equal(nextOwner, created.ownerId);
  const message = { content: 'hello', attachments: [] };
  await adapter.sendMessage(threadId, message);
  assert.deepEqual(calls.at(-1), { id: threadId, input: message });
  const result = await adapter.fetchThreadEndpoint(threadId, 'api/echo?q=value', { method: 'POST', body: { x: 1 }, auth: 'default' });
  const { id, input } = calls.at(-1);
  assert.equal(id, threadId);
  assert.deepEqual(input.caller, { id: created.ownerId });
  assert.equal(input.path, 'api/echo?q=value');
  assert.deepEqual(JSON.parse(Buffer.from(input.body, 'base64').toString()), { x: 1 });
  assert.equal(result.status, 201);
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), payload);
  await adapter.fetchThreadEndpoint(threadId, '../missing/api/read', { method: 'GET', auth: 'none' });
  assert.equal(calls.at(-1).id, 'missing');
  assert.equal(calls.at(-1).input.caller, null);
});
