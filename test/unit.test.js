// Fast tests for the logic that does not need a window: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const view = require('../src/renderer/view-math');
const { fileKind, needsConversion, toFileUrl } = require('../src/formats');
const { MIN_SIZE, clampBounds, defaultBounds, readState, writeState } = require('../src/window-state');
const { ffmpegPath, parseProbe, chooseMode, buildArgs } = require('../src/video');
const { createDecoderPool } = require('../src/decoder-pool');
const thumbnail = require('../src/thumbnail');

const photo = { width: 4000, height: 3000, rotation: 0 };

test('fit shows the whole media and never enlarges it', () => {
  assert.equal(view.fitZoom(photo, { width: 800, height: 600 }, 1), 0.2);
  assert.equal(view.fitZoom({ ...photo, rotation: 90 }, { width: 600, height: 800 }, 1), 0.2);
  assert.equal(view.fitZoom({ width: 100, height: 50, rotation: 0 }, { width: 800, height: 600 }, 1), 1);
});

test('100% is one media pixel per physical pixel at any Windows scaling', () => {
  assert.deepEqual(view.displaySize({ width: 300, height: 150, rotation: 0 }, 1, 1.5), { w: 200, h: 100 });
});

test('panning stops at the edges and small media stays centred', () => {
  const size = { w: 1000, h: 400 };
  assert.deepEqual(view.clampPan({ x: 999, y: 50 }, size, { width: 600, height: 500 }), { x: 200, y: 0 });
});

test('zooming keeps the point under the cursor in place', () => {
  const pan = view.zoomPan({ x: 10, y: 0 }, { x: 110, y: 0 }, 1, 2);
  // the point was 100px right of the media centre, so it must be 200px right of the new one
  assert.equal(110 - pan.x, 200);
});

test('the top-left corner lands on a physical pixel', () => {
  const centre = view.snapCentre(801, 200, 0, 1.25);
  const corner = (centre - 100) * 1.25;
  assert.ok(Math.abs(corner - Math.round(corner)) < 1e-9);
});

test('time and size formatting', () => {
  assert.deepEqual([0, 65, 3725, NaN].map(view.formatTime), ['0:00', '1:05', '1:02:05', '0:00']);
  assert.deepEqual([500, 1536, 48 * 1024 * 1024, 300 * 1024].map(view.formatBytes), ['500 B', '1.5 KB', '48.0 MB', '300 KB']);
});

test('file kinds', () => {
  assert.deepEqual(['a.HEIC', 'a.tif', 'a.JPG', 'a.mkv', 'a.txt'].map(fileKind), ['heif', 'tiff', 'image', 'video', 'unknown']);
  assert.equal(needsConversion('a.avi'), true);
  assert.equal(needsConversion('a.mp4'), false);
  assert.match(toFileUrl(path.resolve('a#b 1.png'), '5-6'), /a%23b%201\.png\?v=5-6$/);
});

test('the window always fits inside the visible screen', () => {
  const small = { x: 0, y: 0, width: 1024, height: 600 };
  const first = defaultBounds(small);
  assert.ok(first.width <= small.width && first.height <= small.height);
  assert.deepEqual(clampBounds({ x: 900, y: 500, width: 1200, height: 800 }, small), small);
  // left on a monitor that is gone
  assert.deepEqual(clampBounds({ x: -1500, y: 10, width: 800, height: 500 }, small), { x: 0, y: 10, width: 800, height: 500 });
  assert.equal(clampBounds({ x: 0, y: 0, width: 10, height: 10 }, small).width, MIN_SIZE.width);
});

test('a missing or damaged window state is ignored', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'omniview-test-')), 'state.json');
  assert.deepEqual(readState(file), { bounds: null, maximized: false });
  fs.writeFileSync(file, '{"bounds":{"x":1}}');
  assert.equal(readState(file).bounds, null);
  const state = { bounds: { x: 1, y: 2, width: 700, height: 500 }, maximized: true };
  writeState(file, state);
  assert.deepEqual(readState(file), state);
});

const PROBE = `Input #0, matroska,webm, from 'a.mkv':
  Duration: 01:02:03.50, start: 0.000000, bitrate: 5000 kb/s
  Stream #0:0(eng): Video: hevc (Main 10), yuv420p10le(tv), 3840x2160, 23.98 fps, 23.98 tbr (default)
  Stream #0:1(eng): Audio: ac3, 48000 Hz, 5.1(side), fltp, 640 kb/s (default)`;

test('ffmpeg stream description', () => {
  assert.deepEqual(parseProbe(PROBE), { duration: 3723.5, video: 'hevc', audio: 'ac3', fps: 23.98 });
  assert.deepEqual(parseProbe('garbage'), { duration: 0, video: null, audio: null, fps: null });
});

