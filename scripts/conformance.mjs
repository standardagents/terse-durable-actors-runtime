// Run the official installed suite against one source snapshot across all package managers.
import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const cli = fileURLToPath(new URL('../conformance/bin/sact.mjs', root));
const snapshot = await mkdtemp(join(tmpdir(), 'terse-sact-src-'));
try {
  await cp(new URL('src/', root), join(snapshot, 'src'), { recursive: true });
  for (const name of ['package.json', 'package-lock.json', 'tsconfig.json']) {
    await cp(new URL(name, root), join(snapshot, name));
  }
  await mkdir(join(snapshot, 'scripts'));
  await cp(new URL('scripts/discover.mjs', root), join(snapshot, 'scripts/discover.mjs'));
  const child = spawn(process.execPath, [cli, 'install',
    '--adapter', fileURLToPath(new URL('conformance/adapter.mjs', root)),
    '--json-dir', fileURLToPath(new URL('conformance/results/', root)),
    ...process.argv.slice(2),
  ], {
    cwd: fileURLToPath(root), stdio: 'inherit',
    env: { ...process.env, TERSE_CONFORMANCE_SOURCE: snapshot },
  });
  process.exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code ?? 1));
  });
} finally {
  await rm(snapshot, { recursive: true, force: true });
}
