'use strict';

const { MIN_ZOOM, MAX_ZOOM, clamp, displaySize, fitZoom, clampPan, zoomPan, snapCentre, formatTime, formatBytes } = window.viewMath;
const $ = (id) => document.getElementById(id);

const els = {
  viewport: $('viewport'),
  stage: $('stage'),
  video: $('video'),
  videoBar: $('video-bar'),
  seek: $('seek'),
  volume: $('volume'),
  emptyState: $('empty-state'),
  errorState: $('error-state'),
  infoPanel: $('info-panel'),
  dropOverlay: $('drop-overlay'),
  busyOverlay: $('busy-overlay'),
  busyText: $('busy-text'),
  progressBar: $('progress-bar'),
  progressWrap: document.querySelector('.progress'),
  toast: $('toast'),
  fileName: $('file-name'),
  fileCounter: $('file-counter'),
  zoomLabel: $('zoom-label'),
  menu: $('menu'),
  btnMore: $('btn-more'),
  shortcuts: $('shortcuts')
};

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const SLIDE_MS = 4000;
const FIT_MARGIN = 8;

const state = {
  file: null, // what file:load returned for the current file
  type: null, // 'raster' | 'image' | 'video', or null while nothing is on screen
  node: null, // the element on the stage: <canvas>, <img> or the <video>
  mediaW: 0,
  mediaH: 0,
  files: [],
  index: -1,
  direction: 1,
  zoom: 1,
  fitMode: true,
  rotation: 0,
  flipped: false,
  pan: { x: 0, y: 0 },
  view: { width: 0, height: 0 },
  streams: null, // ffmpeg's description of the current video
  loadToken: 0,
  loading: false,
  converting: false,
  slideshow: false
};

// ---------- messages ----------

let toastTimer = null;
function showToast(message, kind = 'error', ms = 5000) {
  els.toast.textContent = message;
  els.toast.className = kind;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { els.toast.hidden = true; }, ms);
}

// Electron wraps errors from the main process as "Error invoking remote method 'x': Error: message"
function errorText(err) {
  return String((err && err.message) || err).replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '');
}

let busyTimer = null;
function setBusy(text, { determinate = false, delay = 0 } = {}) {
  clearTimeout(busyTimer);
  if (text === null) {
    els.busyOverlay.hidden = true;
    return;
  }
  const show = () => {
    els.busyText.textContent = text;
    els.progressBar.style.width = determinate ? '0%' : '';
    els.progressWrap.classList.toggle('indeterminate', !determinate);
    els.busyOverlay.hidden = false;
  };
  if (delay) busyTimer = setTimeout(show, delay);
  else show();
}

// ---------- zoom / pan / layout ----------

const media = () => ({ width: state.mediaW, height: state.mediaH, rotation: state.rotation });

function currentZoom() {
  if (!state.fitMode) return state.zoom;
  return fitZoom(media(), state.view, devicePixelRatio, document.fullscreenElement ? 0 : FIT_MARGIN);
}

function applyTransform() {
  if (!state.type) {
    els.zoomLabel.textContent = '–';
    els.viewport.classList.remove('pannable');
    return;
  }
  const dpr = devicePixelRatio;
  const zoom = currentZoom();
  const size = displaySize(media(), zoom, dpr);
  state.pan = clampPan(state.pan, size, state.view);
  const cx = snapCentre(state.view.width, size.w, state.pan.x, dpr);
  const cy = snapCentre(state.view.height, size.h, state.pan.y, dpr);
  const scale = zoom / dpr;
  els.stage.style.transform =
    `translate(${cx}px, ${cy}px) scale(${state.flipped ? -scale : scale}, ${scale}) rotate(${state.rotation}deg) ` +
    `translate(${-state.mediaW / 2}px, ${-state.mediaH / 2}px)`;
  els.zoomLabel.textContent = Math.round(zoom * 100) + '%';
  els.viewport.classList.toggle('pannable', size.w > state.view.width + 1 || size.h > state.view.height + 1);
}

function fitToWindow() {
  state.fitMode = true;
  state.pan = { x: 0, y: 0 };
  applyTransform();
}

// `point` is in client coordinates; without one the view zooms around its centre.
function setZoom(zoom, point) {
  if (!state.type) return;
  const oldZoom = currentZoom();
  const newZoom = clamp(zoom, Math.min(MIN_ZOOM, oldZoom), MAX_ZOOM);
  let pivot = { x: 0, y: 0 };
  if (point) {
    const rect = els.viewport.getBoundingClientRect();
    pivot = { x: point.x - rect.left - rect.width / 2, y: point.y - rect.top - rect.height / 2 };
  }
  state.pan = zoomPan(state.pan, pivot, oldZoom, newZoom);
  state.zoom = newZoom;
  state.fitMode = false;
  applyTransform();
}

