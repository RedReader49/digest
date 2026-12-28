/* Speech worker: text -> Kokoro-82M or Piper (ONNX Runtime WASM) -> MP3 frames (lamejs).
   Everything is loaded from this site's own folders. Nothing is fetched elsewhere. */
'use strict';

const BASE = new URL('./', self.location.href).href;
const PATHS = {
  ortScript: BASE + 'vendor/ort/ort.wasm.min.js',
  ortWasmDir: BASE + 'vendor/ort/',
  phonemizeScript: BASE + 'vendor/piper/piper_phonemize.js',
  phonemizeDir: BASE + 'vendor/piper/',
  lameScript: BASE + 'vendor/lame/lame.min.js',
  piperModel: BASE + 'voice/en_US-ljspeech-medium.onnx',
  piperConfig: BASE + 'voice/en_US-ljspeech-medium.onnx.json',
  kokoroModel: BASE + 'voice/kokoro/kokoro-v1.0-q8.onnx',
  kokoroVoices: {
    'kokoro-af_heart': BASE + 'voice/kokoro/af_heart.bin',
    'kokoro-am_michael': BASE + 'voice/kokoro/am_michael.bin'
  },
  kokoroSpanishVoices: {
    'kokoro-af_heart': BASE + 'voice/kokoro/ef_dora.bin',
    'kokoro-am_michael': BASE + 'voice/kokoro/em_alex.bin'
  }
};
const MAX_CHARS = 320;
const KOKORO_MAX_TOKENS = 510;
const KOKORO_SAMPLE_RATE = 24000;

// Exact 114-token vocabulary from onnx-community/Kokoro-82M-v1.0-ONNX tokenizer.json
const KOKORO_VOCAB = {
  '$': 0, ';': 1, ':': 2, ',': 3, '.': 4, '!': 5, '?': 6,
  '\u2014': 9, '\u2026': 10, '"': 11, '(': 12, ')': 13, '\u201c': 14, '\u201d': 15, ' ': 16,
  '\u0303': 17, '\u02a3': 18, '\u02a5': 19, '\u02a6': 20, '\u02a8': 21, '\u1d5d': 22, '\uab67': 23,
  'A': 24, 'I': 25, 'O': 31, 'Q': 33, 'S': 35, 'T': 36, 'W': 39, 'Y': 41, '\u1d4a': 42,
  'a': 43, 'b': 44, 'c': 45, 'd': 46, 'e': 47, 'f': 48, 'h': 50, 'i': 51, 'j': 52, 'k': 53,
  'l': 54, 'm': 55, 'n': 56, 'o': 57, 'p': 58, 'q': 59, 'r': 60, 's': 61, 't': 62, 'u': 63,
  'v': 64, 'w': 65, 'x': 66, 'y': 67, 'z': 68,
  '\u0251': 69, '\u0250': 70, '\u0252': 71, '\u00e6': 72, '\u03b2': 75, '\u0254': 76,
  '\u0255': 77, '\u00e7': 78, '\u0256': 80, '\u00f0': 81, '\u02a4': 82, '\u0259': 83,
  '\u025a': 85, '\u025b': 86, '\u025c': 87, '\u025f': 90, '\u0261': 92, '\u0265': 99,
  '\u0268': 101, '\u026a': 102, '\u029d': 103, '\u026f': 110, '\u0270': 111, '\u014b': 112,
  '\u0273': 113, '\u0272': 114, '\u0274': 115, '\u00f8': 116, '\u0278': 118, '\u03b8': 119,
  '\u0153': 120, '\u0279': 123, '\u027e': 125, '\u027b': 126, '\u0281': 128, '\u027d': 129,
  '\u0282': 130, '\u0283': 131, '\u0288': 132, '\u02a7': 133, '\u028a': 135, '\u028b': 136,
  '\u028c': 138, '\u0263': 139, '\u0264': 140, '\u03c7': 142, '\u028e': 143, '\u0292': 147,
  '\u0294': 148, '\u02c8': 156, '\u02cc': 157, '\u02d0': 158, '\u02b0': 162, '\u02b2': 164,
  '\u2193': 169, '\u2192': 171, '\u2197': 172, '\u2198': 173, '\u1d7b': 177
};

