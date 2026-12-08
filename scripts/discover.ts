import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, readdir, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = process.cwd();
const output = join(root, 'src');
const imports = [];
const entries = [];

async function directories(path) {
  try {
    const children = await readdir(path, { withFileTypes: true });
    return children.filter(child => !child.name.startsWith('.') && (child.isDirectory() || child.isSymbolicLink()))
      .map(child => child.name).sort();
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function* candidates(dir) {
  for (const name of await directories(dir)) {
    if (name.startsWith('@')) {
      for (const child of await directories(join(dir, name))) yield name + '/' + child;
    } else {
      yield name;
    }
  }
}

function localSpecifier(dir, manifest) {
  // Resolve self-referencing exports with Node's ESM conditions, including
  // exports-only packages. Directory imports themselves are invalid in ESM.
  const entry = manifest.exports == null
    ? createRequire(import.meta.url).resolve(dir)
    : fileURLToPath(execFileSync(process.execPath, [
      '--input-type=module', '--eval', 'process.stdout.write(import.meta.resolve(process.argv[1]))', '--', manifest.name,
    ], { cwd: dir, encoding: 'utf8' }));
  return relative(output, entry).split(sep).map(encodeURIComponent).join('/');
}

for (const [source, base] of [['npm', 'node_modules'], ['local', 'agents/packed']]) {
  const dir = resolve(root, base);
  for await (const name of candidates(dir)) {
    const candidate = join(dir, name);
    let manifest;
    try {
      manifest = JSON.parse(await readFile(join(candidate, 'package.json'), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue;
      throw error;
    }
    if (!manifest.standardagent || !manifest.keywords?.includes('standardagent')) continue;
    const specifier = source === 'npm' ? name : localSpecifier(candidate, manifest);
    const binding = 'pkg' + entries.length;
    // Discovery accepts packed JavaScript modules with or without type declarations.
    imports.push('// @ts-ignore -- Packed exports are checked by Registry at load time.');
    imports.push('import * as ' + binding + ' from ' + JSON.stringify(specifier) + ';');
    entries.push('  { pkg: ' + binding + ', source: ' + JSON.stringify(source) + ' },');
  }
}

await mkdir(output, { recursive: true });
const target = join(output, 'packages.generated.ts');
const temp = target + '.' + randomUUID();
try {
  await writeFile(temp, [...imports, '', 'export default [', ...entries, '];', ''].join('\n'));
  await rename(temp, target);
} finally {
  await rm(temp, { force: true });
}
