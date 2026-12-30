import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { TARGETS } from './targets.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const srcDir = join(root, 'src');
const distDir = join(root, 'dist');

const ALLOWED_LAYERS = {
  shared: new Set(['shared']),
  page: new Set(['page', 'shared']),
  offline: new Set(['offline', 'shared']),
  popup: new Set(['popup', 'shared']),
  packs: new Set(['packs', 'shared']),
};

const FORBIDDEN_PERMISSIONS = new Set([
  '<all_urls>', 'tabs', 'webRequest', 'webRequestBlocking', 'cookies', 'history', 'bookmarks', 'management',
]);

const SHARED_REQUIRED_ASSETS = [
  'download.js',
  'page.js',
  'packs.js',
  'popup.js',
  'LICENSE',
  'MPL-2.0.txt',
  'THIRD-PARTY-NOTICES.md',
  'bergamot/translator-worker.js',
  'bergamot/bergamot-translator-worker.js',
  'bergamot/bergamot-translator-worker.wasm',
];

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await walk(full));
    else files.push(full);
  }
  return files;
}

async function verifySourceModules(errors) {
  const sourceFiles = (await walk(srcDir)).filter(file => file.endsWith('.ts'));
  for (const file of sourceFiles) {
    const rel = relative(srcDir, file).replaceAll('\\', '/');
    const layer = rel.split('/')[0];
    const allowed = ALLOWED_LAYERS[layer];
    if (!allowed) {
      errors.push(`Unknown source layer "${layer}" for src/${rel}`);
      continue;
    }

    const content = await readFile(file, 'utf8');
    const ast = ts.createSourceFile(file, content, ts.ScriptTarget.ESNext, true);

    function visit(node) {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text;
        if (spec.startsWith('.')) {
          const target = resolve(dirname(file), spec);
          const targetRel = relative(srcDir, target).replaceAll('\\', '/');
          const targetLayer = targetRel.split('/')[0];
          if (!allowed.has(targetLayer)) {
            errors.push(`Layer boundary violation: src/${rel} (${layer}) cannot import "${spec}" (${targetLayer})`);
          }
        }
      }

      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'eval') {
        errors.push(`Forbidden eval() call in src/${rel}`);
      }
      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Function') {
        errors.push(`Forbidden new Function() in src/${rel}`);
      }
      if (ts.isPropertyAccessExpression(node) && (node.name.text === 'innerHTML' || node.name.text === 'outerHTML')) {
        errors.push(`Forbidden ${node.name.text} usage in src/${rel}`);
      }

      if (layer === 'page') {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'fetch') {
          errors.push(`Network call fetch() forbidden in page layer: src/${rel}`);
        }
        if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) &&
          (node.expression.text === 'XMLHttpRequest' || node.expression.text === 'WebSocket')) {
          errors.push(`Network API ${node.expression.text} forbidden in page layer: src/${rel}`);
        }
      }

      if (layer === 'shared' && rel !== 'shared/offline.ts') {
        if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) &&
          (node.expression.text === 'chrome' || node.expression.text === 'browser')) {
          errors.push(`${node.expression.text}.* access forbidden in pure shared module: src/${rel}`);
        }
      }

      ts.forEachChild(node, visit);
    }
    visit(ast);
  }
  return sourceFiles.length;
}

async function verifyTargetDist(name, target, pkg, expectedHost, errors) {
  const targetDir = join(distDir, name);
  const label = `dist/${name}`;
  const manifest = JSON.parse(await readFile(join(targetDir, 'manifest.json'), 'utf8'));

  if (manifest.manifest_version !== 3) {
    errors.push(`${label}/manifest.json must be Manifest V3`);
  }
  if (manifest.version !== pkg.version) {
    errors.push(`Version drift: ${label}/manifest.json (${manifest.version}) !== package.json (${pkg.version})`);
  }

  for (const permission of manifest.permissions ?? []) {
    if (FORBIDDEN_PERMISSIONS.has(permission)) {
      errors.push(`Forbidden broad permission "${permission}" in ${label}/manifest.json`);
    }
  }
  if (JSON.stringify(manifest.host_permissions) !== JSON.stringify([expectedHost])) {
    errors.push(`Unexpected host_permissions in ${label}/manifest.json: ${JSON.stringify(manifest.host_permissions)} (expected [${expectedHost}])`);
  }

  target.verifyManifest(manifest, label, errors);

  const requiredAssets = [
    manifest.action?.default_popup,
    manifest.options_ui?.page,
    ...Object.values(manifest.icons ?? {}),
    ...Object.values(manifest.action?.default_icon ?? {}),
    ...SHARED_REQUIRED_ASSETS,
    ...target.host.requiredAssets,
  ];

  for (const relPath of new Set(requiredAssets.filter(Boolean))) {
    try {
      await stat(join(targetDir, relPath));
    } catch {
      errors.push(`Missing required ${label} asset: ${relPath}`);
    }
  }

  for (const file of await walk(targetDir)) {
    const rel = relative(targetDir, file).replaceAll('\\', '/');
    if (rel.endsWith('.DS_Store') || rel.endsWith('.map')) {
      errors.push(`Unexpected stray file in ${label}/: ${rel}`);
    }
    if (target.host.forbiddenAssets.has(rel)) {
      errors.push(`Unexpected host-incompatible asset in ${label}/: ${rel}`);
    }
  }
}

