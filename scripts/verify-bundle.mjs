#!/usr/bin/env node
// Fails fast before packaging if the installer would ship without the UI bundle or native engine.
import fs from 'node:fs';
import path from 'node:path';
import { desktopDir, standaloneDir } from './lib-paths.mjs';

const libName = process.platform === 'win32' ? 'putman_core.dll' : process.platform === 'darwin' ? 'libputman_core.dylib' : 'libputman_core.so';
const checks = [
  ['Embedded UI server', path.join(standaloneDir, 'server.js')],
  ['UI static assets', path.join(standaloneDir, '.next', 'static')],
  ['Native Rust core', path.join(desktopDir, 'rust_core', 'target', 'release', libName)],
];

let ok = true;
for (const [label, file] of checks) {
  const exists = fs.existsSync(file);
  console.log(`${exists ? '✔' : '✖'} ${label}: ${path.relative(desktopDir, file)}`);
  ok &&= exists;
}
const leakedEnv = fs.existsSync(standaloneDir) ? fs.readdirSync(standaloneDir).filter((f) => f.startsWith('.env')) : [];
if (leakedEnv.length) {
  console.log(`✖ Environment files found in bundle: ${leakedEnv.join(', ')}`);
  ok = false;
}
if (!ok) {
  console.error('\n[Putman Desktop] Bundle incomplete. Run "npm run prepare:all" first.');
  process.exit(1);
}
console.log('[Putman Desktop] Bundle verified.');