function rotate() {
  // Always clockwise on screen, mirrored or not
  state.rotation = (state.rotation + (state.flipped ? 270 : 90)) % 360;
  applyTransform();
}

// Follows every change of the available space: window size, resolution, scaling, full screen, video bar
new ResizeObserver(([entry]) => {
  state.view = { width: entry.contentRect.width, height: entry.contentRect.height };
  applyTransform();
}).observe(els.viewport);
window.addEventListener('resize', applyTransform); // the scaling can change while the size in CSS pixels does not

els.viewport.addEventListener('wheel', (e) => {
  if (!state.type) return;
  e.preventDefault();
  // Proportional to the scroll distance, so trackpads zoom smoothly and a mouse notch is about 16%
  const delta = clamp(e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY, -300, 300);
  setZoom(currentZoom() * Math.exp(-delta * 0.0015), { x: e.clientX, y: e.clientY });
}, { passive: false });

let drag = null;
els.viewport.addEventListener('pointerdown', (e) => {
  if (!state.type || e.button !== 0 || e.target.closest('#info-panel, #toast, #busy-overlay, button')) return;
  drag = { x: e.clientX, y: e.clientY, pan: state.pan, moved: false };
  els.viewport.setPointerCapture(e.pointerId);
});
els.viewport.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.x;
  const dy = e.clientY - drag.y;
  if (!drag.moved && Math.hypot(dx, dy) < 4) return;
  drag.moved = true;
  els.viewport.classList.add('panning');
  state.pan = { x: drag.pan.x + dx, y: drag.pan.y + dy };
  applyTransform();
});
function endDrag(e) {
  const click = drag && !drag.moved && e.type === 'pointerup';
  drag = null;
  els.viewport.classList.remove('panning');
  if (click && state.type === 'video') togglePlay();
}
els.viewport.addEventListener('pointerup', endDrag);
els.viewport.addEventListener('pointercancel', endDrag);

els.viewport.addEventListener('dblclick', (e) => {
  if (!state.type || e.target.closest('#info-panel, #toast, #busy-overlay, button')) return;
  if (state.type === 'video') toggleFullscreen();
  else if (state.fitMode) setZoom(1, { x: e.clientX, y: e.clientY });
  else fitToWindow();
});

// ---------- preparing images ----------

// The current image and its neighbours, decoded and ready to go on the stage: path -> { version, type, ready, promise }
const prepared = new Map();

async function decodeRaster(file, urgent) {
  const { width, height, data } = await window.api.decode(file.path, file.version, urgent);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  // View the received buffer directly instead of copying tens of megabytes again
  const pixels = new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength);
  canvas.getContext('2d').putImageData(new ImageData(pixels, width, height), 0, 0);
  return { node: canvas, width, height };
}

async function decodeNative(file) {
  const img = new Image();
  img.alt = '';
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = () => reject(new Error('The image could not be decoded'));
    img.src = file.url;
  });
  // Finish decoding before showing, so large photos do not appear in stripes
  await img.decode().catch(() => {});
  // An SVG without its own size reports 0
  return { node: img, width: img.naturalWidth || 1024, height: img.naturalHeight || 1024 };
}

function prepareImage(file, urgent) {
  let entry = prepared.get(file.path);
  if (entry && entry.version === file.version) {
    if (urgent && !entry.ready && entry.type === 'raster') window.api.promote(file.path, file.version);
    return entry.promise;
  }
  entry = { version: file.version, type: file.type, ready: false };
  entry.promise = (file.type === 'raster' ? decodeRaster(file, urgent) : decodeNative(file)).then((item) => {
    entry.ready = true;
    return item;
  }, (err) => {
    if (prepared.get(file.path) === entry) prepared.delete(file.path);
    throw err;
  });
  prepared.set(file.path, entry);
  return entry.promise;
}

function wrapIndex(i) {
  const n = state.files.length;
  return ((i % n) + n) % n;
}