const KOKORO_PUNCT_RE = /(\s*[;:,.!?\u00a1\u00bf\u2014\u2026"\u00ab\u00bb\u201c\u201d(){}[\]]+\s*)+/g;

let scriptsLoaded = false;
let session = null;
let loadedEngine = null; // 'kokoro' | 'piper'
let activeVoice = 'kokoro-af_heart';
let speakSpanish = false;
const SPANISH_ESPEAK = 'es-419';
let config = null;       // Piper config JSON
let kokoroVoices = {};   // voiceId -> Float32Array
let phonData = null;
let phonWasm = null;
let encoder = null;
let sampleRate = KOKORO_SAMPLE_RATE;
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
    if (got + value.length > buf.length) {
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

function voiceEngine(voiceId) {
  return (voiceId && PATHS.kokoroVoices[voiceId]) ? 'kokoro' : 'piper';
}

async function init(voiceId) {
  const wantVoice = (voiceId && (PATHS.kokoroVoices[voiceId] || voiceId === 'piper-ljspeech'))
    ? voiceId : 'kokoro-af_heart';
  const wantEngine = voiceEngine(wantVoice);
  const t = {};
  let t0 = now();

  if (!scriptsLoaded) {
    importScripts(PATHS.ortScript, PATHS.phonemizeScript, PATHS.lameScript);
    self.ort.env.wasm.wasmPaths = PATHS.ortWasmDir;
    self.ort.env.wasm.numThreads = 1; // no cross-origin isolation on a static host
    self.ort.env.wasm.proxy = false;
    scriptsLoaded = true;
  }
  t.scriptsMs = now() - t0;

  if (!phonData || !phonWasm) {
    t0 = now();
    phonData = await fetchBytes(PATHS.phonemizeDir + 'piper_phonemize.data', 'phonemizer data');
    phonWasm = await fetchBytes(PATHS.phonemizeDir + 'piper_phonemize.wasm', 'phonemizer');
    t.phonemizerMs = now() - t0;
  }

  if (loadedEngine !== wantEngine && session) {
    try { if (typeof session.release === 'function') await session.release(); } catch (e) { /* ignore */ }
    session = null;
    loadedEngine = null;
  }

  if (wantEngine === 'kokoro') {
    if (!session) {
      t0 = now();
      const modelBytes = await fetchBytes(PATHS.kokoroModel, 'Kokoro voice');
      t.modelFetchMs = now() - t0;
      t.modelBytes = modelBytes.length;

      t0 = now();
      session = await self.ort.InferenceSession.create(modelBytes, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all'
      });
      t.sessionMs = now() - t0;
      loadedEngine = 'kokoro';
    }
    if (!kokoroVoices[wantVoice]) {
      t0 = now();
      const vBytes = await fetchBytes(PATHS.kokoroVoices[wantVoice], 'voice style');
      const aligned = vBytes.byteOffset % 4 === 0 ? vBytes.buffer.slice(vBytes.byteOffset, vBytes.byteOffset + vBytes.byteLength) : vBytes.slice().buffer;
      kokoroVoices[wantVoice] = new Float32Array(aligned);
      t.voiceStyleMs = now() - t0;
    }
    sampleRate = KOKORO_SAMPLE_RATE;
    activeVoice = wantVoice;
  } else {
    if (!config) {
      const cfgRes = await fetch(PATHS.piperConfig);
      if (!cfgRes.ok) throw new Error('Could not load Piper config (' + cfgRes.status + ')');
      config = await cfgRes.json();
    }
    if (!session) {
      t0 = now();
      const modelBytes = await fetchBytes(PATHS.piperModel, 'Piper voice');
      t.modelFetchMs = now() - t0;
      t.modelBytes = modelBytes.length;

      t0 = now();
      session = await self.ort.InferenceSession.create(modelBytes, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all'
      });
      t.sessionMs = now() - t0;
      loadedEngine = 'piper';
    }
    sampleRate = config.audio.sample_rate;
    activeVoice = 'piper-ljspeech';
  }

  post({ type: 'ready', voice: activeVoice, engine: loadedEngine, sampleRate, timings: t });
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
async function runEspeak(voice, items) {
  const out = [];
  const mod = await self.createPiperPhonemize({
    print: (line) => { out.push(line); },
    printErr: () => {},
    wasmBinary: phonWasm,
    getPreloadedPackage: () => phonData.slice().buffer,
    locateFile: (name) => PATHS.phonemizeDir + name
  });
  mod.callMain([
    '-l', voice,
    '--input', JSON.stringify(items.map((c) => ({ text: c }))),
    '--espeak_data', '/espeak-ng-data'
  ]);
  return out.map((line) => JSON.parse(line));
}

/* ---------- Kokoro text normalization & IPA mapping (ported from kokoro-js, Apache 2.0) ---------- */
function splitNum(num) {
  if (num.includes('.')) return num;
  if (num.includes(':')) {
    const parts = num.split(':').map(Number);
    const h = parts[0], m = parts[1];
    if (m === 0) return h + " o'clock";
    if (m < 10) return h + ' oh ' + m;
    return h + ' ' + m;
  }
  const year = parseInt(num.slice(0, 4), 10);
  if (year < 1100 || year % 1000 < 10) return num;
  const left = num.slice(0, 2);
  const right = parseInt(num.slice(2, 4), 10);
  const s = num.endsWith('s') ? 's' : '';
  if (year % 1000 >= 100 && year % 1000 <= 999) {
    if (right === 0) return left + ' hundred' + s;
    if (right < 10) return left + ' oh ' + right + s;
  }
  return left + ' ' + right + s;
}

function flipMoney(m) {
  const bill = m[0] === '$' ? 'dollar' : 'pound';
  if (isNaN(Number(m.slice(1)))) return m.slice(1) + ' ' + bill + 's';
  if (!m.includes('.')) {
    return m.slice(1) + ' ' + bill + (m.slice(1) === '1' ? '' : 's');
  }
  const parts = m.slice(1).split('.');
  const b = parts[0];
  const c = parseInt(parts[1].padEnd(2, '0'), 10);
  const coins = m[0] === '$' ? (c === 1 ? 'cent' : 'cents') : (c === 1 ? 'penny' : 'pence');
  return b + ' ' + bill + (b === '1' ? '' : 's') + ' and ' + c + ' ' + coins;
}

function pointNum(num) {
  const parts = num.split('.');
  return parts[0] + ' point ' + parts[1].split('').join(' ');
}

function normalizeKokoroText(text) {
  return text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\u00ab/g, '\u201c')
    .replace(/\u00bb/g, '\u201d')
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\(/g, '\u00ab')
    .replace(/\)/g, '\u00bb')
    .replace(/[^\S \n]/g, ' ')
    .replace(/  +/g, ' ')
    .replace(/\bD[Rr]\.(?= [A-Z])/g, 'Doctor')
    .replace(/\b(?:Mr\.|MR\.(?= [A-Z]))/g, 'Mister')
    .replace(/\b(?:Ms\.|MS\.(?= [A-Z]))/g, 'Miss')
    .replace(/\b(?:Mrs\.|MRS\.(?= [A-Z]))/g, 'Mrs')
    .replace(/\betc\.(?! [A-Z])/gi, 'etc')
    .replace(/\b(y)eah?\b/gi, "$1e'a")
    .replace(/\d*\.\d+|\b\d{4}s?\b|\b(?:[1-9]|1[0-2]):[0-5]\d\b(?!:)/g, splitNum)
    .replace(/(\d),(\d)/g, '$1$2')
    .replace(/(\d),(\d)/g, '$1$2')
    .replace(/[$\u00a3]\d+(?:\.\d+)?(?: hundred| thousand| (?:[bm]|tr)illion)*\b|[$\u00a3]\d+\.\d\d?\b/gi, flipMoney)
    .replace(/\d*\.\d+/g, pointNum)
    .replace(/(\d)-(\d)/g, '$1 to $2')
    .replace(/(\d)S/g, '$1 S')
    .replace(/([BCDFGHJ-NP-TV-Z])'?s\b/g, "$1'S")
    .replace(/(X')S\b/g, '$1s')
    .replace(/(?:[A-Za-z]\.){2,} [a-z]/g, (m) => m.replace(/\./g, '-'))
    .replace(/([A-Z])\.(?=[A-Z])/gi, '$1-')
    .trim();
}

function splitPunct(text) {
  const parts = [];
  let last = 0;
  KOKORO_PUNCT_RE.lastIndex = 0;
  let m;
  while ((m = KOKORO_PUNCT_RE.exec(text)) !== null) {
    if (m.index > last) parts.push({ punct: false, text: text.slice(last, m.index) });
    if (m[0].length) parts.push({ punct: true, text: m[0] });
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push({ punct: false, text: text.slice(last) });
  return parts;
}

function postProcessKokoroIpa(ipa) {
  return ipa
    .replace(/k\u0259k\u02c8o\u02d0\u0279o\u028a/g, 'k\u02c8o\u028ak\u0259\u0279o\u028a')
    .replace(/k\u0259k\u02c8\u0254\u02d0\u0279\u0259\u028a/g, 'k\u02c8\u0259\u028ak\u0259\u0279o\u028a')
    .replace(/\u02b2/g, 'j')
    .replace(/r/g, '\u0279')
    .replace(/x/g, 'k')
    .replace(/\u026c/g, 'l')
    .replace(/([a-z\u0279\u02d0])(h\u02c8\u028cnd\u0279\u026ad)/g, '$1 $2')
    .replace(/ z(?=[;:,.!?\u00a1\u00bf\u2014\u2026"\u00ab\u00bb\u201c\u201d ]|$)/g, 'z')
    .replace(/(n\u02c8a\u026an)ti(?!\u02d0)/g, '$1di')
    .trim();
}

function ipaToKokoroTokens(ipa) {
  const tokens = [];
  for (let i = 0; i < ipa.length; i++) {
    const id = KOKORO_VOCAB[ipa[i]];
    if (id !== undefined) tokens.push(id);
  }
  return tokens;
}

function splitLongTokens(tokens) {
  if (tokens.length <= KOKORO_MAX_TOKENS) return [tokens];
  const out = [];
  let start = 0;
  while (start < tokens.length) {
    let end = Math.min(start + KOKORO_MAX_TOKENS, tokens.length);
    if (end < tokens.length) {
      let cut = end;
      while (cut > start + 100 && tokens[cut - 1] !== 16 && tokens[cut - 1] > 6) cut--;
      if (cut > start + 100) end = cut;
    }
    const slice = tokens.slice(start, end);
    if (slice.length) out.push(slice);
    start = end;
  }
  return out;
}

async function ensureSpanishVoice() {
  const key = 'es:' + activeVoice;
  if (kokoroVoices[key]) return;
  const url = PATHS.kokoroSpanishVoices[activeVoice];
  if (!url) throw new Error('No Spanish voice for ' + activeVoice);
  const vBytes = await fetchBytes(url, 'Spanish voice style');
  const aligned = vBytes.byteOffset % 4 === 0 ? vBytes.buffer.slice(vBytes.byteOffset, vBytes.byteOffset + vBytes.byteLength) : vBytes.slice().buffer;
  kokoroVoices[key] = new Float32Array(aligned);
}

async function phonemizeKokoro(chunks, spanish) {
  const parsedChunks = [];
  const flatTexts = [];
  for (const c of chunks) {
    const norm = normalizeKokoroText(c);
    const parts = splitPunct(norm);
    for (const p of parts) {
      if (!p.punct && p.text.trim()) {
        p.idx = flatTexts.length;
        flatTexts.push(p.text);
      }
    }
    parsedChunks.push(parts);
  }
  const ipaLines = flatTexts.length ? await runEspeak(spanish ? SPANISH_ESPEAK : 'en-us', flatTexts) : [];
  const results = [];
  for (const parts of parsedChunks) {
    let combined = '';
    for (const p of parts) {
      if (p.punct) combined += p.text;
      else if (p.idx !== undefined && ipaLines[p.idx]) {
        combined += (ipaLines[p.idx].phonemes || []).join('');
      }
    }
    // English-only substitutions (r -> ɹ, x -> k) would destroy Spanish phonemes.
    const ipa = spanish ? combined : postProcessKokoroIpa(combined);
    const tokens = ipaToKokoroTokens(ipa);
    if (tokens.length) {
      const sub = splitLongTokens(tokens);
      for (const s of sub) results.push(s);
    }
  }
  return results;
}

async function phonemizePiper(chunks) {
  const lines = await runEspeak(config.espeak.voice, chunks);
  return lines.map((l) => l.phoneme_ids);
}

async function inferKokoro(tokens) {
  const ort = self.ort;
  const ids = new BigInt64Array(tokens.length + 2);
  ids[0] = 0n;
  for (let i = 0; i < tokens.length; i++) ids[i + 1] = BigInt(tokens[i]);
  ids[tokens.length + 1] = 0n;
  const voiceData = kokoroVoices[speakSpanish ? ('es:' + activeVoice) : activeVoice];
  const styleIdx = Math.min(Math.max(tokens.length, 0), 509);
  const styleVec = voiceData.subarray(styleIdx * 256, (styleIdx + 1) * 256);
  const feeds = {
    input_ids: new ort.Tensor('int64', ids, [1, ids.length]),
    style: new ort.Tensor('float32', styleVec, [1, 256]),
    speed: new ort.Tensor('float32', new Float32Array([1.0]), [1])
  };
  const out = await session.run(feeds);
  return out.waveform.data;
}

async function inferPiper(ids) {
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

async function speak(id, text, lang) {
  speakSpanish = loadedEngine === 'kokoro' && lang === 'es';
  if (speakSpanish) await ensureSpanishVoice();
  const chunks = splitText(text);
  if (!chunks.length) { post({ type: 'spoken', id, chunks: 0 }); return; }
  let t0 = now();
  const idLists = loadedEngine === 'kokoro' ? await phonemizeKokoro(chunks, speakSpanish) : await phonemizePiper(chunks);
  const phonMs = now() - t0;
  let synthMs = 0, encMs = 0, samples = 0;
  for (let i = 0; i < idLists.length; i++) {
    if (cancelled) { post({ type: 'cancelled', id }); return; }
    t0 = now();
    const pcm = loadedEngine === 'kokoro' ? await inferKokoro(idLists[i]) : await inferPiper(idLists[i]);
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
    if (m.type === 'init') await init(m.voice);
    else if (m.type === 'count') post({ type: 'count', id: m.id, chunks: m.texts.map((t) => splitText(t).length) });
    else if (m.type === 'begin') {
      cancelled = false;
      encoder = new self.lamejs.Mp3Encoder(1, sampleRate, m.kbps || 48);
      post({ type: 'begun', id: m.id, sampleRate });
    }
    else if (m.type === 'speak') await speak(m.id, m.text, m.lang);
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
