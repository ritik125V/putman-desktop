// Shared path resolution for desktop build scripts.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const standaloneDir = path.join(desktopDir, 'standalone');

/** Website (Putman / WakeUpRunner) checkout: $PUTMAN_WEB_DIR, ../Putman, or ../WakeUpRunner. */
export function resolveWebsiteDir({ requireBuild = false } = {}) {
  if (process.env.PUTMAN_WEB_DIR) return path.resolve(process.env.PUTMAN_WEB_DIR);
  const candidates = [path.resolve(desktopDir, '..', 'Putman'), path.resolve(desktopDir, '..', 'WakeUpRunner')];
  const marker = requireBuild ? path.join('.next', 'standalone') : 'package.json';
  return candidates.find((c) => fs.existsSync(path.join(c, marker))) || candidates[0];
}