async function prefetchNeighbours() {
  const token = state.loadToken;
  const n = state.files.length;
  const around = n > 1
    // Two ahead in the direction the user is browsing, one behind
    ? [state.direction, -state.direction, state.direction * 2].map((d) => state.files[wrapIndex(state.index + d)])
    : [];
  const keep = new Set([state.file.path, ...around]);
  for (const p of prepared.keys()) if (!keep.has(p)) prepared.delete(p);
  for (const p of around) {
    if (p === state.file.path) continue;
    const file = await window.api.loadFile(p).catch(() => null);
    if (token !== state.loadToken) return;
    if (file && file.type !== 'video') prepareImage(file, false).catch(() => {});
  }
}

// ---------- loading ----------

function unloadVideo() {
  if (!els.video.hasAttribute('src')) return;
  els.video.onloadedmetadata = els.video.onerror = null;
  els.video.pause();
  els.video.removeAttribute('src');
  els.video.load();
}

function clearStage() {
  if (state.type !== 'video' && state.node) state.node.remove();
  els.video.hidden = true;
  els.videoBar.hidden = true;
  if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
  unloadVideo();
  state.type = null;
  state.node = null;
}

// Puts a decoded image or the video on the stage and resets the view.
function showMedia(type, node, width, height) {
  state.type = type;
  state.node = node;
  state.mediaW = width;
  state.mediaH = height;
  node.style.width = width + 'px';
  node.style.height = height + 'px';
  if (type !== 'video') els.stage.append(node);
  node.hidden = false;
  els.videoBar.hidden = type !== 'video';
  state.rotation = 0;
  state.flipped = false;
  // The video bar takes its space from the viewport: measure now rather than draw one frame at the old size
  state.view = { width: els.viewport.clientWidth, height: els.viewport.clientHeight };
  fitToWindow();
}

function updateHeader() {
  const name = state.file ? state.file.name : 'OmniView';
  els.fileName.textContent = name;
  els.fileName.title = state.file ? state.file.path : '';
  document.title = state.file ? `${name} - OmniView` : 'OmniView';
  els.fileCounter.textContent = state.files.length > 1 ? `${state.index + 1} / ${state.files.length}` : '';
}

function setCurrentFile(file) {
  state.file = file;
  state.streams = null;
  els.emptyState.hidden = !!file;
  els.errorState.hidden = true;
  updateHeader();
}

async function refreshSiblings() {
  if (!state.file || state.loading) return;
  const token = state.loadToken;
  const { files, index } = await window.api.siblings(state.file.path);
  // The user moved on meanwhile: this index belongs to the previous file
  if (token !== state.loadToken) return;
  state.files = files;
  state.index = index;
  updateHeader();
  updateActions();
}

async function loadPath(filePath, { fromList = false } = {}) {
  const token = ++state.loadToken;
  const stale = () => token !== state.loadToken;
  state.loading = true;
  clearTimeout(slideTimer);
  // A conversion for the file we are leaving would only burn CPU now
  if (state.converting) {
    state.converting = false;
    window.api.cancelVideo();
  }
  setBusy('Loading…', { delay: 200 });

  let file = null;
  try {
    file = await window.api.loadFile(filePath);
    if (stale()) return;
    if (file.type === 'video') await loadVideo(file, stale);
    else await loadImage(file, stale);
    if (stale()) return;
  } catch (err) {
    if (stale()) return;
    setBusy(null);
    if (!file) {
      // Unsupported or missing: keep showing what was there
      showToast('Could not open the file:\n' + errorText(err));
      state.loading = false;
      refreshSiblings();
      return;
    }
    clearStage();
    setCurrentFile(file);
    applyTransform();
    els.errorState.textContent = `${file.name}\ncould not be opened\n\n${errorText(err)}`;
    els.errorState.hidden = false;
  }

  state.loading = false;
  setBusy(null);
  updateInfoPanel();
  updateActions();
  if (!fromList) await refreshSiblings();
  if (stale()) return;
  prefetchNeighbours();
  scheduleSlide();
}

async function loadImage(file, stale) {
  let item;
  try {
    item = await prepareImage(file, true);
  } catch (err) {
    // It was waiting as a neighbour and got dropped from the queue just as the user moved to it
    if (stale() || !/superseded/.test(err.message)) throw err;
    item = await prepareImage(file, true);
  }
  if (stale()) return;
  // The previous picture stays up until this one is ready, so browsing does not flash
  clearStage();
  setCurrentFile(file);
  showMedia(file.type, item.node, item.width, item.height);
}

