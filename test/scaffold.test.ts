import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../dist/terse-agents.js', import.meta.url));

test('init creates a portable private host with the actor declarations the Terse compiler needs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'terse-agents-init-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const host = join(root, 'my-actors');
  await run(process.execPath, [cli, 'init', host]);
  const manifest = JSON.parse(await readFile(join(host, 'package.json'), 'utf8'));
  const dependency = manifest.dependencies['@standardagents/terse-durable-actors-runtime'];
  assert.match(dependency, /^file:vendor\/[\w.-]+\.tgz$/);
  const archive = join(host, dependency.slice(5));
  const {stdout:files} = await run('tar', ['-tzf', archive]);
  assert.ok(files.split('\n').includes('package/types/runtime.d.ts'));
  assert.match(await readFile(join(host, 'src/actor.ts'), 'utf8'), /@standardagents\/terse-durable-actors-runtime\/runtime/);
  await assert.rejects(run(process.execPath, [cli, 'init', host]), /EEXIST/);
});
