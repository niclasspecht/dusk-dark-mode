// Bundles the extension into dist/. Flags: --watch, --zip (also writes dusk-<version>.zip).
import * as esbuild from 'esbuild';
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const watch = process.argv.includes('--watch');
const zip = process.argv.includes('--zip');

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

function copyStatic() {
  const manifest = JSON.parse(readFileSync(join(root, 'src/manifest.json'), 'utf8'));
  manifest.version = pkg.version;
  writeFileSync(join(dist, 'manifest.json'), JSON.stringify(manifest, null, 2));
  mkdirSync(join(dist, 'popup'), { recursive: true });
  cpSync(join(root, 'src/popup/popup.html'), join(dist, 'popup/popup.html'));
  cpSync(join(root, 'src/popup/popup.css'), join(dist, 'popup/popup.css'));
  mkdirSync(join(dist, 'options'), { recursive: true });
  cpSync(join(root, 'src/options/options.html'), join(dist, 'options/options.html'));
  cpSync(join(root, 'src/options/options.css'), join(dist, 'options/options.css'));
  cpSync(join(root, 'assets/icons'), join(dist, 'icons'), { recursive: true });
}

const options = {
  entryPoints: {
    content: 'src/content/index.ts',
    'page-hook': 'src/content/page-hook.ts',
    background: 'src/background/service-worker.ts',
    'popup/popup': 'src/popup/popup.ts',
    'options/options': 'src/options/options.ts',
  },
  absWorkingDir: root,
  outdir: dist,
  bundle: true,
  format: 'iife',
  target: 'chrome111',
  minify: !watch && !process.env.DUSK_NOMINIFY,
  sourcemap: watch ? 'inline' : false,
  legalComments: 'none',
  define: { __DEBUG__: JSON.stringify(Boolean(process.env.DUSK_DEBUG)) },
  logLevel: 'info',
  plugins: [{ name: 'static', setup: (b) => b.onEnd(copyStatic) }],
};

if (watch) {
  const context = await esbuild.context(options);
  await context.watch();
} else {
  await esbuild.build(options);
  if (zip) writeZip(join(root, `dusk-${pkg.version}.zip`));
}

// Minimal ZIP writer (deflate), so packaging needs no extra tools.
function writeZip(file) {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else files.push(p);
    }
  };
  walk(dist);
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const p of files) {
    const name = Buffer.from(relative(dist, p).split('\\').join('/'));
    const data = readFileSync(p);
    const packed = deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, packed);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, name);
    offset += local.length + name.length + packed.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  writeFileSync(file, Buffer.concat([...chunks, centralBuf, end]));
  console.log(`Packed ${files.length} files into ${relative(root, file)}`);
}