// Resolves once the video has metadata. A codec Chromium cannot decode sometimes still yields
// metadata but no picture (videoWidth 0), so that counts as a failure unless allowEmpty.
function tryPlay(url, allowEmpty = false) {
  return new Promise((resolve, reject) => {
    els.video.onloadedmetadata = () => {
      if (els.video.videoWidth > 0 || allowEmpty) resolve();
      else reject(new Error('no video track decoded'));
    };
    els.video.onerror = () => reject(new Error('playback failed'));
    els.video.src = url;
    applyPlaybackSettings();
  });
}

async function convertVideo(file, mode, stale) {
  state.converting = true;
  try {
    return await window.api.prepareVideo(file.path, mode);
  } finally {
    if (!stale()) state.converting = false;
  }
}

async function loadVideo(file, stale) {
  clearStage();
  setCurrentFile(file);
  updateActions();

  let played = false;
  if (!file.needsConversion) played = await tryPlay(file.url).then(() => true, () => false);
  const direct = played;
  if (stale()) return;

  // Fallbacks: rewrap the stream into MP4 when the codec allows it (seconds), otherwise convert to H.264
  for (const mode of ['auto', 'transcode']) {
    if (played) break;
    setBusy('Preparing video…', { determinate: true });
    const result = await convertVideo(file, mode, stale);
    if (stale()) return;
    const last = result.mode === 'transcode';
    played = await tryPlay(result.url, last).then(() => true, () => false);
    if (stale()) return;
    if (!played && last) throw new Error('The video does not play even after conversion');
  }

  showMedia('video', els.video, els.video.videoWidth || 1280, els.video.videoHeight || 720);
  updateVideoBar();
  els.video.play().catch(() => { /* autoplay might be blocked; the controls remain */ });
  checkStreams(file, direct, stale);
}

// Fills in the info panel and repairs videos that play without sound because of an AC-3/DTS/... track.
async function checkStreams(file, direct, stale) {
  try {
    const streams = await window.api.videoInfo(file.path);
    if (stale()) return;
    state.streams = streams;
    updateInfoPanel();
    if (!direct || !streams.silentInChromium) return;

    showToast(`Preparing the sound (${streams.audio.toUpperCase()})…`, 'info', 4000);
    const result = await convertVideo(file, 'auto', stale);
    if (stale()) return;
    const { currentTime, paused } = els.video;
    const repaired = await tryPlay(result.url).then(() => true, () => false);
    if (!stale() && !repaired) await tryPlay(file.url); // better silent than nothing
    if (stale()) return;
    els.video.currentTime = currentTime;
    if (!paused) await els.video.play();
  } catch (err) {
    if (!stale()) showToast('The sound could not be prepared:\n' + errorText(err));
  }
}

function navigate(delta) {
  if (state.files.length < 2) return;
  state.direction = Math.sign(delta);
  state.index = wrapIndex(state.index + delta);
  loadPath(state.files[state.index], { fromList: true });
}

function closeFile() {
  state.loadToken++;
  state.loading = false;
  setBusy(null);
  clearStage();
  prepared.clear();
  state.files = [];
  state.index = -1;
  if (state.slideshow) toggleSlideshow();
  setCurrentFile(null);
  applyTransform();
  updateInfoPanel();
  updateActions();
}

// ---------- video controls ----------

const playback = {
  volume: clamp(Number(localStorage.getItem('volume') ?? 1), 0, 1),
  muted: localStorage.getItem('muted') === 'true',
  loop: localStorage.getItem('loop') === 'true',
  speed: 1
};

function applyPlaybackSettings() {
  els.video.volume = playback.volume;
  els.video.muted = playback.muted;
  els.video.loop = playback.loop && !state.slideshow;
  els.video.defaultPlaybackRate = els.video.playbackRate = playback.speed;
  for (const key of ['volume', 'muted', 'loop']) localStorage.setItem(key, playback[key]);
  els.volume.value = playback.muted ? 0 : playback.volume;
  fillRange(els.volume);
  $('volume-icon').setAttribute('href', playback.muted || playback.volume === 0 ? '#i-muted' : '#i-volume');
  $('speed-label').textContent = playback.speed + '×';
  document.querySelector('#video-bar [data-action="loop"]').setAttribute('aria-pressed', playback.loop);
}

function fillRange(input) {
  input.style.setProperty('--fill', (Number(input.value) / Number(input.max)) * 100 + '%');
}

function togglePlay() {
  if (els.video.paused) els.video.play().catch(() => {});
  else els.video.pause();
}

function setVolume(volume) {
  playback.volume = clamp(volume, 0, 1);
  playback.muted = false;
  applyPlaybackSettings();
}

