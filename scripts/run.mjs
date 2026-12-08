import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { thread } from '../src/client.mjs';

const { values, positionals: [agent, content] } = parseArgs({
  allowPositionals: true,
  options: { thread: { type: 'string' }, list: { type: 'boolean' } },
});

if (values.list) {
  console.log((await thread('catalog').entries()).join('\n'));
} else if (!agent || !content) {
  console.error('Usage: terse-agents run [--thread ID] PACKAGE/AGENT "message"\n       terse-agents run --list');
  process.exitCode = 2;
} else {
  const id = values.thread ?? crypto.randomUUID();
  const actor = thread(id);
  await actor.create({ agent, ownerId: process.env.THREAD_OWNER ?? 'cli-user' });
  console.error('Thread ' + id);
  const start = (await actor.read()).messages.length;
  await actor.send({ content });
  let snapshot;
  do {
    await delay(200);
    snapshot = await actor.read();
  } while (snapshot.pending || snapshot.running || snapshot.status?.state === 'running');
  // The last execution error remains in the audit record after a later success.
  if (snapshot.status?.state === 'failed' || typeof snapshot.error === 'string') {
    throw new Error(JSON.stringify(snapshot.error ?? snapshot.status));
  }
  for (const message of snapshot.messages.slice(start)) {
    if (message.role === 'assistant' && !message.silent && message.content) console.log(message.content);
  }
}
