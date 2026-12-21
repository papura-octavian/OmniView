// Supported file formats and small path helpers shared by the main process modules.
const path = require('path');
const fsp = require('fs').promises;
const { pathToFileURL } = require('url');

const HEIF_EXT = new Set(['.heic', '.heif']);
const TIFF_EXT = new Set(['.tif', '.tiff']);
const NATIVE_IMG_EXT = new Set([
  '.jpg', '.jpeg', '.jfif', '.png', '.apng', '.gif', '.webp', '.avif',
  '.bmp', '.svg', '.ico'
]);
const VIDEO_EXT = new Set([
  '.mp4', '.m4v', '.mov', '.mkv', '.webm', '.hevc', '.h265', '.265',
  '.avi', '.wmv', '.3gp', '.ts', '.mts', '.m2ts', '.mpg', '.mpeg'
]);
// Raw bitstreams / legacy containers that Chromium will never play directly
const ALWAYS_CONVERT_EXT = new Set([
  '.hevc', '.h265', '.265', '.avi', '.wmv', '.mts', '.m2ts', '.ts', '.mpg', '.mpeg', '.3gp'
]);
const ALL_EXT = new Set([...HEIF_EXT, ...TIFF_EXT, ...NATIVE_IMG_EXT, ...VIDEO_EXT]);

const extOf = (filePath) => path.extname(filePath).toLowerCase();

function fileKind(filePath) {
  const ext = extOf(filePath);
  if (HEIF_EXT.has(ext)) return 'heif';
  if (TIFF_EXT.has(ext)) return 'tiff';
  if (NATIVE_IMG_EXT.has(ext)) return 'image';
  if (VIDEO_EXT.has(ext)) return 'video';
  return 'unknown';
}

const isSupported = (filePath) => ALL_EXT.has(extOf(filePath));
const needsConversion = (filePath) => ALWAYS_CONVERT_EXT.has(extOf(filePath));

// The version goes into the URL so a file edited on disk is not served from Chromium's memory cache.
function toFileUrl(filePath, version) {
  const url = pathToFileURL(filePath);
  if (version) url.searchParams.set('v', version);
  return url.href;
}

// Identifies a file's current contents, so caches notice when it is replaced on disk.
async function fileVersion(filePath) {
  const st = await fsp.stat(filePath);
  return { version: `${st.size}-${Math.round(st.mtimeMs)}`, size: st.size, modified: st.mtimeMs };
}

const strip = (set) => [...set].map((e) => e.slice(1));
const dialogFilters = [
  { name: 'All supported formats', extensions: strip(ALL_EXT) },
  { name: 'HEIC/HEIF images', extensions: strip(HEIF_EXT) },
  { name: 'Images', extensions: strip(new Set([...NATIVE_IMG_EXT, ...TIFF_EXT, ...HEIF_EXT])) },
  { name: 'Videos', extensions: strip(VIDEO_EXT) },
  { name: 'All files', extensions: ['*'] }
];

module.exports = { fileKind, isSupported, needsConversion, toFileUrl, fileVersion, dialogFilters };
