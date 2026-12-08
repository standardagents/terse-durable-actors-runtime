import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import createAdapter from './adapter';
import { thread } from '../src/client';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  return port;
}

async function installProject(pm, packages, cwd, env) {
  const { stdout } = await run(pm, ['--version'], { cwd, env });
  const version = stdout.trim();
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
  const dependencies = Object.fromEntries([...Object.keys(manifest.dependencies), '@types/node', 'typescript', 'terse-cli', 'bun']
    .map(name => [name, lock.packages['node_modules/' + name].version]));
  let archive = process.env.TERSE_CONFORMANCE_ARCHIVE;
  if (!archive) {
    const { stdout } = await run('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', cwd], { cwd: root, env });
    archive = join(cwd, stdout.trim());
  }
  dependencies[manifest.name] = 'file:' + archive;
  for (const { name, tarball } of packages) dependencies[name] = 'file:' + tarball;
  await writeFile(join(cwd, 'package.json'), JSON.stringify({
    name: 'terse-conformance-host', private: true, type: 'module', dependencies,
    packageManager: pm + '@' + version, allowScripts: { bun: true },
  }));
  if (pm === 'pnpm') {
    await writeFile(join(cwd, 'pnpm-workspace.yaml'), 'allowBuilds:\n  bun: true\n  esbuild: true\n');
  }
  if (pm === 'yarn') {
    await writeFile(join(cwd, '.yarnrc.yml'), 'nodeLinker: node-modules\nenableGlobalCache: true\n');
  }
  const args = ['install'];
  if (pm === 'npm') args.push('--no-audit', '--no-fund');
  if (pm === 'yarn' && version.startsWith('1.')) args.push('--non-interactive', '--registry', 'https://registry.npmjs.org');
  try {
    await run(pm, args, { cwd, env, maxBuffer: 8 * 1024 * 1024 });
  } catch (error) {
    throw new Error(pm + ' install failed: ' + [error.stdout, error.stderr, error.message].filter(Boolean).join('\n').slice(-4000));
  }
  const runtime = join(cwd, 'node_modules', manifest.name);
  await mkdir(join(cwd, 'src'), { recursive: true });
  await cp(join(runtime, 'src/actor.ts'), join(cwd, 'src/actor.ts'));
  await cp(join(runtime, 'tsconfig.json'), join(cwd, 'tsconfig.json'));
  await run(process.execPath, [join(runtime, 'dist/terse-agents.js'), 'discover'], { cwd, env });
  const sourceSha256 = createHash('sha256').update(await readFile(archive)).digest('hex');
  await writeFile(join(cwd, 'source.json'), JSON.stringify({ sourceSha256, entry: 'src/actor.ts' }) + '\n');
  console.log(pm + ' · src/actor.ts · runtime tarball SHA-256 ' + sourceSha256);
  return { packageManager: pm, version, sourceSha256 };
}

// sact starts one installed runtime at a time in its own CLI process.
export async function installedRuntime({ packageManager, packages, workDir }) {
  if (!['npm', 'pnpm', 'yarn'].includes(packageManager)) throw new Error('Unknown package manager: ' + packageManager);
  const env: NodeJS.ProcessEnv = { ...process.env, COREPACK_ENABLE_AUTO_PIN: '0' };
  await mkdir(workDir, { recursive: true });
  const install = await installProject(packageManager, packages, workDir, env);
  const envFile = join(workDir, '.env');
  try {
    await writeFile(envFile, 'THREAD_STORAGE_KEY=' + randomBytes(32).toString('base64') + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const keyLine = (await readFile(envFile, 'utf8')).split('\n').find(line => line.startsWith('THREAD_STORAGE_KEY='));
  if (!keyLine) throw new Error('Missing THREAD_STORAGE_KEY in fixture environment');
  env.THREAD_STORAGE_KEY = keyLine.slice('THREAD_STORAGE_KEY='.length);
  const port = await freePort();
  const project = 'sact-' + randomUUID();
  const key = randomUUID();
  const original = { url: process.env.TERSE_ACTOR_URL, key: process.env.TERSE_API_KEY };
  process.env.TERSE_ACTOR_URL = 'http://127.0.0.1:' + port + '/v1/projects/' + project + '/actors';
  process.env.TERSE_API_KEY = key;
  const logFile = join(workDir, 'actor.log');
  const log = await open(logFile, 'w');
  const bin = join(workDir, 'node_modules/.bin');
  const child = spawn(join(bin, 'terse'), ['actor', 'dev', '--project-id', project, '--port', String(port)], {
    cwd: workDir,
    env: { ...env, PATH: bin + ':' + join(root, 'node_modules/.bin') + ':' + env.PATH,
      TERSE_ACTOR_SECRET: key, DURABLE_ACTORS_DATA_DIR: join(workDir, '.durable-actors') },
    stdio: ['ignore', log.fd, log.fd],
    detached: true,
  });
  const exited = new Promise(resolve => {
    child.once('error', resolve);
    child.once('close', resolve);
  });
  await log.close();
  let closed = false;
  const kill = signal => {
    if (!child.pid || child.exitCode !== null || child.signalCode) return;
    try { process.kill(-child.pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  };
  const stop = () => kill('SIGTERM');
  const onInterrupt = () => void close().finally(() => process.kill(process.pid, 'SIGINT'));
  const onTerminate = () => void close().finally(() => process.kill(process.pid, 'SIGTERM'));
  process.once('exit', stop);
  process.once('SIGINT', onInterrupt);
  process.once('SIGTERM', onTerminate);
  async function close() {
    if (closed) return;
    closed = true;
    stop();
    await Promise.race([exited, delay(3000, undefined, { ref: false })]);
    kill('SIGKILL');
    await exited;
    process.removeListener('exit', stop);
    process.removeListener('SIGINT', onInterrupt);
    process.removeListener('SIGTERM', onTerminate);
    for (const [name, value] of [['TERSE_ACTOR_URL', original.url], ['TERSE_API_KEY', original.key]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  try {
    const deadline = Date.now() + 90000;
    const probe = thread('sact-readiness');
    let lastError;
    while (Date.now() < deadline && child.exitCode === null && !child.signalCode) {
      try {
        await probe.entries();
        return { adapter: createAdapter(), install, close };
      } catch (error) {
        lastError = error;
      }
      await delay(250);
    }
    const tail = (await readFile(logFile, 'utf8')).slice(-3000).replaceAll(key, '[redacted]');
    throw new Error('Terse startup failed: ' + (lastError?.message ?? '') + '\n' + tail);
  } catch (error) {
    await close();
    throw error;
  }
}
