'use strict';

// Copies ../web into build/web so electron-builder can bundle it as
// resources/web inside the packaged app.
const fs = require('fs');
const path = require('path');

const src = path.resolve(__dirname, '..', '..', 'web');
const dest = path.resolve(__dirname, '..', 'build', 'web');

fs.rmSync(dest, { recursive: true, force: true });
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.cpSync(src, dest, { recursive: true });
console.log(`Copied ${src} -> ${dest}`);
