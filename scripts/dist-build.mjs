#!/usr/bin/env node
// dist build-command entry point (see packaging/dist.toml): runs dist-build.sh with a real
// bash. On Windows a bare `bash` spawned by a native process (dist) resolves to
// System32\bash.exe, the WSL launcher, before PATH is searched, so use Git Bash explicitly.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function findBash() {
  if (process.platform !== 'win32') return 'bash';
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramW6432];
  for (const root of roots) {
    if (!root) continue;
    const candidate = path.join(root, 'Git', 'bin', 'bash.exe');
    if (fs.existsSync(candidate)) return candidate;
  }
  console.error('dist-build: Git Bash not found (install Git for Windows)');
  process.exit(1);
}

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dist-build.sh');
const res = spawnSync(findBash(), [script, ...process.argv.slice(2)], { stdio: 'inherit' });
if (res.error) {
  console.error(`dist-build: ${res.error.message}`);
  process.exit(1);
}
process.exit(res.status ?? 1);