// While a seek is running, only the latest requested position is kept; dragging would otherwise queue dozens of them
let nextSeek = null;
function seekTo(seconds) {
  const time = clamp(seconds, 0, els.video.duration || 0);
  if (els.video.seeking) nextSeek = time;
  else els.video.currentTime = time;
  updateVideoBar(time);
}

function updateVideoBar(time = nextSeek ?? els.video.currentTime) {
  const duration = els.video.duration || 0;
  $('time-now').textContent = formatTime(time);
  $('time-total').textContent = formatTime(duration);
  els.seek.value = duration ? (time / duration) * 1000 : 0;
  fillRange(els.seek);
  $('play-icon').setAttribute('href', els.video.paused ? '#i-play' : '#i-pause');
}

for (const type of ['timeupdate', 'play', 'pause', 'durationchange']) {
  els.video.addEventListener(type, () => updateVideoBar());
}
els.video.addEventListener('seeked', () => {
  if (nextSeek === null) return;
  els.video.currentTime = nextSeek;
  nextSeek = null;
});
els.video.addEventListener('emptied', () => { nextSeek = null; });
els.video.addEventListener('ended', () => { if (state.slideshow) navigate(1); });
els.seek.addEventListener('input', () => seekTo((els.seek.value / 1000) * els.video.duration));
els.volume.addEventListener('input', () => setVolume(Number(els.volume.value)));

// ---------- slideshow ----------

let slideTimer = null;
function scheduleSlide() {
  clearTimeout(slideTimer);
  // Videos move on when they end
  if (state.slideshow && state.type !== 'video') slideTimer = setTimeout(() => navigate(1), SLIDE_MS);
}

function toggleSlideshow() {
  state.slideshow = !state.slideshow;
  applyPlaybackSettings();
  scheduleSlide();
  showToast(state.slideshow ? 'Slideshow started (S stops it)' : 'Slideshow stopped', 'info', 1800);
}

// ---------- save / copy / delete ----------

// Draws what is on screen at full resolution, rotation and mirroring included (for a video: the current frame).
async function renderImage(format) {
  const { width, height, rotation } = media();
  const swap = rotation % 180 !== 0;
  const canvas = document.createElement('canvas');
  canvas.width = swap ? height : width;
  canvas.height = swap ? width : height;
  const ctx = canvas.getContext('2d');
  if (format === 'jpeg') {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.translate(canvas.width / 2, canvas.height / 2);
  if (state.flipped) ctx.scale(-1, 1);
  ctx.rotate((rotation * Math.PI) / 180);
  ctx.drawImage(state.node, -width / 2, -height / 2, width, height);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, `image/${format}`, 0.92));
  if (!blob) throw new Error('The image is too large to convert');
  return new Uint8Array(await blob.arrayBuffer());
}

async function saveAs(format) {
  try {
    const { name } = state.file;
    const suggestedName = state.type === 'video'
      ? name.replace(/\.[^.]+$/, '') + ` ${formatTime(els.video.currentTime).replace(/:/g, '-')}.frame`
      : name;
    const saved = await window.api.saveImage({ suggestedName, data: await renderImage(format), format });
    if (saved) showToast('Saved: ' + saved, 'info', 3500);
  } catch (err) {
    showToast('Saving failed:\n' + errorText(err));
  }
}

async function copyImage() {
  try {
    await window.api.copyImage(await renderImage('png'));
    showToast('Copied to clipboard', 'info', 1800);
  } catch (err) {
    showToast('Copying failed:\n' + errorText(err));
  }
}

async function deleteFile() {
  const { path } = state.file;
  if (!(await window.api.confirmTrash(path)) || !state.file || state.file.path !== path) return;
  try {
    // Windows refuses to delete a file that is still being played or converted
    if (state.converting) await window.api.cancelVideo();
    unloadVideo();
    await window.api.trash(path);
  } catch (err) {
    showToast('Could not delete the file:\n' + errorText(err));
    loadPath(path, { fromList: true });
    return;
  }
  prepared.delete(path);
  const i = state.files.indexOf(path);
  if (i !== -1) state.files.splice(i, 1);
  if (!state.files.length) return closeFile();
  state.index = Math.max(i, 0) % state.files.length;
  await loadPath(state.files[state.index], { fromList: true });
  showToast('Moved to the Recycle Bin', 'info', 2500);
}

// ---------- info panel ----------

function fillList(dl, rows) {
  dl.replaceChildren(...rows.filter(([, value]) => value).flatMap(([label, value]) => {
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = label;
    dd.textContent = value;
    return [dt, dd];
  }));
}

