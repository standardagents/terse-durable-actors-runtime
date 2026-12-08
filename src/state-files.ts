import type { FileRecord } from '@standardagents/spec';
import { posix } from 'node:path';
import { Buffer } from 'node:buffer';
import { checkpoint, json, micros } from './state-storage';

function pathOf(input) {
  if (typeof input !== 'string' || input.includes('\0') || input.split('/').includes('..')) {
    throw new TypeError('Invalid thread file path');
  }
  return posix.resolve('/', input);
}

function directory(path) {
  return { path, name: posix.basename(path), mimeType: 'inode/directory', storage: 'thread',
    size: 0, isDirectory: true, createdAt: micros(), updatedAt: micros() };
}

function ensureDirectory(files, path) {
  if (path === '/') return;
  if (files[path]?.record.isDirectory) return;
  if (files[path]) throw new Error('Expected directory: ' + path);
  ensureDirectory(files, posix.dirname(path));
  files[path] = { record: directory(path) };
}

function bytes(data) {
  if (typeof data === 'string') return Buffer.from(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  throw new TypeError('Expected text or binary file data');
}

// A multiple of three keeps base64 chunk boundaries aligned to bytes.
const chunkSize = 192 * 1024;
export async function* fileChunks(base64, { signal }: { signal?: AbortSignal } = {}) {
  const encodedChunk = chunkSize * 4 / 3;
  const totalChunks = Math.max(1, Math.ceil(base64.length / encodedChunk));
  for (let index = 0; index < totalChunks && !signal?.aborted; index++) {
    const start = index * encodedChunk;
    const data = Buffer.from(base64.slice(start, start + encodedChunk), 'base64');
    yield { index, totalChunks, isLast: index + 1 === totalChunks, data };
  }
}

export function encodedFile(ctx, path) {
  return ctx.doc.files?.[pathOf(path)]?.data ?? null;
}

export function fileMethods(ctx) {
  const files = (): Record<string, { record: FileRecord; data?: string }> => ctx.doc.files ?? {};
  const get = path => files()[pathOf(path)];
  const save = next => checkpoint(ctx, { files: next });
  const mutablePath = input => {
    const path = pathOf(input);
    if (path === '/') throw new Error('Cannot modify thread root');
    return path;
  };

  function move(source, destination) {
    const from = mutablePath(source);
    const to = mutablePath(destination);
    const tree = { ...files() };
    if (!tree[from]) throw new Error('Missing source: ' + from);
    if (tree[to] || to.startsWith(from + '/')) throw new Error('Invalid destination: ' + to);
    ensureDirectory(tree, posix.dirname(to));
    for (const [path, entry] of Object.entries(tree)) {
      if (path !== from && !path.startsWith(from + '/')) continue;
      const target = to + path.slice(from.length);
      tree[target] = { ...entry, record: { ...entry.record, path: target, name: posix.basename(target) } };
      delete tree[path];
    }
    save(tree);
    return json(tree[to].record);
  }

  async function readFile(path) {
    const entry = get(path);
    if (entry?.data == null) return null;
    return Uint8Array.from(Buffer.from(entry.data, 'base64')).buffer;
  }

  return {
    async writeFile(input, data, mimeType = 'application/octet-stream', options: Pick<Partial<FileRecord>, 'metadata' | 'height' | 'width'> = {}) {
      const path = mutablePath(input);
      const tree = { ...files() };
      if (tree[path]?.record.isDirectory) throw new Error('Cannot overwrite directory: ' + path);
      ensureDirectory(tree, posix.dirname(path));
      const content = bytes(data);
      const now = micros();
      const { metadata, height, width } = options;
      const record = json({ path, name: posix.basename(path), mimeType, storage: 'thread', metadata,
        height, width, size: content.byteLength, isDirectory: false,
        createdAt: tree[path]?.record.createdAt ?? now, updatedAt: now });
      tree[path] = { record, data: content.toString('base64') };
      save(tree);
      return json(record);
    },
    readFile,
    async readFileStream(path, { signal }: { signal?: AbortSignal } = {}) {
      const entry = get(path);
      if (entry?.data == null) return null;
      return fileChunks(entry.data, { signal });
    },
    async statFile(input) {
      const path = pathOf(input);
      return path === '/' ? { ...directory('/'), createdAt: ctx.doc.createdAt, updatedAt: ctx.doc.createdAt } : json(files()[path]?.record ?? null);
    },
    async readdirFile(input) {
      const path = pathOf(input);
      const entries = Object.values(files()).map(e => e.record).filter(e => posix.dirname(e.path) === path);
      return { entries: json(entries.sort((a, b) => a.name.localeCompare(b.name))) };
    },
    async mkdirFile(input) {
      const path = pathOf(input);
      const tree = { ...files() };
      ensureDirectory(tree, path);
      if (path === '/') return directory('/');
      save(tree);
      return json(tree[path].record);
    },
    async unlinkFile(input) {
      const path = mutablePath(input);
      const tree = { ...files() };
      if (!tree[path]) return;
      if (tree[path].record.isDirectory) throw new Error('Expected file: ' + path);
      delete tree[path];
      save(tree);
    },
    async rmdirFile(input) {
      const path = mutablePath(input);
      const tree = { ...files() };
      if (!tree[path]) return;
      if (!tree[path].record.isDirectory || Object.keys(tree).some(key => key.startsWith(path + '/'))) {
        throw new Error('Expected empty directory: ' + path);
      }
      delete tree[path];
      save(tree);
    },
    async moveFile(from, to) { return move(from, to); },
    async renameFile(input, name) {
      if (typeof name !== 'string' || !name || name === '.' || name === '..' || name.includes('/')) throw new Error('Expected a bare filename');
      return move(input, posix.join(posix.dirname(pathOf(input)), name));
    },
    async getFileStats() {
      const result = { fileCount: 0, directoryCount: 0, totalSize: 0 };
      for (const { record } of Object.values(files())) {
        result[record.isDirectory ? 'directoryCount' : 'fileCount']++;
        result.totalSize += record.size;
      }
      return result;
    },
    async findFiles(pattern) {
      const glob = pattern.replace(/^\/+/, '');
      return { paths: Object.keys(files()).filter(path => posix.matchesGlob(path.slice(1), glob)).sort() };
    },
    async grepFiles(pattern) {
      const expression = new RegExp(pattern);
      const result = [];
      for (const [path, entry] of Object.entries(files())) {
        if (entry.data == null) continue;
        const matches = [];
        Buffer.from(entry.data, 'base64').toString('utf8').split(/\r?\n/).forEach((content, index) => {
          if (expression.test(content)) matches.push({ line: index + 1, content });
        });
        if (matches.length) result.push({ path, matches });
      }
      return result;
    },
    async getFileThumbnail(path) {
      if (!get(path)?.record.mimeType.startsWith('image/')) return null;
      return readFile(path);
    },
  };
}
