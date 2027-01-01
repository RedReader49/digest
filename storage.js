/* Local persistence for Fight Back! Digest: IndexedDB for built MP3 blobs, localStorage for feeds, Study Reader, and resume positions. No network calls. */
'use strict';
(function (root) {
  const DB_NAME = 'digest-storage';
  const DB_VER = 1;
  const STORE = 'digests';

  const KEYS = {
    FEED: 'digest_cached_feed',
    MANIFEST: 'digest_cached_manifest',
    STUDY: 'digest_study_queue',
    RESUME: 'digest_resume_positions',
    RATE: 'digest_playback_rate',
    VOICE: 'fbdigest-voice',
    BUILT: 'fbdigest-built',
    LEARNER: 'digest_learner_mode',
    LIGHT: 'digest_light_mode',
    IN_PROGRESS: 'digest_build_in_progress',
    KOKORO_FAILS: 'digest_kokoro_failures'
  };

  function lsGet(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }
  function lsSet(key, val) {
    try { localStorage.setItem(key, val); return true; } catch (e) { return false; }
  }
  function lsDel(key) {
    try { localStorage.removeItem(key); } catch (e) { /* ignore */ }
  }
  function lsGetJson(key, fallback) {
    const raw = lsGet(key);
    if (!raw) return fallback;
    try { return JSON.parse(raw); } catch (e) { return fallback; }
  }
  function lsSetJson(key, obj) {
    try { return lsSet(key, JSON.stringify(obj)); } catch (e) { return false; }
  }

  function openDb() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') { reject(new Error('IndexedDB unavailable')); return; }
      const req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
    });
  }

  async function saveLastDigest(record) {
    try {
      const db = await openDb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put(record, 'last');
        tx.oncomplete = () => { db.close(); resolve(true); };
        tx.onerror = () => { db.close(); reject(tx.error || new Error('save failed')); };
      });
    } catch (e) {
      return false;
    }
  }

  async function loadLastDigest() {
    try {
      const db = await openDb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readonly');
        const req = tx.objectStore(STORE).get('last');
        req.onsuccess = () => { db.close(); resolve(req.result || null); };
        req.onerror = () => { db.close(); reject(req.error || new Error('load failed')); };
      });
    } catch (e) {
      return null;
    }
  }

  async function clearDigests() {
    try {
      const db = await openDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).clear();
        tx.oncomplete = () => { db.close(); resolve(true); };
        tx.onerror = () => { db.close(); reject(tx.error || new Error('clear failed')); };
      });
    } catch (e) { /* ignore */ }
  }

  function serializeArticle(a) {
    return {
      id: a.id,
      title: a.title || '',
      date: a.date instanceof Date && !isNaN(a.date) ? a.date.toISOString() : (a.date || null),
      author: a.author || '',
      url: a.url || '',
      html: a.html || '',
      spanish: !!a.spanish,
      isStudy: !!a.isStudy
    };
  }

  function deserializeArticle(a) {
    const d = a && a.date ? new Date(a.date) : null;
    return {
      id: String((a && a.id) || ''),
      title: String((a && a.title) || ''),
      date: d && !isNaN(d) ? d : null,
      author: String((a && a.author) || ''),
      url: String((a && a.url) || ''),
      html: String((a && a.html) || ''),
      spanish: !!(a && a.spanish),
      isStudy: !!(a && a.isStudy)
    };
  }

  function saveCachedFeed(articles, sourceLabel) {
    const live = (articles || []).filter((a) => !a.isStudy).slice(0, 100).map(serializeArticle);
    if (!live.length) return false;
    return lsSetJson(KEYS.FEED, {
      savedAt: new Date().toISOString(),
      sourceLabel: sourceLabel || 'Fight Back! News',
      articles: live
    });
  }

  function loadCachedFeed() {
    const data = lsGetJson(KEYS.FEED, null);
    if (!data || !Array.isArray(data.articles) || !data.articles.length) return null;
    return {
      savedAt: data.savedAt || null,
      sourceLabel: data.sourceLabel || 'Fight Back! News',
      articles: data.articles.map(deserializeArticle)
    };
  }

  function saveCachedManifest(manifest) {
    if (!manifest || typeof manifest !== 'object') return false;
    return lsSetJson(KEYS.MANIFEST, manifest);
  }

  function loadCachedManifest() {
    const data = lsGetJson(KEYS.MANIFEST, null);
    if (!data || typeof data !== 'object' || !data.voices) return null;
    if (!data.learner || typeof data.learner !== 'object') data.learner = {};
    return data;
  }

  function loadStudyQueue() {
    const list = lsGetJson(KEYS.STUDY, []);
    if (!Array.isArray(list)) return [];
    return list.map(deserializeArticle).map((a) => { a.isStudy = true; return a; });
  }

  function saveStudyQueue(items) {
    const clean = (items || []).map((a) => {
      const s = serializeArticle(a);
      s.isStudy = true;
      return s;
    });
    return lsSetJson(KEYS.STUDY, clean);
  }

  function loadResumePosition(digestId) {
    if (!digestId) return 0;
    const map = lsGetJson(KEYS.RESUME, {});
    const rec = map && map[digestId];
    return (rec && typeof rec.pos === 'number' && isFinite(rec.pos) && rec.pos >= 0) ? rec.pos : 0;
  }

  function saveResumePosition(digestId, pos, duration) {
    if (!digestId || typeof pos !== 'number' || !isFinite(pos)) return;
    const map = lsGetJson(KEYS.RESUME, {}) || {};
    map[digestId] = { pos: Math.max(0, pos), dur: isFinite(duration) ? duration : 0, at: Date.now() };
    const entries = Object.entries(map).sort((a, b) => (b[1].at || 0) - (a[1].at || 0)).slice(0, 20);
    const trimmed = {};
    entries.forEach(([k, v]) => { trimmed[k] = v; });
    lsSetJson(KEYS.RESUME, trimmed);
  }

  function loadPlaybackRate() {
    const raw = parseFloat(lsGet(KEYS.RATE));
    const allowed = [0.75, 1, 1.25, 1.5, 2];
    return allowed.includes(raw) ? raw : 1;
  }

  function savePlaybackRate(rate) {
    lsSet(KEYS.RATE, String(rate));
  }

  async function clearAllLocalData(includeVoiceModels) {
    Object.values(KEYS).forEach((k) => lsDel(k));
    await clearDigests();
    if (includeVoiceModels && typeof caches !== 'undefined') {
      try {
        await Promise.all(['digest-voice', 'digest-kokoro'].map((name) => caches.delete(name)));
      } catch (e) { /* ignore */ }
    }
  }

  root.DigestStore = {
    KEYS,
    lsGet, lsSet, lsDel,
    saveLastDigest, loadLastDigest, clearDigests,
    saveCachedFeed, loadCachedFeed,
    saveCachedManifest, loadCachedManifest,
    loadStudyQueue, saveStudyQueue,
    loadResumePosition, saveResumePosition,
    loadPlaybackRate, savePlaybackRate,
    clearAllLocalData
  };
})(typeof self !== 'undefined' ? self : globalThis);
