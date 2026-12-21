// Pure geometry and formatting helpers. Loaded by the page as a script and by the tests as a module.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.viewMath = factory();
})(typeof self !== 'undefined' ? self : this, () => {
  const MIN_ZOOM = 0.02;
  const MAX_ZOOM = 40;

  const clamp = (v, min, max) => Math.min(Math.max(v, min), max);

  // Size of the media on screen, in CSS pixels. Zoom 1 means one media pixel per physical pixel,
  // so 100% is sharp at any Windows scaling (125%, 150%...).
  function displaySize({ width, height, rotation }, zoom, dpr) {
    const w = (width * zoom) / dpr;
    const h = (height * zoom) / dpr;
    return rotation % 180 === 0 ? { w, h } : { w: h, h: w };
  }

  // Largest zoom that shows the whole media, without enlarging it past its real size.
  function fitZoom(media, view, dpr, margin = 0) {
    if (!media.width || !media.height) return 1;
    const { w, h } = displaySize(media, 1, dpr);
    const zoom = Math.min((view.width - margin * 2) / w, (view.height - margin * 2) / h, 1);
    return Math.max(zoom, 0.001);
  }

  // Keeps the media over the viewport: centred when it fits, never dragged past its own edge otherwise.
  function clampPan(pan, size, view) {
    const maxX = Math.max(0, (size.w - view.width) / 2);
    const maxY = Math.max(0, (size.h - view.height) / 2);
    return { x: clamp(pan.x, -maxX, maxX), y: clamp(pan.y, -maxY, maxY) };
  }

  // Pan that keeps the point under `pivot` (relative to the viewport centre) in place while zooming.
  function zoomPan(pan, pivot, oldZoom, newZoom) {
    const k = 1 - newZoom / oldZoom;
    return { x: pan.x + (pivot.x - pan.x) * k, y: pan.y + (pivot.y - pan.y) * k };
  }

  // Centre of the media such that its top-left corner lands on a whole physical pixel (otherwise 100% is blurry).
  function snapCentre(viewLength, length, pan, dpr) {
    const start = (viewLength - length) / 2 + pan;
    return Math.round(start * dpr) / dpr + length / 2;
  }

  function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
    const s = Math.floor(seconds);
    const mm = Math.floor(s / 60) % 60;
    const ss = String(s % 60).padStart(2, '0');
    const hh = Math.floor(s / 3600);
    return hh ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
  }

  function formatBytes(bytes) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let n = bytes;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return `${i === 0 || n >= 100 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
  }

  return { MIN_ZOOM, MAX_ZOOM, clamp, displaySize, fitZoom, clampPan, zoomPan, snapCentre, formatTime, formatBytes };
});
