#!/usr/bin/env node
// Copies the website's Next.js standalone build (+ static assets & public/) into ./standalone.
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { resolveWebsiteDir, standaloneDir } from './lib-paths.mjs';

const websiteDir = resolveWebsiteDir({ requireBuild: true });
const sourceStandalone = path.join(websiteDir, '.next', 'standalone');
const sourceStatic = path.join(websiteDir, '.next', 'static');
const sourcePublic = path.join(websiteDir, 'public');

if (!fs.existsSync(path.join(sourceStandalone, 'server.js'))) {
  console.error(`[Putman Desktop] .next/standalone/server.js not found in ${websiteDir}. Run "npm run build:web" first.`);
  process.exit(1);
}

console.log(`[Putman Desktop] Syncing standalone bundle from ${websiteDir}...`);
fs.rmSync(standaloneDir, { recursive: true, force: true });
fs.mkdirSync(standaloneDir, { recursive: true });

const copy = (from, to) => fs.cpSync(from, to, { recursive: true, force: true, dereference: true });
copy(sourceStandalone, standaloneDir);
if (fs.existsSync(sourceStatic)) copy(sourceStatic, path.join(standaloneDir, '.next', 'static'));
if (fs.existsSync(sourcePublic)) copy(sourcePublic, path.join(standaloneDir, 'public'));

// Never ship environment files inside the installer
for (const entry of fs.readdirSync(standaloneDir)) {
  if (entry.startsWith('.env')) {
    fs.rmSync(path.join(standaloneDir, entry), { force: true });
    console.log(`[Putman Desktop] Removed ${entry} from bundle`);
  }
}
// Drop build caches that are useless at runtime
fs.rmSync(path.join(standaloneDir, '.next', 'cache'), { recursive: true, force: true });

let commit = 'unknown';
try {
  commit = execSync('git rev-parse --short HEAD', { cwd: websiteDir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
} catch {}
fs.writeFileSync(
  path.join(standaloneDir, 'putman-sync.json'),
  JSON.stringify({ websiteCommit: commit, syncedAt: new Date().toISOString() }, null, 2)
);

console.log(`[Putman Desktop] Standalone sync complete (website @ ${commit}).`);
