/* Speech worker: text -> Piper voice (ONNX Runtime WASM) -> MP3 frames (lamejs).
   Everything is loaded from this site's own folders. Nothing is fetched elsewhere. */
'use strict';

const BASE = new URL('./', self.location.href).href;
const PATHS = {
  ortScript: BASE + 'vendor/ort/ort.wasm.min.js',
  ortWasmDir: BASE + 'vendor/ort/',
  phonemizeScript: BASE + 'vendor/piper/piper_phonemize.js',
  phonemizeDir: BASE + 'vendor/piper/',
  lameScript: BASE + 'vendor/lame/lame.min.js',
  model: BASE + 'voice/en_US-ljspeech-medium.onnx',
  modelConfig: BASE + 'voice/en_US-ljspeech-medium.onnx.json'
};
const MAX_CHARS = 320;

let session = null;
let config = null;
let phonData = null;
let phonWasm = null;
let phonOut = [];
let encoder = null;
let sampleRate = 22050;
let cancelled = false;

function post(msg, transfer) { self.postMessage(msg, transfer || []); }
function now() { return performance.now(); }

async function fetchBytes(url, label) {
  const res = await fetch(url);
  if (!res.ok) throw new Error('Could not load ' + label + ' (' + res.status + ')');
  const total = +(res.headers.get('Content-Length') || 0);
  if (!res.body || !total) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const buf = new Uint8Array(total);
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (got + value.length > buf.length) { // size header was wrong; fall back to growing
      const bigger = new Uint8Array(Math.max(buf.length * 2, got + value.length));
      bigger.set(buf.subarray(0, got));
      return finishGrow(reader, bigger, got, value, label);
    }
    buf.set(value, got);
    got += value.length;
    post({ type: 'load-progress', label, loaded: got, total });
  }
  return got === total ? buf : buf.subarray(0, got);
}
async function finishGrow(reader, buf, got, first, label) {
  let chunk = first;
  for (;;) {
    if (got + chunk.length > buf.length) {
      const b = new Uint8Array((got + chunk.length) * 2); b.set(buf.subarray(0, got)); buf = b;
    }
    buf.set(chunk, got); got += chunk.length;
    post({ type: 'load-progress', label, loaded: got, total: 0 });
    const r = await reader.read();
    if (r.done) break;
    chunk = r.value;
  }
  return buf.subarray(0, got);
}

