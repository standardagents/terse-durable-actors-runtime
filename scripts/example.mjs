import assert from 'node:assert/strict';
import { thread } from '../src/client.mjs';

const id = crypto.randomUUID();
const client = thread(id);
await client.create({ agent: 'standardagent-example/echo', ownerId: process.env.THREAD_OWNER ?? 'cli-user' });

for (const [index, content] of ['Hello from Terse', 'Do you remember this thread?'].entries()) {
  await client.send({ content });
  const expected = '[turn ' + (index + 1) + '] ' + content;
  const deadline = Date.now() + 45_000;
  let last;
  do {
    last = await client.read();
    if (last.error) throw new Error(last.error);
    if (last.messages.some(msg => msg.role === 'assistant' && msg.content === expected)) break;
    await new Promise(resolve => setTimeout(resolve, 200));
  } while (Date.now() < deadline);
  assert.ok(last.messages.some(msg => msg.role === 'assistant' && msg.content === expected),
    'No expected reply for ' + id + ': ' + JSON.stringify(last));
  console.log(expected);
}
console.log('Thread ' + id);
