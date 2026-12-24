// Builds a single-file executable of the daemon using Node SEA (`node --build-sea`).
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = process.env.TILLR_VERSION || pkg.version;
const outDir = path.join(root, 'dist-bin');
const bundle = path.join(outDir, 'tillr-daemon.cjs');
const blobConfig = path.join(outDir, 'sea-config.json');
const binary = path.join(outDir, process.platform === 'win32' ? 'tillr-daemon.exe' : 'tillr-daemon');

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

// CommonJS: SEA's embedded main script is loaded as CJS. `import.meta.url` is
// only used to locate the optional dev APK, so point it at the executable.
await build({
  entryPoints: [path.join(root, 'src/index.ts')],
  outfile: bundle,
  bundle: true,
  platform: 'node',
  target: `node${process.versions.node.split('.')[0]}`,
  format: 'cjs',
  // jsonc-parser's UMD entry uses dynamic requires; take the ES module build.
  mainFields: ['module', 'main'],
  logLevel: 'warning',
  define: {
    __TILLR_VERSION__: JSON.stringify(version),
    'import.meta.url': '__tillrImportMetaUrl',
  },
  banner: {
    js: "var __tillrImportMetaUrl = require('node:url').pathToFileURL(process.execPath).href;",
  },
});

fs.writeFileSync(
  blobConfig,
  JSON.stringify({
    main: bundle,
    output: binary,
    disableExperimentalSEAWarning: true,
    useCodeCache: false,
    useSnapshot: false,
  }),
);
execFileSync(process.execPath, ['--build-sea', blobConfig], { stdio: 'inherit' });
if (process.platform === 'darwin') {
  // Apple Silicon kills binaries with an invalid signature, so re-sign ad-hoc and fail loudly.
  execFileSync('codesign', ['--force', '--sign', '-', binary], { stdio: 'inherit' });
}
fs.rmSync(blobConfig, { force: true });
console.log(`Built ${binary} (v${version}, ${(fs.statSync(binary).size / 1048576).toFixed(1)} MiB)`);
