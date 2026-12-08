import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import * as example from '../agents/packed/standardagent-example/index';
import { Registry } from '../src/registry';

const script = fileURLToPath(new URL('../dist/discover.js', import.meta.url));
const suite = new URL('../../conformance/', import.meta.url);

test('discovery emits repeatable static ESM imports for marked local and installed packages', async t => {
  const root = await mkdtemp(join(tmpdir(), 'terse-package-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  for (const [path, marked] of [
    ['agents/packed/local agent', true],
    ['node_modules/@scope/packed', true],
    ['node_modules/unscoped', true],
    ['node_modules/ordinary', false],
  ]) {
    const dir = join(root, path);
    await mkdir(dir, { recursive: true });
    const name = path.startsWith('node_modules/') ? path.slice(13) : 'standardagent-example';
    const manifest = {
      name, type: 'module', exports: { '.': { import: './entry.js' } }, keywords: ['standardagent'],
      ...(marked ? { standardagent: { entryAgents: [] } } : {}),
    };
    await writeFile(join(dir, 'package.json'), JSON.stringify(manifest));
    await writeFile(join(dir, 'entry.js'), 'export const __meta = ' + JSON.stringify({ packageId: name, entryAgents: [] }));
  }
  const generated = join(root, 'src/packages.generated.ts');
  await promisify(execFile)(process.execPath, [script], { cwd: root });
  const first = await readFile(generated, 'utf8');
  assert.doesNotMatch(first, /import\(/);
  await promisify(execFile)(process.execPath, [script], { cwd: root });
  assert.equal(await readFile(generated, 'utf8'), first);
  const { default: discovered } = await import(pathToFileURL(generated));
  assert.deepEqual(discovered.map(({ pkg, source }) => [pkg.__meta.packageId, source]), [
    ['@scope/packed', 'npm'], ['unscoped', 'npm'], ['standardagent-example', 'local'],
  ]);
});

test('registry isolates definition kinds and signatures, including scoped package IDs', async () => {
  let loads = 0;
  const definition = Object.freeze({ name: 'helper' });
  const pkg = {
    __meta: { packageId: '@company/service', version: '1.2.3', packedAt: 100, entryAgents: ['echo'] },
    agents: { echo: async () => ({ name: 'echo' }), helper: async () => { loads++; return definition; } },
    handlers: { counted_echo: async () => ({ description: 'Other package handler' }) },
  };
  const registry = new Registry([{ pkg, source: 'npm' }, { pkg: example, source: 'local' }]);
  assert.deepEqual(registry.list(), ['@company/service/echo', 'standardagent-example/echo']);
  assert.equal(registry.packageId('@company/service/echo'), '@company/service');
  assert.equal(registry.packageId('@company/name'), undefined);
  assert.equal(registry.packageId('standardagent-example/echo'), 'standardagent-example');
  assert.deepEqual(registry.names('agents', '@company/service'), ['echo', 'helper', 'standardagent-example/echo']);
  assert.equal((await registry.get('agents', 'standardagent-example/echo', '@company/service')).name, 'echo');
  for (const [kind, name, caller] of [
    ['agents', 'echo'], ['agents', '@company/service/helper'], ['agents', 'helper', 'standardagent-example'],
    ['handlers', '@company/service/counted_echo', 'standardagent-example'], ['agents', 'toString', '@company/service'],
    ['agents', '__proto__', '@company/service'], ['constructor', 'echo', '@company/service'],
  ]) assert.equal(await registry.get(kind, name, caller), undefined);
  assert.equal(loads, 0);
  const internal = await registry.get('agents', 'helper', '@company/service');
  assert.equal(loads, 1);
  assert.equal(internal.name, 'helper');
  assert.deepEqual(internal.__package, { packageId: '@company/service', version: '1.2.3', source: 'npm', packedAt: 100 });
  assert.equal(definition.__package, undefined);
});

test('echo resumes its turn count from JSON state and isolates a new thread', async () => {
  const registry = new Registry([{ pkg: example, source: 'local' }]);
  const agent = await registry.get('agents', 'standardagent-example/echo');
  assert.deepEqual(agent.sideB, { human: true });
  const handler = await registry.get('handlers', agent.sideA.handler, agent.__package.packageId);
  async function turn(checkpoint, content) {
    const doc = JSON.parse(checkpoint);
    await handler.execute({
      getValue: async key => doc.values[key] ?? null,
      setValue: async (key, value) => { doc.values[key] = value; },
      injectMessage: async input => { doc.messages.push(input); },
    }, { role: 'user', content });
    return JSON.stringify(doc);
  }
  const fresh = JSON.stringify({ messages: [], values: {} });
  const one = await turn(fresh, 'hello');
  const two = JSON.parse(await turn(one, 'again'));
  assert.deepEqual(two.messages, [
    { role: 'assistant', content: '[turn 1] hello' }, { role: 'assistant', content: '[turn 2] again' },
  ]);
  assert.equal(JSON.parse(await turn(fresh, 'independent')).messages[0].content, '[turn 1] independent');
});

test('discovery loads the installed scoped and unscoped conformance packages', {
  skip: !existsSync(new URL('dist/index.js', suite)) || !existsSync(new URL('fixtures/unscoped/dist/index.js', suite)),
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'terse-conformance-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  await mkdir(join(root, 'node_modules/@standardagents'), { recursive: true });
  await symlink(fileURLToPath(suite), join(root, 'node_modules/@standardagents/conformance'), 'dir');
  await symlink(fileURLToPath(new URL('fixtures/unscoped', suite)), join(root, 'node_modules/sact-unscoped-fixture'), 'dir');
  await promisify(execFile)(process.execPath, [script], { cwd: root });
  const { default: packages } = await import(pathToFileURL(join(root, 'src/packages.generated.ts')));
  const registry = new Registry(packages);
  for (const { pkg, source } of packages) {
    assert.equal(source, 'npm');
    const name = pkg.__meta.packageId + '/' + pkg.__meta.entryAgents[0];
    assert.ok(registry.list().includes(name));
    assert.ok((await registry.get('agents', name)).sideA);
  }
  assert.equal(packages.length, 2);
});
