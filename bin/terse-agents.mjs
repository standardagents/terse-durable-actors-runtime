#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const root = new URL('../', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
const [command, ...args] = process.argv.slice(2);
const usage = [
  'terse-agents init DIRECTORY                   Create a new actor project',
  'terse-agents discover                         Discover installed and local packed agents',
  'terse-agents run --list                       List entries on the running actor server',
  'terse-agents run [--thread ID] PACKAGE/AGENT "message"',
].join('\n');

async function init(directory) {
  const target = resolve(directory);
  // Require a new directory so existing actor definitions and config are never overwritten.
  await mkdir(target);
  await mkdir(join(target, 'src'));
  const actor = await readFile(new URL('src/actor.ts', root), 'utf8');
  await writeFile(join(target, 'src/actor.ts'), actor.replace("'./runtime.mjs'", JSON.stringify(manifest.name + '/runtime')));
  const example = 'agents/packed/standardagent-example';
  await cp(new URL(example, root), join(target, example), { recursive: true });
  await cp(new URL('tsconfig.json', root), join(target, 'tsconfig.json'));
  // Bundle the selected runtime so a remote build installs the same version.
  const vendor = join(target, 'vendor');
  await mkdir(vendor);
  const archiveName = execFileSync('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', vendor], {
    cwd: fileURLToPath(root), encoding: 'utf8',
  }).trim();
  const { bun, 'terse-cli': cli, typescript, '@types/node': nodeTypes } = manifest.devDependencies;
  await writeFile(join(target, 'package.json'), JSON.stringify({
    name: 'standard-agent-host', private: true, type: 'module',
    scripts: { discover: 'terse-agents discover', dev: 'terse-agents discover && terse actor dev',
      agent: 'terse-agents run', deploy: 'terse-agents discover && terse deploy' },
    dependencies: { [manifest.name]: 'file:vendor/' + archiveName, ...manifest.dependencies },
    devDependencies: { bun, 'terse-cli': cli, typescript, '@types/node': nodeTypes },
    allowScripts: manifest.allowScripts,
  }, null, 2) + '\n');
  await writeFile(join(target, '.gitignore'), 'node_modules/\n.env\n.env.*\n.durable-actors/\n.terse/\n');
  console.log('Created ' + target + '\nRun npm install and npm run dev there. In another terminal, use npm run agent -- --list.');
}

async function run(args) {
  const { values, positionals: [agent, content] } = parseArgs({
    args,
    allowPositionals: true,
    options: { thread: { type: 'string' }, list: { type: 'boolean' } },
  });

  const { thread } = await import('../src/client.mjs');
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
}

try {
  if (command === 'init' && args.length === 1) await init(args[0]);
  else if (command === 'discover' && !args.length) await import('../scripts/discover.mjs');
  else if (command === 'run') await run(args);
  else if (command === '--version') console.log(manifest.version);
  else if (!command || command === '--help') console.log(usage);
  else throw new Error(usage);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
