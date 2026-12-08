import test from 'node:test';
import assert from 'node:assert/strict';
import { renderPrompt } from '../src/provider.mjs';

test('structured prompts can read displayable text and withhold scoped or secret values', async () => {
  const reads = [];
  const ctx = {
    doc: { scopedEnv: ['BOOTSTRAP'] },
    state: {
      async envType(name) { return name === 'TOKEN' ? 'secret' : 'text'; },
      async env(name) { reads.push(name); return 'visible'; },
    },
  };
  const prompt = { name: 'intro', prompt: ['TOKEN', 'BOOTSTRAP', 'LABEL'].map(property => ({ type: 'env', property })) };
  assert.equal(await renderPrompt(ctx, prompt, {}), 'visible');
  assert.deepEqual(reads, ['LABEL']);
});
