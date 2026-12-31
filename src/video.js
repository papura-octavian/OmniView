// Makes videos Chromium cannot play playable, with the bundled ffmpeg: the streams are rewrapped into MP4
// when their codecs allow it (seconds, no quality loss) and converted to H.264 otherwise.
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { toFileUrl, fileVersion } = require('./formats');

let ffmpegPath = require('ffmpeg-static');
// In the packaged app ffmpeg lives outside the asar archive
if (ffmpegPath && ffmpegPath.includes('app.asar')) {
  ffmpegPath = ffmpegPath.replace('app.asar', 'app.asar.unpacked');
}

const tempDir = path.join(os.tmpdir(), 'omniview-transcode');
const MAX_TEMP_FILES = 6;

// Codecs Chromium can play from an MP4: for these, rewrapping the container is enough.
const REMUX_VIDEO = new Set(['h264', 'hevc', 'vp9', 'av1']);
const COPY_AUDIO = new Set(['aac', 'mp3']);
// Anything else (AC-3, DTS, WMA...) makes Chromium play the picture without sound.
const PLAYABLE_AUDIO = /^(aac|mp3|opus|vorbis|flac|pcm_\w+)$/;

function parseTimeToSeconds(str) {
  const m = String(str).match(/(\d+):(\d+):(\d+(?:\.\d+)?)/);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
}

// Reads the human-oriented stream description printed by `ffmpeg -i`.
function parseProbe(text) {
  const duration = text.match(/Duration:\s*(\d+:\d+:\d+(?:\.\d+)?)/);
  const videoLine = text.match(/Stream #\S+.*?: Video: (\w+).*/);
  const audio = text.match(/Stream #\S+.*?: Audio: (\w+)/);
  const fps = videoLine && videoLine[0].match(/([\d.]+) fps/);
  return {
    duration: duration ? parseTimeToSeconds(duration[1]) : 0,
    video: videoLine ? videoLine[1] : null,
    audio: audio ? audio[1] : null,
    fps: fps ? Number(fps[1]) : null
  };
}

function chooseMode(info, filePath, requested) {
  // An MP4/MOV that already holds these codecs gains nothing from rewrapping: if it did not play, the codec is the problem
  const alreadyMp4 = /\.(mp4|m4v|mov)$/i.test(filePath) && (!info.audio || COPY_AUDIO.has(info.audio));
  return requested === 'auto' && REMUX_VIDEO.has(info.video) && !alreadyMp4 ? 'remux' : 'transcode';
}

function buildArgs(filePath, outPath, info, mode) {
  const args = ['-y', '-hide_banner', '-nostats', '-progress', 'pipe:1'];
  args.push('-i', filePath, '-map', '0:v:0?', '-map', '0:a:0?', '-sn', '-dn');
  if (mode === 'remux') {
    args.push('-c:v', 'copy');
    if (info.video === 'hevc') args.push('-tag:v', 'hvc1');
  } else {
    // Fit in 1920x1920: 4K conversions take several times longer and a viewer does not need them.
    // Software x264 on purpose: measured against NVENC it was as fast or faster, with files a third of the size.
    args.push(
      '-vf', "scale='if(gt(iw,ih),min(1920,iw),-2)':'if(gt(iw,ih),-2,min(1920,ih))'",
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p'
    );
  }
  if (info.audio && COPY_AUDIO.has(info.audio)) args.push('-c:a', 'copy');
  else args.push('-c:a', 'aac', '-b:a', '192k');
  args.push('-movflags', '+faststart', outPath);
  return args;
}

// ---------- probing ----------

const probes = new Map(); // file key -> Promise of stream info

async function fileKey(filePath) {
  const { version } = await fileVersion(filePath);
  return `${path.resolve(filePath).toLowerCase()}|${version}`;
}

async function probe(filePath) {
  const key = await fileKey(filePath);
  if (!probes.has(key)) {
    if (probes.size > 200) probes.clear();
    probes.set(key, new Promise((resolve) => {
      const proc = spawn(ffmpegPath, ['-hide_banner', '-i', filePath], { windowsHide: true });
      let text = '';
      proc.stderr.on('data', (c) => { text += c.toString(); });
      proc.on('error', () => resolve(parseProbe('')));
      proc.on('close', () => resolve(parseProbe(text)));
    }));
  }
  return probes.get(key);
}

async function videoInfo(filePath) {
  const info = await probe(filePath);
  return { ...info, silentInChromium: !!info.audio && !PLAYABLE_AUDIO.test(info.audio) };
}

// ---------- conversion ----------

const finished = new Map(); // `${fileKey}|${mode}` -> temp mp4 path, oldest first
const inFlight = new Map(); // same key -> Promise
let activeJob = null; // { proc, key, cancelled }
let request = 0; // bumped by every new request and by cancel(), so a stale one stops before it starts ffmpeg
let outputs = 0;

function stopActiveJob() {
  if (!activeJob) return;
  activeJob.cancelled = true;
  // Forget it now: coming back to this file must start over, not wait on a promise about to be rejected
  inFlight.delete(activeJob.key);
  try { activeJob.proc.kill('SIGKILL'); } catch { /* already gone */ }
  activeJob = null;
}

function cancel() {
  request++;
  stopActiveJob();
}

function runFfmpeg(args, { duration, onProgress, key }) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, { windowsHide: true });
    const job = { proc, key, cancelled: false };
    activeJob = job;
    let stderrTail = '';
    let out = '';
    let lastPercent = -1;

    // -progress pipe:1 gives stable key=value lines instead of the human-oriented status line
    proc.stdout.on('data', (chunk) => {
      out += chunk.toString();
      const lines = out.split('\n');
      out = lines.pop();
      for (const line of lines) {
        const m = line.match(/^out_time_us=(\d+)/);
        if (!m || !(duration > 0)) continue;
        const percent = Math.min(99, Math.round((Number(m[1]) / 1e6 / duration) * 100));
        if (percent !== lastPercent) onProgress(lastPercent = percent);
      }
    });
    proc.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-4000);
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (activeJob === job) activeJob = null;
      if (job.cancelled) reject(new Error('cancelled'));
      else if (code === 0) resolve();
      else reject(new Error(`Video conversion failed (ffmpeg exit code ${code}):\n` + stderrTail.split('\n').slice(-6).join('\n')));
    });
  });
}

