#!/usr/bin/env node
// Builds the website's Next.js standalone bundle that Putman Desktop embeds.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveWebsiteDir } from './lib-paths.mjs';

const webDir = resolveWebsiteDir();
if (!fs.existsSync(path.join(webDir, 'package.json'))) {
  console.error(`[Putman Desktop] Website checkout not found (looked in ${webDir}). Set PUTMAN_WEB_DIR.`);
  process.exit(1);
}
console.log(`[Putman Desktop] Building website standalone bundle in ${webDir}...`);
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const result = spawnSync(npm, ['run', 'build'], { cwd: webDir, stdio: 'inherit', shell: process.platform === 'win32' });
process.exit(result.status ?? 1);