function updateInfoPanel() {
  if (els.infoPanel.hidden) return;
  const f = state.file;
  if (!f) {
    els.infoPanel.hidden = true;
    return;
  }
  const s = state.streams;
  const megapixels = (state.mediaW * state.mediaH) / 1e6;
  fillList(els.infoPanel.querySelector('dl'), [
    ['Name', f.name],
    ['Dimensions', state.type && `${state.mediaW} × ${state.mediaH}` +
      (state.type !== 'video' && megapixels >= 0.1 ? ` (${megapixels.toFixed(1)} MP)` : '')],
    ['Length', state.type === 'video' && formatTime(els.video.duration)],
    ['Video', s && s.video && s.video.toUpperCase() + (s.fps ? `, ${s.fps} fps` : '')],
    ['Audio', s && (s.audio ? s.audio.toUpperCase() : 'none')],
    ['Size', formatBytes(f.size)],
    ['Modified', new Date(f.modified).toLocaleString()],
    ['Folder', f.path.slice(0, -f.name.length)]
  ]);
}

function toggleInfo() {
  els.infoPanel.hidden = !els.infoPanel.hidden;
  updateInfoPanel();
}

// ---------- full screen ----------

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen();
}

let idleTimer = null;
function wakeBars() {
  document.body.classList.remove('idle');
  clearTimeout(idleTimer);
  if (!document.fullscreenElement) return;
  idleTimer = setTimeout(() => {
    if (els.menu.hidden && !document.querySelector('#toolbar:hover, #video-bar:hover')) document.body.classList.add('idle');
  }, 2000);
}
window.addEventListener('pointermove', wakeBars);
window.addEventListener('pointerdown', wakeBars);
document.addEventListener('fullscreenchange', () => { wakeBars(); applyTransform(); });

// ---------- actions: one table behind the toolbar, the menu and the keyboard ----------

const hasFile = () => !!state.file;
const hasMedia = () => !!state.type;
const isVideo = () => state.type === 'video';
const hasSiblings = () => state.files.length > 1;

const actions = {
  open: { label: 'Open…', keys: 'Ctrl+O', run: async () => { const p = await window.api.openDialog(); if (p) loadPath(p); } },
  prev: { label: 'Previous file', keys: '←', enabled: hasSiblings, run: () => navigate(-1) },
  next: { label: 'Next file', keys: '→', enabled: hasSiblings, run: () => navigate(1) },
  slideshow: { label: () => (state.slideshow ? 'Stop slideshow' : 'Start slideshow'), keys: 'S', enabled: hasSiblings, run: toggleSlideshow },
  zoomIn: { label: 'Zoom in', keys: '+', enabled: hasMedia, run: () => setZoom(currentZoom() * 1.25) },
  zoomOut: { label: 'Zoom out', keys: '-', enabled: hasMedia, run: () => setZoom(currentZoom() / 1.25) },
  fit: { label: 'Fit to window', keys: '0', enabled: hasMedia, run: fitToWindow },
  actual: { label: 'Actual size', keys: '1', enabled: hasMedia, run: () => setZoom(1) },
  rotate: { label: 'Rotate 90°', keys: 'R', enabled: hasMedia, run: rotate },
  flip: { label: 'Mirror', keys: 'H', enabled: hasMedia, run: () => { state.flipped = !state.flipped; applyTransform(); } },
  play: { label: 'Play / pause', keys: 'Space', enabled: isVideo, run: togglePlay },
  back: { label: 'Back 5 seconds', keys: 'Shift+←', enabled: isVideo, run: () => seekTo((nextSeek ?? els.video.currentTime) - 5) },
  forward: { label: 'Forward 5 seconds', keys: 'Shift+→', enabled: isVideo, run: () => seekTo((nextSeek ?? els.video.currentTime) + 5) },
  louder: { label: 'Volume up', keys: '↑', enabled: isVideo, run: () => setVolume(playback.volume + 0.05) },
  quieter: { label: 'Volume down', keys: '↓', enabled: isVideo, run: () => setVolume(playback.volume - 0.05) },
  mute: { label: 'Mute', keys: 'M', enabled: isVideo, run: () => { playback.muted = !playback.muted; applyPlaybackSettings(); } },
  loop: { label: () => (playback.loop ? 'Loop: on' : 'Loop: off'), keys: 'L', enabled: isVideo, run: () => { playback.loop = !playback.loop; applyPlaybackSettings(); } },
  speed: {
    label: () => `Speed: ${playback.speed}×`,
    enabled: isVideo,
    run: () => { playback.speed = SPEEDS[(SPEEDS.indexOf(playback.speed) + 1) % SPEEDS.length]; applyPlaybackSettings(); }
  },
  pip: {
    label: 'Picture in picture',
    keys: 'P',
    enabled: isVideo,
    run: () => (document.pictureInPictureElement ? document.exitPictureInPicture() : els.video.requestPictureInPicture())
      .catch((err) => showToast(errorText(err)))
  },
  savePng: { label: () => (isVideo() ? 'Save frame as PNG…' : 'Save as PNG…'), keys: 'Ctrl+S', enabled: hasMedia, run: () => saveAs('png') },
  saveJpg: { label: () => (isVideo() ? 'Save frame as JPEG…' : 'Save as JPEG…'), keys: 'Ctrl+Shift+S', enabled: hasMedia, run: () => saveAs('jpeg') },
  copy: { label: () => (isVideo() ? 'Copy frame' : 'Copy image'), keys: 'Ctrl+C', enabled: hasMedia, run: copyImage },
  folder: { label: 'Show in Explorer', keys: 'Ctrl+E', enabled: hasFile, run: () => window.api.showInFolder(state.file.path) },
  delete: { label: 'Delete…', keys: 'Del', enabled: hasFile, run: deleteFile },
  info: { label: 'File details', keys: 'I', enabled: hasFile, run: toggleInfo },
  fullscreen: { label: 'Full screen', keys: 'F', run: toggleFullscreen },
  shortcuts: { label: 'Keyboard shortcuts', keys: '?', run: () => { if (!els.shortcuts.open) els.shortcuts.showModal(); } }
};

