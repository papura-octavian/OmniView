// A small pool of decoder threads with a queue: what the user asked to see goes first,
// prefetching the neighbours only uses otherwise idle threads.
const path = require('path');
const os = require('os');
const { Worker } = require('worker_threads');

// Each thread keeps a WebAssembly heap of a few hundred MB after a large HEIC, so idle ones are released.
const IDLE_MS = 30000;

function createDecoderPool({
  size = Math.max(1, Math.min(2, os.cpus().length - 1)),
  idleMs = IDLE_MS,
  workerFile = path.join(__dirname, 'decoder-worker.js')
} = {}) {
  const idle = [];
  const running = new Map(); // worker -> job
  const queue = [];
  const jobs = new Map(); // key -> job, queued or running
  let idleTimer = null;

  function finish(job, error, result) {
    jobs.delete(job.key);
    if (error) job.reject(new Error(error));
    else job.resolve(result);
  }

  function spawnWorker() {
    const worker = new Worker(workerFile);
    worker.on('message', (msg) => {
      const job = running.get(worker);
      running.delete(worker);
      idle.push(worker);
      if (job) finish(job, msg.error, msg);
      pump();
    });
    worker.on('error', (err) => {
      // Fail whatever this thread was doing; pump() starts a replacement if there is more work
      const job = running.get(worker);
      running.delete(worker);
      const i = idle.indexOf(worker);
      if (i !== -1) idle.splice(i, 1);
      if (job) finish(job, err.message);
      pump();
    });
    return worker;
  }

  function pump() {
    clearTimeout(idleTimer);
    while (queue.length && (idle.length || running.size < size)) {
      const job = queue.shift();
      const worker = idle.pop() || spawnWorker();
      running.set(worker, job);
      worker.postMessage({ filePath: job.filePath, kind: job.kind });
    }
    if (!running.size && idle.length) {
      idleTimer = setTimeout(() => {
        for (const w of idle.splice(0)) w.terminate();
      }, idleMs);
      idleTimer.unref?.();
    }
  }

  // Moves a job to the front; a new image to show makes other not-yet-started work pointless.
  function promote(key) {
    const job = jobs.get(key);
    const waiting = queue.includes(job);
    for (const old of queue.splice(0)) if (old !== job) finish(old, 'superseded');
    if (waiting) queue.push(job);
  }

  function run(key, filePath, kind, { urgent = false } = {}) {
    let job = jobs.get(key);
    if (!job) {
      job = { key, filePath, kind };
      job.promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
      jobs.set(key, job);
      queue.push(job);
    }
    if (urgent) promote(key);
    pump();
    return job.promise;
  }

  function terminate() {
    clearTimeout(idleTimer);
    for (const w of [...idle.splice(0), ...running.keys()]) w.terminate();
  }

  return { run, promote, terminate, stats: () => ({ idle: idle.length, running: running.size, queued: queue.length }) };
}

module.exports = { createDecoderPool };
