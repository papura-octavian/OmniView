// Drives the real app window with generated media: npm run test:ui
// Options: OMNIVIEW_TEST_ONLY=<regex> picks checks by name; OMNIVIEW_TEST_SHOTS=<folder> saves screenshots; Chromium switches such as --force-device-scale-factor=1.5 work too.
const { app, BrowserWindow, ClipboardItem, clipboard, dialog, nativeImage, screen, shell } = require('electron');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

// Never leave a window hanging around: stop on a setup error and after a minute at most
const abort = (err) => { console.log('ABORTED', err); app.exit(1); process.exit(1); };
process.on('uncaughtException', abort);
setTimeout(() => abort('took longer than 60 seconds'), 60000);

// Chromium still holds the profile when a run ends, so folders of earlier runs are removed here
for (const name of fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('omniview-ui-'))) {
  const dir = path.join(os.tmpdir(), name);
  try { if (Date.now() - fs.statSync(dir).mtimeMs > 5 * 60000) fs.rmSync(dir, { recursive: true, force: true }); } catch { /* in use */ }
}
// Chromium pauses silent videos in covered windows, which would make results depend on what else is on the screen
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'omniview-ui-'));
process.env.TEMP = process.env.TMP = work; // keeps the app's own temp files apart from an OmniView in use
app.setPath('userData', path.join(work, 'profile'));