const MENU = [
  ['open'],
  ['prev', 'next', 'slideshow'],
  ['zoomIn', 'zoomOut', 'fit', 'actual', 'rotate', 'flip'],
  ['loop', 'speed', 'pip'],
  ['savePng', 'saveJpg', 'copy', 'folder', 'delete'],
  ['info', 'fullscreen', 'shortcuts']
];
const VIDEO_ONLY = new Set(['loop', 'speed', 'pip']);

const labelOf = (a) => (typeof a.label === 'function' ? a.label() : a.label);
const isEnabled = (a) => !a.enabled || a.enabled();

function runAction(name) {
  if (!isEnabled(actions[name])) return;
  actions[name].run();
}

function updateActions() {
  for (const btn of document.querySelectorAll('button[data-action]')) {
    btn.disabled = !isEnabled(actions[btn.dataset.action]);
  }
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  closeMenu();
  // After a mouse click the keyboard belongs to the viewer again: Space must not press the same button
  if (e.detail > 0) btn.blur();
  runAction(btn.dataset.action);
});
for (const range of [els.seek, els.volume]) range.addEventListener('pointerup', () => range.blur());

// ---------- menu ----------

function openMenu(x, y, alignRight = false) {
  const groups = MENU
    .map((group) => group.filter((name) => isVideo() || !VIDEO_ONLY.has(name)))
    .filter((group) => group.length);
  els.menu.replaceChildren(...groups.flatMap((group, i) => {
    const items = group.map((name) => {
      const btn = document.createElement('button');
      btn.dataset.action = name;
      btn.setAttribute('role', 'menuitem');
      btn.disabled = !isEnabled(actions[name]);
      btn.append(labelOf(actions[name]));
      const kbd = document.createElement('kbd');
      kbd.textContent = actions[name].keys || '';
      btn.append(kbd);
      return btn;
    });
    return i ? [document.createElement('hr'), ...items] : items;
  }));
  els.menu.hidden = false;
  els.menu.scrollTop = 0;
  const { width, height } = els.menu.getBoundingClientRect();
  els.menu.style.left = clamp(alignRight ? x - width : x, 6, Math.max(6, innerWidth - width - 6)) + 'px';
  els.menu.style.top = clamp(y, 6, Math.max(6, innerHeight - height - 6)) + 'px';
  els.btnMore.setAttribute('aria-expanded', 'true');
  document.body.classList.add('menu-open');
}

function closeMenu() {
  if (els.menu.hidden) return;
  els.menu.hidden = true;
  els.btnMore.setAttribute('aria-expanded', 'false');
  document.body.classList.remove('menu-open');
}

