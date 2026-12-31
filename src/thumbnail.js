// Makes one thumbnail for Explorer. native/thumbnail-provider.cpp runs this file with OmniView.exe in Node mode
// (no window) and reads the picture from stdout: "OVT1", width, height (uint32 LE), then premultiplied BGRA rows.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { fileKind } = require('./formats');

const FFMPEG_TIMEOUT_MS = 8000;
const MAX_PIXELS = 130e6; // a 108 MP HEIC without a stored thumbnail already takes over 1 GB for a few seconds
const MAX_SIZE = 2560;

// ffmpeg looks at the content, not the extension. Browsing a folder must never make it follow a playlist
// disguised as a video, so only real media containers are accepted, and only from disk.
const FORMATS = [
  'mov', 'mp4', 'm4a', '3gp', '3g2', 'mj2', 'matroska', 'webm', 'avi', 'asf', 'mpegts', 'mpeg', 'mpegvideo', 'h264', 'hevc',
  'webp_pipe', 'png_pipe', 'apng', 'jpeg_pipe', 'gif', 'bmp_pipe', 'tiff_pipe'
].join(',');

// Fits into size x size, never enlarging
function fitSize(width, height, size) {
  const scale = Math.min(1, size / width, size / height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

// ---------- pixels ----------

// Averages every source pixel that falls into a target pixel. Colours are weighted by alpha, which is also
// what makes the result premultiplied, the form Explorer expects.
function shrink(rgba, width, height, size) {
  const out = fitSize(width, height, size);
  const data = Buffer.alloc(out.width * out.height * 4);
  for (let y = 0; y < out.height; y++) {
    const y0 = Math.floor((y * height) / out.height);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / out.height));
    for (let x = 0; x < out.width; x++) {
      const x0 = Math.floor((x * width) / out.width);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / out.width));
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let i = (sy * width + x0) * 4, end = i + (x1 - x0) * 4; i < end; i += 4) {
          const alpha = rgba[i + 3];
          r += rgba[i] * alpha;
          g += rgba[i + 1] * alpha;
          b += rgba[i + 2] * alpha;
          a += alpha;
        }
      }
      const count = (y1 - y0) * (x1 - x0);
      const o = (y * out.width + x) * 4;
      data[o] = Math.round(b / count / 255);
      data[o + 1] = Math.round(g / count / 255);
      data[o + 2] = Math.round(r / count / 255);
      data[o + 3] = Math.round(a / count);
    }
  }
  return { ...out, data };
}

// Reads the PAM picture (text header, then RGBA) written by ffmpeg
function parsePam(buffer) {
  const end = buffer.indexOf('ENDHDR\n');
  const header = end === -1 ? '' : buffer.toString('latin1', 0, end);
  const width = Number((header.match(/WIDTH (\d+)/) || [])[1]);
  const height = Number((header.match(/HEIGHT (\d+)/) || [])[1]);
  const data = buffer.subarray(end + 7);
  if (!width || !height || !/DEPTH 4\n/.test(header) || data.length < width * height * 4) return null;
  return { width, height, data };
}

function encode({ width, height, data }) {
  const header = Buffer.alloc(12);
  header.write('OVT1', 'latin1');
  header.writeUInt32LE(width, 4);
  header.writeUInt32LE(height, 8);
  return Buffer.concat([header, data]);
}

// ---------- HEIC ----------

// Cameras store a small copy (320 or 512 px) next to the photo: over 20 times faster than decoding the photo itself.
function embeddedThumbnail(lib, decoder, image, size) {
  const idPtr = lib._malloc(4);
  try {
    if (!lib._heif_image_handle_get_list_of_thumbnail_IDs(image.handle.$$.ptr, idPtr, 1)) return null;
    const handle = lib.heif_js_context_get_image_handle(decoder.decoder, lib.HEAPU32[idPtr >> 2]);
    if (!handle || handle.code) return null;
    const thumb = new lib.HeifImage(handle);
    return Math.max(thumb.get_width(), thumb.get_height()) * 2 >= size ? thumb : null;
  } finally {
    lib._free(idPtr);
  }
}

