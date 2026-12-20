// Renders assets/icon.svg to the PNG sizes the manifest needs. Requires rsvg-convert (librsvg).
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
for (const size of [16, 32, 48, 128]) {
  execFileSync('rsvg-convert', ['-w', String(size), '-h', String(size), '-o', join(root, `assets/icons/icon-${size}.png`), join(root, 'assets/icon.svg')]);
}
console.log('Icons written to assets/icons/');
