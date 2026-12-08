// Run the official installed suite against one source snapshot across all package managers.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const cli = fileURLToPath(new URL('../conformance/bin/sact.mjs', root));
const snapshot = await mkdtemp(join(tmpdir(), 'terse-sact-src-'));
try {
  const name = execFileSync('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', snapshot], {
    cwd: root, encoding: 'utf8',
  }).trim();
  const child = spawn(process.execPath, [cli, 'install',
    '--adapter', fileURLToPath(new URL('dist/adapter.js', root)),
    '--json-dir', fileURLToPath(new URL('conformance/results/', root)),
    ...process.argv.slice(2),
  ], {
    cwd: fileURLToPath(root), stdio: 'inherit',
    env: { ...process.env, TERSE_CONFORMANCE_ARCHIVE: join(snapshot, name) },
  });
  process.exitCode = await new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code ?? 1));
  });
} finally {
  await rm(snapshot, { recursive: true, force: true });
}