function decodeHeifImage(image) {
  const width = image.get_width();
  const height = image.get_height();
  if (width * height > MAX_PIXELS) throw new Error('Too large to decode for a thumbnail');
  return new Promise((resolve, reject) => {
    image.display({ data: new Uint8ClampedArray(width * height * 4), width, height }, (result) => {
      if (result) resolve(result);
      else reject(new Error('Damaged HEIF image'));
    });
  });
}

async function heifThumbnail(filePath, size) {
  const lib = require('libheif-js/wasm-bundle');
  await lib.ready;
  const decoder = new lib.HeifDecoder();
  const [image] = decoder.decode(await fs.promises.readFile(filePath));
  if (!image) throw new Error('No image in this HEIF file');
  const thumb = embeddedThumbnail(lib, decoder, image, size);
  let picture = null;
  if (thumb) picture = await decodeHeifImage(thumb).catch(() => null);
  picture = picture || await decodeHeifImage(image);
  return shrink(picture.data, picture.width, picture.height, size);
}

// ---------- everything else ----------

function ffmpegArgs(filePath, size, seekSeconds) {
  // sar: old camcorder videos have pixels that are not square
  const scale = `min(1,min(${size}/(iw*sar),${size}/ih))`;
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-threads', '2',
    '-protocol_whitelist', 'file', '-format_whitelist', FORMATS,
    // Any keyframe near that point will do; decoding on from it to the exact time is slow in 4K
    ...(seekSeconds ? ['-noaccurate_seek', '-ss', String(seekSeconds)] : []),
    '-i', `file:${filePath}`, '-an', '-sn', '-dn', '-frames:v', '1',
    '-vf', `scale=w='max(1,round(iw*sar*${scale}))':h='max(1,round(ih*${scale}))'`,
    '-pix_fmt', 'rgba', '-c:v', 'pam', '-f', 'image2pipe', 'pipe:1'
  ];
}

function runFfmpeg(args) {
  const { ffmpegPath } = require('./video');
  return new Promise((resolve) => {
    const proc = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => proc.kill('SIGKILL'), FFMPEG_TIMEOUT_MS);
    const chunks = [];
    proc.stdout.on('data', (chunk) => chunks.push(chunk));
    proc.on('error', () => { clearTimeout(timer); resolve(null); });
    proc.on('close', () => { clearTimeout(timer); resolve(parsePam(Buffer.concat(chunks))); });
  });
}

async function ffmpegThumbnail(filePath, size, kind) {
  // The first frame of a video is often black; clips shorter than a second have nothing to show at 1 s
  const picture = (kind === 'video' && await runFfmpeg(ffmpegArgs(filePath, size, 1)))
    || await runFfmpeg(ffmpegArgs(filePath, size, 0));
  if (!picture) throw new Error('ffmpeg could not read this file');
  return shrink(picture.data, picture.width, picture.height, size);
}

async function createThumbnail(filePath, size) {
  const kind = fileKind(filePath);
  if (kind === 'unknown') throw new Error('Unsupported format');
  const wanted = Math.min(MAX_SIZE, Math.max(16, Math.round(size) || 256));
  if (kind !== 'heif') return ffmpegThumbnail(filePath, wanted, kind);
  // Phones and chat apps sometimes name a JPEG .heic
  return heifThumbnail(filePath, wanted).catch(() => ffmpegThumbnail(filePath, wanted, kind));
}

if (require.main === module) {
  createThumbnail(path.resolve(process.argv[2]), Number(process.argv[3]))
    .then((thumb) => process.stdout.write(encode(thumb), () => process.exit(0)))
    .catch((err) => {
      console.error(err.message);
      process.exit(1);
    });
}

module.exports = { createThumbnail, fitSize, shrink, parsePam, encode, ffmpegArgs };
