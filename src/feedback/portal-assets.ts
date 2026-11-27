import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Resolve feedback static asset root in both source (vitest/tsx) and bundled
 * ESM (`dist/index.mjs` + `dist/feedback-assets/`) layouts without relying on `__dirname`.
 */
export function resolveFeedbackAssetRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, 'feedback-assets'),
    here,
    path.resolve(here, '..', 'src', 'feedback'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'portal.html'))) {
      return dir;
    }
  }
  return here;
}
