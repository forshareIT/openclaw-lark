#!/usr/bin/env node
import { copyFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const executable = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'tsdown.cmd' : 'tsdown');
const result = spawnSync(executable, [], {
  cwd: root,
  env: process.env,
  stdio: 'inherit',
});
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

const distDir = path.join(root, 'dist');
const assetsDir = path.join(distDir, 'feedback-assets');
mkdirSync(assetsDir, { recursive: true });

// Keep legacy path for dashboard.ts
copyFileSync(path.join(root, 'src', 'feedback', 'dashboard.html'), path.join(distDir, 'feedback-dashboard.html'));

// Copy all H5 feedback portal static assets served by portal.js
for (const asset of [
  'dashboard.html',
  'portal.html',
  'portal.css',
  'portal-client.js',
  'portal-drafts.js',
  'portal-case-format.js',
  'portal-entry-client.js',
]) {
  copyFileSync(path.join(root, 'src', 'feedback', asset), path.join(assetsDir, asset));
}
