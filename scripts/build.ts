import { build } from 'esbuild';

// Compile the package boundaries to plain ESM for Node clients and the Terse host.
await build({
  entryPoints: ['src/client.ts', 'src/gateway.ts', 'src/runtime.ts', 'bin/terse-agents.ts',
    'scripts/discover.ts', 'conformance/adapter.ts'],
  outdir: 'dist',
  entryNames: '[name]',
  format: 'esm',
  platform: 'node',
  target: 'node22',
  bundle: true,
  packages: 'external',
  loader: { '.sql': 'text' },
});

await build({
  entryPoints: ['agents/packed/standardagent-example/index.ts'],
  outfile: 'agents/packed/standardagent-example/index.js',
  format: 'esm',
  target: 'es2022',
});
