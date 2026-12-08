#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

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
  // A portable host can install the private runtime in a remote build without a GitHub credential.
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

try {
  if (command === 'init' && args.length === 1) await init(args[0]);
  else if (command === 'discover' && !args.length) await import('../scripts/discover.mjs');
  else if (command === 'run') {
    process.argv.splice(2, 1);
    await import('../scripts/run.mjs');
  } else if (command === '--version') console.log(manifest.version);
  else if (!command || command === '--help') console.log(usage);
  else throw new Error(usage);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
