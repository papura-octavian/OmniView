// Compiles the Explorer thumbnail handler. electron-builder runs it before packaging ("beforePack" in package.json);
// it can also be run by hand: node native/build.js
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const OUTPUT = path.join(__dirname, 'out', 'omniview-thumbnails.dll');

function build() {
  fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
  try {
    execFileSync('g++', [
      '-std=c++17', '-O2', '-Wall', '-Wextra', '-fno-exceptions', '-fno-rtti',
      // Static: the DLL must not need any MinGW runtime file on the user's PC
      '-shared', '-static', '-s',
      path.join(__dirname, 'thumbnail-provider.cpp'), path.join(__dirname, 'thumbnail-provider.def'),
      '-o', OUTPUT, '-luuid', '-lgdi32', '-luser32'
    ], { stdio: 'inherit' });
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error('g++ (MinGW-w64, 64-bit) must be in PATH to build the thumbnail handler');
    throw err;
  }
  return OUTPUT;
}

module.exports = build; // electron-builder passes its context, which is not needed
if (require.main === module) console.log(build());
