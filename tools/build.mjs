import { buildReadingDictionary } from './build-reading-dictionary.mjs';
import { build } from 'esbuild';
import { existsSync } from 'node:fs';
import { cp, mkdir, rm, readFile } from 'node:fs/promises';

function packageJsonPath(name) {
  if (name === 'entities') {
    const nested = 'node_modules/parse5/node_modules/entities/package.json';
    if (existsSync(nested)) return nested;
  }
  if (name === 'xmlchars') {
    const nested = 'node_modules/saxes/node_modules/xmlchars/package.json';
    if (existsSync(nested)) return nested;
  }
  return `node_modules/${name}/package.json`;
}

const manifest = JSON.parse(await readFile('public/manifest.json', 'utf8'));
const packageInfo = JSON.parse(await readFile('package.json', 'utf8'));
if (manifest.version !== packageInfo.version) throw new Error('manifest_version_mismatch');
await rm('dist', { recursive: true, force: true });
await mkdir('dist', { recursive: true });
await cp('public', 'dist', { recursive: true });
await build({
  entryPoints: {
    background: 'src/background/main.ts',
    search: 'src/ui/search/main.ts',
    options: 'src/ui/options/main.ts',
    theme: 'src/ui/theme.ts',
    'search-worker': 'src/workers/search-worker.ts',
    'index-worker': 'src/workers/index-worker.ts',
  },
  outdir: 'dist',
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'firefox140',
  sourcemap: false,
  legalComments: 'external',
  charset: 'utf8',
});
await mkdir('dist/sqlite', { recursive: true });
await build({
  entryPoints: ['src/workers/sqlite-worker.ts'],
  outfile: 'dist/sqlite/storage.mjs',
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: 'firefox140',
  legalComments: 'external',
  charset: 'utf8',
});
for (const file of ['sqlite3.wasm', 'sqlite3-opfs-async-proxy.js'])
  await cp('node_modules/@sqlite.org/sqlite-wasm/dist/' + file, 'dist/sqlite/' + file);
await buildReadingDictionary('dist/reading-dictionary.tsv');
await mkdir('dist/pdf', { recursive: true });
for (const file of ['pdf.min.mjs', 'pdf.worker.min.mjs'])
  await cp('node_modules/pdfjs-dist/build/' + file, 'dist/pdf/' + file);
await cp('node_modules/pdfjs-dist/cmaps', 'dist/pdf/cmaps', { recursive: true });
const notices = new Set((await readFile('THIRD-PARTY-NOTICES.txt', 'utf8')).split('\n'));
for (const name of [...Object.keys(packageInfo.dependencies), 'entities', 'xmlchars', 'kuromoji']) {
  const { version } = JSON.parse(await readFile(packageJsonPath(name), 'utf8'));
  if (!notices.has(`${name}@${version}`))
    throw new Error(`Update THIRD-PARTY-NOTICES.txt for ${name}@${version}`);
}
for (const name of ['LICENSE', 'THIRD-PARTY-NOTICES.txt']) await cp(name, `dist/${name}`);
console.log('Built dist/');
