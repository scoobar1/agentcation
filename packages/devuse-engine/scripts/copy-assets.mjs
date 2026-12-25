import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, '../src');
const distDir = path.resolve(__dirname, '../dist');

fs.mkdirSync(distDir, { recursive: true });
for (const asset of ['aliases.ar.json', 'web-services.json', 'shortcuts.dataset.json']) {
  const from = path.join(srcDir, asset);
  const to = path.join(distDir, asset);
  if (fs.existsSync(from)) {
    fs.copyFileSync(from, to);
  }
}
