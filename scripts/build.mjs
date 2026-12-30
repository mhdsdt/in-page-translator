import { build } from 'esbuild';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TARGETS } from './targets.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const distRoot = join(root, 'dist');
const staticDir = join(root, 'static');
const bergamotDir = join(root, 'node_modules', '@mkljczk', 'bergamot-translator', 'worker');
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const baseManifest = JSON.parse(await readFile(join(staticDir, 'manifest.json'), 'utf8'));

const requested = process.argv.slice(2);
const targetNames = requested.length ? requested : Object.keys(TARGETS);
for (const name of targetNames) {
  if (!(name in TARGETS)) {
    console.error(`Unknown build target "${name}". Expected one of: ${Object.keys(TARGETS).join(', ')}`);
    process.exit(1);
  }
}

if (!requested.length) {
  await rm(distRoot, { recursive: true, force: true });
}

for (const name of targetNames) {
  const target = TARGETS[name];
  const { host } = target;
  const outdir = join(distRoot, name);
  await rm(outdir, { recursive: true, force: true });
  await mkdir(outdir, { recursive: true });

  await build({
    absWorkingDir: root,
    entryPoints: host.entryPoints,
    outdir,
    bundle: true,
    minify: true,
    format: 'iife',
    target: target.esbuildTarget,
    define: {
      __ENGINE_SENDER_PATH__: JSON.stringify(host.engineSenderPath),
    },
    legalComments: 'none',
  });

  await cp(staticDir, outdir, {
    recursive: true,
    filter: source => {
      if (source.endsWith('/.DS_Store')) return false;
      const baseName = source.slice(staticDir.length + 1);
      return !host.excludeStatic.has(baseName);
    },
  });

  const manifest = target.manifest(baseManifest, pkg.version);
  await writeFile(join(outdir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  await cp(join(root, 'LICENSE'), join(outdir, 'LICENSE'));
  await cp(bergamotDir, join(outdir, 'bergamot'), {
    recursive: true,
    filter: source => !source.endsWith('/translator-worker.js'),
  });
}
