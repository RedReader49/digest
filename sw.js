/* Offline shell for the digest. Large voice files are cached on first use. */
'use strict';
// Bump only SHELL on a release, and add the old SHELL name to OLD.
// VOICE and KOKORO stay fixed for good, so phones never download voice models twice.
const SHELL = 'digest-11';
const VOICE = 'digest-voice';
const KOKORO = 'digest-kokoro';
// Only this app's own earlier cache names are deleted; nothing else on the origin is touched.
const OLD = ['fbdigest-shell-v1', 'fbdigest-shell-v2', 'fbdigest-voice-ljs-medium-1', 'digest-1', 'digest-2', 'digest-3', 'digest-4', 'digest-5', 'digest-6', 'digest-7', 'digest-8', 'digest-9', 'digest-10', 'digest-v4-preview'];
const SHELL_FILES = [
  './', 'index.html', 'style.css', 'storage.js', 'app.js', 'speech.js', 'id3.js', 'tts-worker.js', 'manifest.webmanifest', 'LICENSES.txt', 'COPYING.GPL3', 'COPYING.LGPL3',
  'theme.js', 'cover.jpg', 'icons/fbn-logo.png', 'icons/fbn-logo-light.png', 'icons/fbn-logo-matrix.png', 'icons/fbn-logo-osrs.png', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png', 'icons/apple-touch-icon.png',
  'vendor/lame/lame.min.js', 'vendor/ort/ort.wasm.min.js', 'vendor/ort/ort-wasm-simd-threaded.mjs',
  'vendor/piper/piper_phonemize.js', 'voice/en_US-ljspeech-medium.onnx.json'
];
const BIG = /\/(vendor\/ort\/ort-wasm-simd-threaded\.wasm|vendor\/piper\/piper_phonemize\.(wasm|data)|voice\/en_US-ljspeech-medium\.onnx)$/;
const KOKORO_FILES = /\/voice\/kokoro\/(kokoro-v1\.0-q8\.onnx|(af_heart|am_michael|ef_dora|em_alex)\.bin)$/;
const PREBUILT_AUDIO = /\/audio\//;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => OLD.includes(k)).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('message', (e) => { if (e.data === 'activate-now') self.skipWaiting(); });

function cacheOnDemand(cacheName, req, pathname) {
  return caches.open(cacheName).then(async (c) => {
    const hit = await c.match(pathname);
    if (hit) return hit;
    const res = await fetch(req);
    if (res.ok && res.status === 200) c.put(pathname, res.clone()).catch(() => {});
    return res;
  });
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;            // the news feed is never cached or touched
  if (PREBUILT_AUDIO.test(url.pathname)) return;              // prebuilt audio & manifest always fetch fresh

  if (KOKORO_FILES.test(url.pathname)) {
    e.respondWith(cacheOnDemand(KOKORO, req, url.pathname));
    return;
  }

  if (BIG.test(url.pathname)) {
    e.respondWith(cacheOnDemand(VOICE, req, url.pathname));
    return;
  }

  if (req.mode === 'navigate') {
    // Instant boot from cache even in dead zones; SW update check handles new releases.
    e.respondWith(
      caches.match('index.html', { cacheName: SHELL }).then((hit) => hit || fetch(req))
    );
    return;
  }
  e.respondWith(caches.match(req, { cacheName: SHELL, ignoreSearch: true }).then((hit) => hit || fetch(req)));
});
