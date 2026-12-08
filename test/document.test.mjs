import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { loadDocument, storeDocument } from '../src/document.mjs';

test('secret environment is encrypted and tied to its thread when persisted', () => {
  const doc = { env: { TOKEN: 'sensitive' } };
  const key = randomBytes(32).toString('base64');
  assert.throws(() => storeDocument('a', doc));
  const stored = storeDocument('a', doc, key);
  assert.ok(!stored.includes('sensitive'));
  assert.deepEqual(loadDocument('a', stored, key), doc);
  assert.throws(() => loadDocument('b', stored, key));
  assert.throws(() => loadDocument('a', stored));
});