async function verifyManifestAndDist(errors) {
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const pkgLock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
  const staticManifest = JSON.parse(await readFile(join(root, 'static', 'manifest.json'), 'utf8'));
  const modelSource = JSON.parse(await readFile(join(root, 'src', 'shared', 'model-source.json'), 'utf8'));

  if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
    errors.push(`Runtime dependencies are forbidden in package.json: ${Object.keys(pkg.dependencies).join(', ')}`);
  }
  if (!/^\d+\.\d+\.\d+$/u.test(pkg.version)) {
    errors.push(`package.json version "${pkg.version}" is not valid X.Y.Z semver`);
  }
  if (pkgLock.version !== pkg.version || pkgLock.packages?.['']?.version !== pkg.version) {
    errors.push(`Version drift: package-lock.json (${pkgLock.version} / ${pkgLock.packages?.['']?.version}) !== package.json (${pkg.version})`);
  }
  if (staticManifest.version !== pkg.version) {
    errors.push(`Version drift: static/manifest.json (${staticManifest.version}) !== package.json (${pkg.version})`);
  }

  const expectedHost = modelSource + '*';
  for (const permission of staticManifest.permissions ?? []) {
    if (FORBIDDEN_PERMISSIONS.has(permission)) {
      errors.push(`Forbidden broad permission "${permission}" in static/manifest.json`);
    }
  }
  if (JSON.stringify(staticManifest.host_permissions) !== JSON.stringify([expectedHost])) {
    errors.push(`Unexpected host_permissions in static/manifest.json: ${JSON.stringify(staticManifest.host_permissions)}`);
  }

  for (const [name, target] of Object.entries(TARGETS)) {
    await verifyTargetDist(name, target, pkg, expectedHost, errors);
  }
}

async function verifyCatalog(errors) {
  const catalog = JSON.parse(await readFile(join(root, 'src', 'shared', 'catalog.json'), 'utf8'));
  const seenIds = new Set();
  for (const pack of catalog) {
    if (seenIds.has(pack.id)) errors.push(`Duplicate catalog pack id: ${pack.id}`);
    seenIds.add(pack.id);
    if (pack.id !== `${pack.from}:${pack.to}`) errors.push(`Mismatched catalog pack id: ${pack.id}`);
    if (!/^[0-9a-f]{20}$/u.test(pack.revision)) errors.push(`Invalid revision for ${pack.id}: ${pack.revision}`);
    if (!Array.isArray(pack.assets) || pack.assets.length < 3) errors.push(`Incomplete assets for ${pack.id}`);
    for (const asset of pack.assets) {
      if (!/^models\/[\w.-]+\/[\w.-]+\/exported\/[\w.-]+\.gz$/u.test(asset.file)) {
        errors.push(`Invalid asset path in ${pack.id}: ${asset.file}`);
      }
      if (!Number.isSafeInteger(asset.size) || asset.size <= 0 || !Number.isSafeInteger(asset.bytes) || asset.bytes < asset.size) {
        errors.push(`Invalid asset sizes in ${pack.id}: ${asset.file}`);
      }
      if (!/^[0-9a-f]{64}$/u.test(asset.unpacked)) {
        errors.push(`Invalid SHA-256 digest in ${pack.id}: ${asset.file}`);
      }
    }
  }
  return catalog.length;
}

async function verifyBundleBudgets(errors) {
  const sizeReport = [];
  for (const [name, target] of Object.entries(TARGETS)) {
    sizeReport.push(`  [${name}]`);
    for (const [file, budget] of Object.entries(target.host.budgets)) {
      const info = await stat(join(distDir, name, file));
      const kb = (info.size / 1024).toFixed(1);
      const maxKb = (budget / 1024).toFixed(1);
      sizeReport.push(`    ${file.padEnd(16)} ${kb.padStart(6)} KiB / ${maxKb.padStart(5)} KiB`);
      if (info.size > budget) {
        errors.push(`Bundle size budget exceeded for dist/${name}/${file}: ${kb} KiB > ${maxKb} KiB`);
      }
    }
  }
  return sizeReport;
}

const errors = [];
const sourceCount = await verifySourceModules(errors);
await verifyManifestAndDist(errors);
const packCount = await verifyCatalog(errors);
const sizeReport = await verifyBundleBudgets(errors);

if (errors.length) {
  console.error('Verification failed:\n' + errors.map(err => '  - ' + err).join('\n'));
  process.exit(1);
}

console.log(`Verified ${sourceCount} source modules, ${packCount} catalog packs, ${Object.keys(TARGETS).join(' & ')} targets, and bundle budgets:`);
console.log(sizeReport.join('\n'));