async function init() {
  const t = {};
  let t0 = now();
  importScripts(PATHS.ortScript, PATHS.phonemizeScript, PATHS.lameScript);
  t.scriptsMs = now() - t0;

  t0 = now();
  const cfgRes = await fetch(PATHS.modelConfig);
  config = await cfgRes.json();
  sampleRate = config.audio.sample_rate;
  const modelBytes = await fetchBytes(PATHS.model, 'voice');
  t.modelFetchMs = now() - t0;
  t.modelBytes = modelBytes.length;

  t0 = now();
  self.ort.env.wasm.wasmPaths = PATHS.ortWasmDir;
  self.ort.env.wasm.numThreads = 1; // no cross-origin isolation on a static host
  self.ort.env.wasm.proxy = false;
  session = await self.ort.InferenceSession.create(modelBytes, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  t.sessionMs = now() - t0;

  t0 = now();
  phonData = await fetchBytes(PATHS.phonemizeDir + 'piper_phonemize.data', 'phonemizer data');
  phonWasm = await fetchBytes(PATHS.phonemizeDir + 'piper_phonemize.wasm', 'phonemizer');
  t.phonemizerMs = now() - t0;
  post({ type: 'ready', sampleRate, timings: t });
}

function splitText(text) {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const sentences = clean.match(/[^.!?]+(?:[.!?]+["')\]]*|$)\s*/g) || [clean];
  const out = [];
  let cur = '';
  const flush = () => { const c = cur.trim(); if (c) out.push(c); cur = ''; };
  for (const s of sentences) {
    if (s.length > MAX_CHARS) {
      flush();
      let piece = '';
      for (const w of s.split(/\s+/)) {
        if ((piece + ' ' + w).length > MAX_CHARS) { if (piece.trim()) out.push(piece.trim()); piece = w; }
        else piece = piece ? piece + ' ' + w : w;
      }
      cur = piece;
      continue;
    }
    if ((cur + s).length > MAX_CHARS) flush();
    cur += s;
  }
  flush();
  return out;
}

// The phonemizer keeps state between runs and can crash after many calls,
// so each text gets a fresh instance (about 30 ms) built from bytes already in memory.
async function phonemize(chunks) {
  phonOut = [];
  const mod = await self.createPiperPhonemize({
    print: (line) => { phonOut.push(line); },
    printErr: () => {},
    wasmBinary: phonWasm,
    getPreloadedPackage: () => phonData.slice().buffer,
    locateFile: (name) => PATHS.phonemizeDir + name
  });
  mod.callMain(['-l', config.espeak.voice, '--input', JSON.stringify(chunks.map((c) => ({ text: c }))), '--espeak_data', '/espeak-ng-data']);
  return phonOut.map((line) => JSON.parse(line).phoneme_ids);
}

async function infer(ids) {
  const ort = self.ort;
  const inf = config.inference;
  const feeds = {
    input: new ort.Tensor('int64', BigInt64Array.from(ids, (v) => BigInt(v)), [1, ids.length]),
    input_lengths: new ort.Tensor('int64', BigInt64Array.from([BigInt(ids.length)]), [1]),
    scales: new ort.Tensor('float32', Float32Array.from([inf.noise_scale, inf.length_scale, inf.noise_w]), [3])
  };
  if (config.num_speakers > 1) feeds.sid = new ort.Tensor('int64', BigInt64Array.from([0n]), [1]);
  const out = await session.run(feeds);
  return out.output.data;
}

function toInt16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const v = f32[i];
    out[i] = v >= 1 ? 32767 : v <= -1 ? -32768 : (v * 32767) | 0;
  }
  return out;
}

function encode(int16) {
  const frames = [];
  const step = 1152 * 8;
  for (let i = 0; i < int16.length; i += step) {
    const mp3 = encoder.encodeBuffer(int16.subarray(i, i + step));
    if (mp3.length) frames.push(new Uint8Array(mp3));
  }
  return frames;
}

function sendFrames(id, frames, extra) {
  let size = 0; for (const f of frames) size += f.length;
  const bytes = new Uint8Array(size);
  let o = 0; for (const f of frames) { bytes.set(f, o); o += f.length; }
  post(Object.assign({ type: 'mp3', id, bytes }, extra), [bytes.buffer]);
}

async function speak(id, text) {
  const chunks = splitText(text);
  if (!chunks.length) { post({ type: 'spoken', id, chunks: 0 }); return; }
  let t0 = now();
  const idLists = await phonemize(chunks);
  const phonMs = now() - t0;
  let synthMs = 0, encMs = 0, samples = 0;
  for (let i = 0; i < idLists.length; i++) {
    if (cancelled) { post({ type: 'cancelled', id }); return; }
    t0 = now();
    const pcm = await infer(idLists[i]);
    if (cancelled) { post({ type: 'cancelled', id }); return; }
    const t1 = now();
    synthMs += t1 - t0;
    const frames = encode(toInt16(pcm));
    encMs += now() - t1;
    samples += pcm.length;
    sendFrames(id, frames, { chunk: i + 1, chunks: idLists.length, samples: pcm.length });
  }
  post({ type: 'spoken', id, chunks: idLists.length, phonMs, synthMs, encMs, samples });
}

function silence(id, seconds) {
  const n = Math.round(seconds * sampleRate);
  const frames = encode(new Int16Array(n));
  sendFrames(id, frames, { samples: n, silence: true });
  post({ type: 'spoken', id, chunks: 0, samples: n });
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'init') await init();
    else if (m.type === 'count') post({ type: 'count', id: m.id, chunks: m.texts.map((t) => splitText(t).length) });
    else if (m.type === 'begin') {
      cancelled = false;
      encoder = new self.lamejs.Mp3Encoder(1, sampleRate, m.kbps || 48);
      post({ type: 'begun', id: m.id });
    }
    else if (m.type === 'speak') await speak(m.id, m.text);
    else if (m.type === 'silence') silence(m.id, m.seconds);
    else if (m.type === 'end') {
      const tail = encoder.flush();
      sendFrames(m.id, tail.length ? [new Uint8Array(tail)] : [], { samples: 0 });
      encoder = null;
      post({ type: 'ended', id: m.id });
    }
    else if (m.type === 'cancel') { cancelled = true; }
  } catch (err) {
    post({ type: 'error', id: m.id, message: String((err && err.message) || err) });
  }
};
