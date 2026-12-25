#!/usr/bin/env node
// Single place to bump / verify the Helm version across all packages.
//   node scripts/set-version.mjs X.Y.Z        update every version
//   node scripts/set-version.mjs --check TAG   fail if anything differs from TAG (vX.Y.Z or X.Y.Z)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// TILLR_VERSION_ROOT lets tests run the script against a fixture copy of the repo.
const root = process.env.TILLR_VERSION_ROOT
  ? path.resolve(process.env.TILLR_VERSION_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?$/;
const lockKeys = (pjs) => ['', ...pjs.slice(1).map((p) => path.dirname(p))];

const file = (p) => path.join(root, p);
const read = (p) => fs.readFileSync(file(p), 'utf8');

const packageJsons = ['package.json', ...fs.readdirSync(file('packages'))
  .map((d) => `packages/${d}/package.json`)
  .filter((p) => fs.existsSync(file(p)))];

/** Each target: read() returns the current value(s), write(v) rewrites the file. */
function targets() {
  const out = [];
  for (const p of packageJsons) {
    out.push({
      name: `${p} version`,
      read: () => [JSON.parse(read(p)).version],
      write: (v) => rewriteJson(p, (j) => { j.version = v; }),
    });
    const deps = JSON.parse(read(p)).dependencies ?? {};
    if (deps['@tillr/shared'] !== undefined) {
      out.push({
        name: `${p} @tillr/shared pin`,
        read: () => [JSON.parse(read(p)).dependencies['@tillr/shared']],
        write: (v) => rewriteJson(p, (j) => { j.dependencies['@tillr/shared'] = v; }),
      });
    }
  }
  for (const [dir, crate] of [['desktop', 'tillr'], ['tui', 'lazytillr']]) {
    out.push(regexTarget(`${dir}/Cargo.toml`, /(\[package\]\r?\n(?:(?!\r?\n\[)[\s\S])*?\r?\nversion = ")([^"]+)(")/, 'Cargo.toml'));
    out.push(regexTarget(
      `${dir}/Cargo.lock`,
      new RegExp(`(\\[\\[package\\]\\]\\r?\\nname = "${crate}"\\r?\\nversion = ")([^"]+)(")`),
      'Cargo.lock',
    ));
  }
  out.push(regexTarget('packaging/dist.toml', /(\[package\]\r?\n(?:(?!\r?\n\[)[\s\S])*?\r?\nversion = ")([^"]+)(")/, 'dist.toml'));
  out.push(regexTarget('packages/daemon/src/version.ts', /(: '\s*)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)(';)/, 'daemon version fallback'));
  out.push(regexTarget('packages/mobile/android/app/build.gradle', /(versionName ")([^"]+)(")/, 'versionName'));
  out.push({
    name: 'build.gradle versionCode',
    read: () => [String(readVersionCode())],
    write: (v) => replaceIn('packages/mobile/android/app/build.gradle', /(versionCode )(\d+)()/, String(versionCode(v))),
    expected: (v) => String(versionCode(v)),
  });
  return out;
}

// versionCode = (X*10000 + Y*100 + Z) * 100 + (N for X.Y.Z-beta.N, 1..98; 99 for a stable release).
// Monotonic: previous stable < X.Y.Z-beta.N < X.Y.Z-beta.(N+1) < X.Y.Z stable.
const versionCode = (v) => {
  const [, x, y, z, n] = v.match(SEMVER).map((p) => (p === undefined ? p : Number(p)));
  return (x * 10000 + y * 100 + z) * 100 + (n ?? 99);
};
const readVersionCode = () => {
  const m = read('packages/mobile/android/app/build.gradle').match(/versionCode (\d+)/);
  if (!m) throw new Error('versionCode not found in build.gradle');
  return m[1];
};

function regexTarget(p, re, label) {
  return {
    name: `${p} ${label}`,
    read: () => {
      const m = read(p).match(re);
      if (!m) throw new Error(`pattern not found in ${p}`);
      return [m[2]];
    },
    write: (v) => replaceIn(p, re, v),
  };
}

function replaceIn(p, re, value) {
  const src = read(p);
  if (!re.test(src)) throw new Error(`pattern not found in ${p}`);
  fs.writeFileSync(file(p), src.replace(re, (_, a, _old, c) => `${a}${value}${c}`));
}

function rewriteJson(p, fn) {
  const raw = read(p);
  const json = JSON.parse(raw);
  fn(json);
  fs.writeFileSync(file(p), `${JSON.stringify(json, null, 2)}\n`);
}

function main(argv) {
  const check = argv[0] === '--check';
  const arg = check ? argv[1] : argv[0];
  if (!arg) {
    console.error('usage: set-version.mjs X.Y.Z[-beta.N] | --check vX.Y.Z');
    return 2;
  }
  const version = arg.replace(/^v/, '');
  if (!SEMVER.test(version)) {
    console.error(`invalid version "${arg}" (expected X.Y.Z or X.Y.Z-beta.N)`);
    return 2;
  }
  const [, , minor, patch, beta] = version.match(SEMVER).map((p) => (p === undefined ? p : Number(p)));
  if (minor >= 100 || patch >= 100 || (beta !== undefined && (beta < 1 || beta > 98))) {
    console.error(`minor and patch must be < 100 and beta.N in 1..98 (versionCode): ${version}`);
    return 2;
  }
  const all = targets();
  if (!check) {
    for (const t of all) t.write(version);
    // package-lock.json mirrors workspace versions; refresh it without touching deps.
    syncPackageLock(version);
    console.log(`Updated ${all.length} version fields to ${version}`);
    return 0;
  }
  let bad = 0;
  for (const t of all) {
    const want = t.expected ? t.expected(version) : version;
    for (const got of t.read()) {
      if (got !== want) {
        console.error(`MISMATCH ${t.name}: found ${got}, expected ${want}`);
        bad++;
      }
    }
  }
  for (const got of lockVersions()) {
    if (got.version !== version) {
      console.error(`MISMATCH package-lock.json ${got.key}: found ${got.version}, expected ${version}`);
      bad++;
    }
  }
  if (bad) return 1;
  console.log(`All versions match ${version}`);
  return 0;
}

function lockVersions() {
  const lock = JSON.parse(read('package-lock.json'));
  const out = [];
  if (lock.version !== undefined) out.push({ key: '(top-level)', version: lock.version });
  for (const k of lockKeys(packageJsons)) {
    const entry = lock.packages?.[k];
    if (!entry) continue;
    out.push({ key: k || '(root)', version: entry.version });
    const pin = entry.dependencies?.['@tillr/shared'];
    if (pin !== undefined) out.push({ key: `${k || '(root)'} @tillr/shared pin`, version: pin });
  }
  return out;
}

function syncPackageLock(version) {
  const lock = JSON.parse(read('package-lock.json'));
  if (lock.version !== undefined) lock.version = version;
  for (const k of lockKeys(packageJsons)) {
    if (lock.packages?.[k]) lock.packages[k].version = version;
    const deps = lock.packages?.[k]?.dependencies;
    if (deps?.['@tillr/shared'] !== undefined) deps['@tillr/shared'] = version;
  }
  fs.writeFileSync(file('package-lock.json'), `${JSON.stringify(lock, null, 2)}\n`);
}

process.exit(main(process.argv.slice(2)));
