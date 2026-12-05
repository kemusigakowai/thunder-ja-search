import { readdir, readFile, mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, join, relative } from 'node:path';
import { zipSync } from 'fflate';

const files = {};
async function visit(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await visit(path);
    else
      files[relative('dist', path).replaceAll('\\', '/')] = [
        new Uint8Array(await readFile(path)),
        { mtime: new Date('2020-01-01T00:00:00Z') },
      ];
  }
}
await visit('dist');
for (const name of ['LICENSE', 'THIRD-PARTY-NOTICES.txt']) {
  if (!files[name]) throw new Error(`missing_distribution_file: ${name}`);
}
const manifest = JSON.parse(await readFile('dist/manifest.json', 'utf8'));
await mkdir('artifacts', { recursive: true });
const path = `artifacts/thunder-ja-search-${manifest.version}.xpi`;
const archive = zipSync(files, { level: 9 });
await writeFile(path, archive);
const checksum = createHash('sha256').update(archive).digest('hex');
await writeFile(path + '.sha256', checksum + '  ' + basename(path) + '\n');
console.log(`Packaged ${path}`);