els.btnMore.addEventListener('click', (e) => {
  if (!els.menu.hidden) return closeMenu();
  const rect = els.btnMore.getBoundingClientRect();
  openMenu(rect.right, rect.bottom + 4, true);
  if (e.detail === 0) els.menu.querySelector('button:enabled').focus();
  else els.btnMore.blur();
});
window.addEventListener('pointerdown', (e) => {
  if (!e.target.closest('#menu, #btn-more')) closeMenu();
}, true);
window.addEventListener('blur', closeMenu);
window.addEventListener('resize', closeMenu);
window.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  if (!els.shortcuts.open) openMenu(e.clientX, e.clientY);
});

function moveMenuFocus(step) {
  const items = [...els.menu.querySelectorAll('button:enabled')];
  const i = items.indexOf(document.activeElement);
  items[(i + step + items.length) % items.length].focus();
}

fillList(els.shortcuts.querySelector('dl'), [
  ...Object.values(actions).filter((a) => a.keys && typeof a.label === 'string').map((a) => [a.keys, a.label]),
  ['S', 'Slideshow'], ['L', 'Loop'], ['Ctrl+S', 'Save as PNG'], ['Ctrl+Shift+S', 'Save as JPEG'], ['Ctrl+C', 'Copy image'],
  ['Wheel', 'Zoom at the cursor'], ['Double-click', 'Fit / actual size; full screen for videos']
]);

// ---------- keyboard ----------

const KEYS = {
  arrowleft: 'prev', arrowright: 'next', 'shift+arrowleft': 'back', 'shift+arrowright': 'forward',
  arrowup: 'louder', arrowdown: 'quieter', ' ': 'play', m: 'mute', l: 'loop', p: 'pip',
  '+': 'zoomIn', '=': 'zoomIn', '-': 'zoomOut', 0: 'fit', 1: 'actual', r: 'rotate', h: 'flip',
  'ctrl++': 'zoomIn', 'ctrl+=': 'zoomIn', 'ctrl+-': 'zoomOut', 'ctrl+0': 'fit',
  f: 'fullscreen', f11: 'fullscreen', i: 'info', s: 'slideshow', delete: 'delete', '?': 'shortcuts', f1: 'shortcuts',
  'ctrl+o': 'open', 'ctrl+s': 'savePng', 'ctrl+shift+s': 'saveJpg', 'ctrl+c': 'copy', 'ctrl+e': 'folder'
};

window.addEventListener('keydown', (e) => {
  if (els.shortcuts.open) return;
  const key = e.key.toLowerCase();
  if (!els.menu.hidden) {
    if (key === 'escape') { closeMenu(); e.preventDefault(); return; }
    if (key === 'arrowdown' || key === 'arrowup') { moveMenuFocus(key === 'arrowdown' ? 1 : -1); e.preventDefault(); return; }
  }
  // A control reached with Tab keeps its own keys
  const focused = document.activeElement;
  if (focused.matches('button') && (key === ' ' || key === 'enter')) return;
  if (focused.matches('input') && key.startsWith('arrow')) return;
  // Text selected in the info panel: leave Ctrl+C to the browser
  if (key === 'c' && e.ctrlKey && String(getSelection())) return;

  if (e.ctrlKey && key === 'w') { window.api.closeWindow(); return; }
  const shift = e.shiftKey && (key.length > 1 || /[a-z]/.test(key));
  const name = KEYS[(e.ctrlKey ? 'ctrl+' : '') + (shift ? 'shift+' : '') + key];
  if (!name || e.altKey) return;
  e.preventDefault();
  if (e.repeat && !/^(prev|next|zoom|back|forward|louder|quieter)/.test(name)) return;
  closeMenu();
  runAction(name);
});

// ---------- drag & drop ----------

let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragDepth++;
  els.dropOverlay.hidden = false;
});
window.addEventListener('dragleave', (e) => {
  e.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) els.dropOverlay.hidden = true;
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  els.dropOverlay.hidden = true;
  const file = e.dataTransfer.files[0];
  const p = file && window.api.pathForFile(file);
  if (p) loadPath(p);
});

// ---------- start ----------

window.api.onOpenPath((p) => loadPath(p));
window.api.onVideoProgress(({ path, percent, mode }) => {
  if (!state.converting || !state.file || path !== state.file.path) return;
  els.progressBar.style.width = percent + '%';
  els.busyText.textContent = mode === 'remux'
    ? `Preparing video… ${percent}%`
    : `Converting video (codec not supported directly)… ${percent}%`;
});
// Files may have been added or removed in the folder while another program was in front
window.addEventListener('focus', refreshSiblings);

applyPlaybackSettings();
updateActions();
