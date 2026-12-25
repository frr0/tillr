import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Keep history readers and config lookups hermetic: never fall back to the
// developer's real home directory (~/.codex, ~/.claude, ~/.gemini, ...).
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tillr-test-home-'));
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
process.env.XDG_DATA_HOME = path.join(fakeHome, '.local', 'share');
process.env.XDG_CONFIG_HOME = path.join(fakeHome, '.config');
process.env.XDG_CACHE_HOME = path.join(fakeHome, '.cache');
process.env.XDG_STATE_HOME = path.join(fakeHome, '.local', 'state');
delete process.env.CODEX_HOME;
