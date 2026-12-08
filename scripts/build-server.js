// Bundles the Express server into dist-server/index.js.
// Uses esbuild's JavaScript API so it works the same on Windows and on Linux (Railway),
// where node_modules/esbuild/bin/esbuild is a native program that `node` cannot run.
const path = require('path');
const esbuild = require('esbuild');

const root = path.join(__dirname, '..');

esbuild
  .build({
    entryPoints: [path.join(root, 'server', 'index.ts')],
    outfile: path.join(root, 'dist-server', 'index.js'),
    bundle: true,
    platform: 'node',
    target: 'node20',
    minifySyntax: true,
    sourcemap: true,
    external: ['@prisma/client', 'prisma'],
    logLevel: 'info',
  })
  .catch(() => process.exit(1));
