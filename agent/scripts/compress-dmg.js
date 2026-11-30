'use strict';

// macOS only: re-compress the built .dmg files with LZMA (ULMO format).
// That's ~25-30% smaller than electron-builder's default zlib DMGs.
// ULMO needs macOS 10.15+, and the app itself needs macOS 12+, so every Mac
// that can run the app can open the DMG.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

if (process.platform !== 'darwin') process.exit(0);

const dist = path.join(__dirname, '..', 'dist');
if (!fs.existsSync(dist)) process.exit(0);

for (const name of fs.readdirSync(dist).filter((f) => f.endsWith('.dmg'))) {
  const src = path.join(dist, name);
  const tmp = path.join(dist, `${name}.tmp.dmg`);
  const before = fs.statSync(src).size;
  fs.rmSync(tmp, { force: true });
  execFileSync('hdiutil', ['convert', src, '-format', 'ULMO', '-o', tmp, '-quiet']);
  fs.renameSync(tmp, src);
  fs.rmSync(`${src}.blockmap`, { force: true }); // no longer matches; not used (no auto-update)
  const after = fs.statSync(src).size;
  console.log(`${name}: ${(before / 1e6).toFixed(1)} MB -> ${(after / 1e6).toFixed(1)} MB`);
}