function remember(key, outPath) {
  finished.set(key, outPath);
  for (const [k, file] of finished) {
    if (finished.size <= MAX_TEMP_FILES) break;
    finished.delete(k);
    fs.promises.rm(file, { force: true }).catch(() => {});
  }
}

// requested: 'auto' rewraps when possible; 'transcode' forces H.264, for when a rewrapped file still would not play.
async function prepare(filePath, requested, onProgress) {
  if (!ffmpegPath || !fs.existsSync(ffmpegPath)) throw new Error('The bundled ffmpeg is missing');
  const ticket = ++request;

  const info = await probe(filePath);
  const mode = chooseMode(info, filePath, requested);
  const key = `${await fileKey(filePath)}|${mode}`;
  if (ticket !== request) throw new Error('cancelled');

  const done = finished.get(key);
  if (done && fs.existsSync(done)) return { url: toFileUrl(done), mode };
  if (inFlight.has(key)) return inFlight.get(key);

  // Only one conversion at a time: whatever the user moved away from is no longer needed
  stopActiveJob();
  fs.mkdirSync(tempDir, { recursive: true });
  const outPath = path.join(tempDir, `${process.pid}-${++outputs}.mp4`);

  const p = runFfmpeg(buildArgs(filePath, outPath, info, mode), {
    duration: info.duration,
    key,
    onProgress: (percent) => onProgress({ path: filePath, percent, mode })
  }).then(() => {
    remember(key, outPath);
    return { url: toFileUrl(outPath), mode };
  }, (err) => {
    fs.promises.rm(outPath, { force: true }).catch(() => {});
    throw err;
  }).finally(() => { if (inFlight.get(key) === p) inFlight.delete(key); });
  inFlight.set(key, p);
  return p;
}

// Leftovers from a previous run that did not exit cleanly
function cleanStart() {
  fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
}

function shutdown() {
  cancel();
  try { fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* next start cleans up */ }
}

module.exports = { ffmpegPath, videoInfo, prepare, cancel, cleanStart, shutdown, parseTimeToSeconds, parseProbe, chooseMode, buildArgs };