const mediaDir = path.join(work, 'media');
fs.mkdirSync(mediaDir);
const ffmpeg = (name, ...args) => execFileSync(require('ffmpeg-static'), ['-v', 'error', '-y', ...args, path.join(mediaDir, name)]);
const pattern = (size, seconds = 0.04) => ['-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=25:duration=${seconds}`];
const tone = (seconds) => ['-f', 'lavfi', '-i', `sine=440:duration=${seconds}`];
ffmpeg('1-a photo with a name far too long for a narrow window, 20261221_101112.jpg', ...pattern('3000x2000'), '-frames:v', '1');
ffmpeg('2-scan.tiff', ...pattern('800x600'), '-frames:v', '1');
ffmpeg('3-clip.mp4', ...pattern('1280x720', 3), ...tone(3), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac');
ffmpeg('4-old.avi', ...pattern('640x480', 2), '-c:v', 'mpeg4');
ffmpeg('5-camera.ts', ...pattern('640x480', 2), '-c:v', 'libx264', '-pix_fmt', 'yuv420p');
ffmpeg('6-dolby.mkv', ...pattern('640x480', 4), ...tone(4), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'ac3');
fs.writeFileSync(path.join(mediaDir, '7-broken.png'), 'not an image');
const files = fs.readdirSync(mediaDir).sort();

process.argv.splice(1); // the test's own arguments are not files to open
require('../src/main.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let win;
const js = (code) => win.webContents.executeJavaScript(code, true);
async function until(code, what = code, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await js(code)) return;
    await sleep(30);
  }
  throw new Error('Timed out waiting for: ' + what + ' | ' + await js(`JSON.stringify({ file: state.file && state.file.name, type: state.type, index: state.index, fullscreen: !!document.fullscreenElement, inner: [innerWidth, innerHeight], screen: [screen.width, screen.height], toast: els.toast.textContent })`));
}
const show = (name) => `state.file && state.file.name === ${JSON.stringify(name)}`;
async function open(name) {
  const token = await js('state.loadToken');
  win.webContents.send('open-path', path.join(mediaDir, name));
  await until(`state.loadToken > ${token} && !state.loading && ${show(name)} && (state.type || !els.errorState.hidden) && els.busyOverlay.hidden`, 'opening ' + name);
}
async function key(keyCode, modifiers = []) {
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  await sleep(60);
}
async function shot(name) {
  if (!process.env.OMNIVIEW_TEST_SHOTS) return;
  fs.writeFileSync(path.join(process.env.OMNIVIEW_TEST_SHOTS, name + '.png'), (await win.webContents.capturePage()).toPNG());
}

// Everything visible must be inside the window, clear of the Windows buttons, and the media inside the viewport.
// A resize needs a moment to reach the page, so problems only count if they are still there after a second.
async function layout() {
  let problems;
  for (let i = 0; i < 20; i++) {
    problems = await layoutProblems();
    if (!problems.length) break;
    await sleep(50);
  }
  return problems;
}
const layoutProblems = () => js(`(() => {
  const box = (el) => el.getBoundingClientRect();
  const limit = navigator.windowControlsOverlay.getTitlebarAreaRect().right || innerWidth;
  const problems = [];
  for (const el of document.querySelectorAll('#toolbar button, #file-name, #file-counter')) {
    const r = box(el);
    if (r.width && (r.left < 0 || r.right > limit + 0.5)) problems.push((el.id || el.dataset.action) + ' is cut off');
    if (r.height > 34) problems.push((el.id || el.dataset.action) + ' wraps');
  }
  if (box(document.getElementById('file-name')).width < 40) problems.push('file name is not readable');
  for (const el of document.querySelectorAll('#video-bar > *')) {
    const r = box(el);
    if (r.width && (r.left < 0 || r.right > innerWidth + 0.5 || r.bottom > innerHeight + 0.5)) problems.push('video bar: ' + (el.id || el.dataset.action));
  }
  if (document.documentElement.scrollWidth > innerWidth) problems.push('page is wider than the window');
  if (state.type && state.fitMode) {
    const m = box(state.node), v = box(els.viewport);
    if (m.left < v.left - 1 || m.right > v.right + 1 || m.top < v.top - 1 || m.bottom > v.bottom + 1) problems.push('media does not fit');
  }
  return problems;
})()`);

const checks = {
  async 'layout holds at every window size'() {
    for (const name of [files[0], files[2]]) {
      await open(name);
      for (const [w, h] of [[1200, 800], [900, 600], [700, 500], [600, 400], [500, 350], [380, 300]]) {
        win.setSize(w, h);
        await sleep(150);
        assert.deepEqual(await layout(), [], `${name} at ${w}x${h}`);
        await shot(`${name[0]}-${w}`);
      }
      win.setSize(1000, 700);
    }
  },
  async 'the menu stays inside a small window and reaches every action'() {
    win.setSize(380, 300);
    await sleep(150);
    await js(`document.getElementById('btn-more').click()`);
    const r = await js(`(() => { const r = els.menu.getBoundingClientRect(); return [r.left >= 0, r.top >= 0, r.right <= innerWidth, r.bottom <= innerHeight, els.menu.querySelectorAll('button').length > 15]; })()`);
    assert.deepEqual(r, [true, true, true, true, true]);
    await key('Escape');
    assert.equal(await js('els.menu.hidden'), true);
    win.setSize(1000, 700);
  },
  async 'a window larger than the screen is pulled back after a resolution change'() {
    const area = screen.getDisplayMatching(win.getBounds()).workArea;
    win.setBounds({ x: area.x + 300, y: area.y + 200, width: area.width, height: area.height });
    screen.emit('display-metrics-changed', {}, screen.getPrimaryDisplay(), ['workArea']);
    await sleep(200);
    const b = win.getBounds(); // whole pixels at 150% can round up by one
    assert.ok(b.x >= area.x && b.y >= area.y && b.x + b.width <= area.x + area.width + 1 && b.y + b.height <= area.y + area.height + 1, JSON.stringify(b));
    win.setBounds({ x: area.x + 100, y: area.y + 50, width: 1000, height: 700 });
    await sleep(150);
  },
  async 'zoom, pan limits, rotation and mirroring'() {
    await open(files[0]);
    await key('1');
    assert.equal(await js('els.zoomLabel.textContent'), '100%');
    assert.ok(Math.abs(await js('state.node.getBoundingClientRect().width * devicePixelRatio') - 3000) < 1);
    await js('state.pan = { x: 1e6, y: 1e6 }; applyTransform()');
    assert.ok(Math.abs(await js('state.node.getBoundingClientRect().left - els.viewport.getBoundingClientRect().left')) <= 1);
    await key('0');
    await key('R');
    await key('H');
    assert.deepEqual(await layout(), []);
    assert.deepEqual(await js('[state.rotation, state.flipped]'), [90, true]);
  },
  async 'copy keeps the rotation'() {
    await open(files[0]);
    await key('R');
    // Put back afterwards what the person running this had copied
    const [item] = await clipboard.read();
    const before = {};
    for (const type of ['text/plain', 'text/html', 'image/png']) {
      if (item && item.types.includes(type)) before[type] = await item.getType(type);
    }
    await key('C', ['control']);
    await until(`els.toast.textContent === 'Copied to clipboard'`);
    const [copied] = await clipboard.read();
    const png = Buffer.from(await (await copied.getType('image/png')).arrayBuffer());
    if (Object.keys(before).length) await clipboard.write([new ClipboardItem(before)]);
    else clipboard.clear();
    assert.deepEqual(nativeImage.createFromBuffer(png).getSize(), { width: 2000, height: 3000 });
  },
  async 'arrow keys browse the folder, wrap around and prepare the neighbours'() {
    await open(files[0]);
    await until('prepared.size >= 2', 'neighbours prepared');
    await key('Right');
    await until(`${show(files[1])} && state.type === 'raster'`);
    assert.equal(await js('els.fileCounter.textContent'), `2 / ${files.length}`);
    await key('Left');
    await until(show(files[0]));
    await key('Left');
    await until(show(files[files.length - 1]));
  },
  async 'a damaged file shows a message and does not stop browsing'() {
    await until('!els.errorState.hidden');
    await shot('broken');
    await key('Left');
    await until(`${show(files[5])} && state.type === 'video'`);
  },
  async 'a video with AC-3 sound is repaired while it plays'() {
    await until(`/transcode/.test(els.video.currentSrc) && !els.video.paused`, 'sound repaired');
    assert.equal(await js('state.streams.audio'), 'ac3');
  },
  async 'AVI is converted and TS is rewrapped'() {
    for (const name of [files[3], files[4]]) {
      await open(name);
      assert.equal(await js('state.type'), 'video');
      assert.ok(await js('els.video.duration > 1.5 && els.video.videoWidth === 640'));
    }
  },
  async 'video controls: pause, seek, volume, save frame'() {
    await open(files[2]);
    await until('!els.video.paused');
    await key('Space');
    assert.equal(await js('els.video.paused'), true);
    await js('seekTo(1); seekTo(1.5); seekTo(2)');
    await until('!els.video.seeking && nextSeek === null');
    assert.ok(Math.abs(await js('els.video.currentTime') - 2) < 0.05);
    await key('M');
    assert.equal(await js('els.video.muted'), true);
    await key('M');
    assert.ok(await js(`renderImage('jpeg').then((d) => d.length > 5000)`));
  },
  async 'full screen uses the whole screen and hides the bars'() {
    const before = await js('innerWidth');
    await js('toggleFullscreen()');
    await until('document.fullscreenElement');
    await sleep(300);
    assert.equal(win.isFullScreen(), true);
    assert.equal(await js('innerWidth'), win.getBounds().width);
    await sleep(300);
    assert.deepEqual(await js('[els.viewport.clientWidth === innerWidth, els.viewport.clientHeight === innerHeight]'), [true, true]);
    await js('wakeBars()');
    await until(`document.body.classList.contains('idle')`);
    await sleep(300);
    await shot('fullscreen');
    await js('toggleFullscreen()');
    await until(`!document.fullscreenElement && innerWidth === ${before}`);
    await sleep(300);
    assert.deepEqual(await layout(), []);
  },
  async 'save writes the picture as shown'() {
    const target = path.join(work, 'saved.jpg');
    dialog.showSaveDialog = async (_win, options) => {
      assert.equal(options.defaultPath, '2-scan.jpg');
      return { canceled: false, filePath: target };
    };
    await open(files[1]);
    await key('R');
    await key('S', ['control', 'shift']);
    await until(`els.toast.textContent.startsWith('Saved: ')`);
    assert.deepEqual(nativeImage.createFromPath(target).getSize(), { width: 600, height: 800 });
  },
  async 'the slideshow moves on by itself'() {
    await open(files[0]);
    await key('S');
    await until(show(files[1]));
    await key('S');
    assert.equal(await js('state.slideshow'), false);
  },
  async 'info panel'() {
    await open(files[2]);
    await key('I');
    await until('state.streams');
    assert.match(await js('els.infoPanel.textContent'), /1280 × 720.*H264, 25 fps.*AAC/);
    await key('I');
  },
  async 'deleting a playing video shows the next file, and the last one leaves an empty window'() {
    const dir = path.join(work, 'delete');
    fs.mkdirSync(dir);
    for (const [from, to] of [[files[2], 'a.mp4'], [files[1], 'b.tiff']]) fs.copyFileSync(path.join(mediaDir, from), path.join(dir, to));
    dialog.showMessageBox = async () => ({ response: 0 });
    shell.trashItem = async (p) => fs.rmSync(p); // fails like the real one if the file is still open, without filling the Recycle Bin
    win.webContents.send('open-path', path.join(dir, 'a.mp4'));
    await until(`${show('a.mp4')} && !state.loading && state.files.length === 2`);
    await key('Delete');
    await until(`${show('b.tiff')} && !state.loading`);
    assert.equal(await js('els.fileCounter.textContent'), '');
    await key('Delete');
    await until('!state.file && !els.emptyState.hidden');
    assert.deepEqual(fs.readdirSync(dir), []);
  }
};

app.whenReady().then(async () => {
  let failed = 0;
  try {
    while (!BrowserWindow.getAllWindows().length) await sleep(20);
    win = BrowserWindow.getAllWindows()[0];
    win.webContents.on('console-message', (e) => { if (e.level === 'error') { failed++; console.log('  page error:', e.message); } });
    if (win.webContents.isLoading()) await new Promise((r) => win.webContents.once('did-finish-load', r));
    await sleep(300);
    console.log('scale factor', await js('devicePixelRatio'));
    await shot('empty');
    const only = new RegExp(process.env.OMNIVIEW_TEST_ONLY || '');
    for (const [name, check] of Object.entries(checks).filter(([n]) => only.test(n))) {
      try {
        await check();
        console.log('ok   ' + name);
      } catch (err) {
        failed++;
        console.log(`FAIL ${name}\n     ${err.message}`);
      }
    }
  } catch (err) {
    failed++;
    console.log(err);
  }
  app.once('quit', () => { try { fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 }); } catch { /* profile still in use */ } });
  process.exitCode = failed ? 1 : 0;
  app.exit(process.exitCode);
});
