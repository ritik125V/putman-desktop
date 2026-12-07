#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const desktopDir = path.resolve(__dirname, '..');
const standaloneDir = path.join(desktopDir, 'standalone');

function resolveWebsiteDir() {
  if (process.env.PUTMAN_WEB_DIR) {
    return path.resolve(process.env.PUTMAN_WEB_DIR);
  }
  const candidates = [
    path.resolve(desktopDir, '..', 'Putman'),
    path.resolve(desktopDir, '..', 'WakeUpRunner'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, '.next', 'standalone'))) {
      return candidate;
    }
  }
  return candidates[0];
}

const websiteDir = resolveWebsiteDir();
const sourceStandalone = path.join(websiteDir, '.next', 'standalone');
const sourceStatic = path.join(websiteDir, '.next', 'static');
const sourcePublic = path.join(websiteDir, 'public');

if (!fs.existsSync(sourceStandalone)) {
  console.error(
    `[Putman Desktop] Error: .next/standalone not found in ${websiteDir}. Run 'npm run build' in Putman first.`
  );
  process.exit(1);
}

console.log(`[Putman Desktop] Syncing standalone bundle from ${websiteDir}...`);
fs.rmSync(standaloneDir, { recursive: true, force: true });
fs.mkdirSync(standaloneDir, { recursive: true });

fs.cpSync(sourceStandalone, standaloneDir, {
  recursive: true,
  force: true,
  dereference: true,
});

if (fs.existsSync(sourceStatic)) {
  fs.cpSync(sourceStatic, path.join(standaloneDir, '.next', 'static'), {
    recursive: true,
    force: true,
    dereference: true,
  });
}

if (fs.existsSync(sourcePublic)) {
  fs.cpSync(sourcePublic, path.join(standaloneDir, 'public'), {
    recursive: true,
    force: true,
    dereference: true,
  });
}

console.log('[Putman Desktop] Standalone sync completed successfully!');