test('videos are rewrapped when possible and converted otherwise', () => {
  assert.equal(chooseMode({ video: 'hevc', audio: 'ac3' }, 'a.mkv', 'auto'), 'remux');
  assert.equal(chooseMode({ video: 'hevc', audio: 'ac3' }, 'a.mkv', 'transcode'), 'transcode');
  assert.equal(chooseMode({ video: 'hevc', audio: 'aac' }, 'a.mp4', 'auto'), 'transcode');
  assert.equal(chooseMode({ video: 'h264', audio: 'ac3' }, 'a.mp4', 'auto'), 'remux');
  assert.equal(chooseMode({ video: 'mpeg4', audio: 'mp3' }, 'a.avi', 'auto'), 'transcode');
  const args = buildArgs('in.mkv', 'out.mp4', { video: 'hevc', audio: 'ac3' }, 'remux').join(' ');
  assert.match(args, /-c:v copy -tag:v hvc1 -c:a aac/);
});

test('decoder pool: urgent work first, stale prefetches dropped, idle threads released', async () => {
  const workerFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'omniview-test-')), 'worker.js');
  fs.writeFileSync(workerFile, `const { parentPort } = require('worker_threads');
    parentPort.on('message', ({ filePath }) => setTimeout(() => {
      if (filePath === 'crash') throw new Error('boom');
      parentPort.postMessage(filePath === 'bad' ? { error: 'bad file' } : { name: filePath });
    }, 40));`);
  const pool = createDecoderPool({ size: 1, idleMs: 60, workerFile });
  const first = pool.run('a', 'a', 'heif');
  const same = pool.run('a', 'a', 'heif');
  assert.equal(first, same, 'the same file is decoded once');
  const dropped = assert.rejects(pool.run('b', 'b', 'heif'), /superseded/);
  const wanted = pool.run('c', 'c', 'heif');
  pool.promote('c');
  await dropped;
  assert.equal((await wanted).name, 'c');
  await assert.rejects(pool.run('bad', 'bad', 'heif', { urgent: true }), /bad file/);
  await assert.rejects(pool.run('crash', 'crash', 'heif', { urgent: true }), /boom/);
  assert.equal((await pool.run('d', 'd', 'heif')).name, 'd', 'a crashed thread is replaced');
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(pool.stats(), { idle: 0, running: 0, queued: 0 });
  pool.terminate();
});

test('thumbnails fit the requested size and are never enlarged', () => {
  assert.deepEqual(thumbnail.fitSize(4000, 3000, 256), { width: 256, height: 192 });
  assert.deepEqual(thumbnail.fitSize(100, 50, 256), { width: 100, height: 50 });
  assert.deepEqual(thumbnail.fitSize(10000, 10, 256), { width: 256, height: 1 });
});

test('thumbnail pixels are averaged into premultiplied BGRA', () => {
  // red next to blue, one of them fully transparent the second time
  const opaque = thumbnail.shrink(Buffer.from([255, 0, 0, 255, 0, 0, 255, 255]), 2, 1, 1);
  assert.deepEqual([...opaque.data], [128, 0, 128, 255]);
  const half = thumbnail.shrink(Buffer.from([255, 0, 0, 255, 0, 0, 255, 0]), 2, 1, 1);
  assert.deepEqual([...half.data], [0, 0, 128, 128]);
});

test('a cut-off ffmpeg picture is refused', () => {
  const header = 'P7\nWIDTH 2\nHEIGHT 1\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n';
  assert.equal(thumbnail.parsePam(Buffer.from(`${header}12345678`)).width, 2);
  assert.equal(thumbnail.parsePam(Buffer.from(`${header}1234567`)), null);
  assert.equal(thumbnail.parsePam(Buffer.alloc(0)), null);
});

test('a thumbnail is made from a real video, and a disguised playlist is not followed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omniview-test-'));
  const clip = path.join(dir, "it's 100% [a].mp4");
  // Shorter than the 1 s the generator first seeks to
  execFileSync(ffmpegPath, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=red:size=640x360:rate=10:duration=0.5', '-c:v', 'libx265', '-x265-params', 'log-level=none', clip]);
  const { width, height, data } = await thumbnail.createThumbnail(clip, 128);
  assert.deepEqual([width, height, data.length], [128, 72, 128 * 72 * 4]);
  assert.ok(data[2] > 200 && data[0] < 40 && data[3] === 255, 'red, in BGRA order');

  const playlist = path.join(dir, 'playlist.mp4');
  fs.writeFileSync(playlist, `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\n${clip}\n#EXT-X-ENDLIST\n`);
  await assert.rejects(thumbnail.createThumbnail(playlist, 128), /could not read/);
});

test('a JPEG named .heic still gets a thumbnail', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omniview-test-'));
  execFileSync(ffmpegPath, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=blue:size=300x200', '-frames:v', '1', path.join(dir, 'a.jpg')]);
  fs.renameSync(path.join(dir, 'a.jpg'), path.join(dir, 'a.heic'));
  const { width, height } = await thumbnail.createThumbnail(path.join(dir, 'a.heic'), 150);
  assert.deepEqual([width, height], [150, 100]);
});

test('the installer only registers thumbnails for formats the app supports', () => {
  const script = fs.readFileSync(path.join(__dirname, '..', 'build', 'installer.nsh'), 'utf8');
  const extensions = [...script.matchAll(/\$\{ACTION\} "(\w+)"/g)].map((m) => m[1]);
  assert.ok(extensions.includes('heic') && extensions.includes('mp4'));
  assert.deepEqual(extensions.filter((ext) => fileKind(`a.${ext}`) === 'unknown'), []);
});
