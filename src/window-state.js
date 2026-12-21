// Remembers the window's size and position and keeps it inside the visible part of the screen.
const fs = require('fs');

const DEFAULT_SIZE = { width: 1200, height: 800 };
const MIN_SIZE = { width: 380, height: 300 };

// Shrinks and moves `bounds` so the whole window lies inside `area` (a display's work area).
function clampBounds(bounds, area) {
  const width = Math.min(Math.max(bounds.width, MIN_SIZE.width), area.width);
  const height = Math.min(Math.max(bounds.height, MIN_SIZE.height), area.height);
  const x = Math.min(Math.max(bounds.x, area.x), area.x + area.width - width);
  const y = Math.min(Math.max(bounds.y, area.y), area.y + area.height - height);
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

// First launch: centred, never larger than 90% of the work area.
function defaultBounds(area) {
  const width = Math.min(DEFAULT_SIZE.width, Math.round(area.width * 0.9));
  const height = Math.min(DEFAULT_SIZE.height, Math.round(area.height * 0.9));
  return clampBounds({
    x: area.x + (area.width - width) / 2,
    y: area.y + (area.height - height) / 2,
    width,
    height
  }, area);
}

function isBounds(b) {
  return !!b && ['x', 'y', 'width', 'height'].every((k) => Number.isFinite(b[k]));
}

function readState(file) {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { bounds: isBounds(state.bounds) ? state.bounds : null, maximized: state.maximized === true };
  } catch {
    return { bounds: null, maximized: false };
  }
}

function writeState(file, state) {
  try { fs.writeFileSync(file, JSON.stringify(state)); } catch { /* not worth interrupting the user */ }
}

module.exports = { MIN_SIZE, clampBounds, defaultBounds, readState, writeState };
