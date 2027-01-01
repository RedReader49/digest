'use strict';
(function () {
  const FEED_URL = 'https://fightbacknews.org/feed/';
  const WRITEAS_URL = 'https://write.as/api/collections/fightbacknews/posts?page=';
  const WRITEAS_PAGES = 5;
  const MAX_LIST = 100;
  const MAX_SELECT = 10;
  const KBPS = 48;
  const NS_CONTENT = 'http://purl.org/rss/1.0/modules/content/';
  const NS_DC = 'http://purl.org/dc/elements/1.1/';
  const $ = (id) => document.getElementById(id);
  const Store = self.DigestStore;

  const VOICE_KEY = 'fbdigest-voice';
  const DEFAULT_VOICE = 'kokoro-af_heart';
  const VALID_VOICES = { 'kokoro-af_heart': 1, 'kokoro-am_michael': 1, 'piper-ljspeech': 1 };

  let speech = null;          // worker wrapper, kept warm between builds
  let activeWorkerVoice = null;
  let building = false;
  let cancelRequested = false;
  let wakeLock = null;
  let manualXml = null;       // saved feed from paste/upload
  let lastUrl = null;
  let lastBlob = null;
  let lastFileName = '';
  let lastDigestTitle = '';
  let lastDigestId = '';
  let lastShowNotes = '';
  let lastVocabGroups = [];
  let lastChapters = [];
  let pendingResumeSec = 0;
  let lastSavedPosAt = 0;
  let playbackRate = Store ? Store.loadPlaybackRate() : 1;

  let feedCatalog = [];       // loaded feed articles (live, cached, or saved XML)
  let studyQueue = [];        // offline Study Reader items (pasted / uploaded)
  let catalog = [];           // merged list: studyQueue + feedCatalog
  let sourceLabel = '';
  let usingCachedFeed = false;
  let cachedFeedSavedAt = null;
  let selected = new Set();
  let userTouched = false;
  let coverBytes = null;
  let coverPromise = null;
  const MANIFEST_URL = 'audio/manifest.json';
  // Single 144-byte silent MPEG-2 Layer 3 frame (24 kHz, mono, 48 kbps, 24 ms, main_data_begin=0)
  const SILENT_24K_48K_B64 = '//NkxAAAAANIAAAAAExBTUVVVVVMQU1FMy4xMDBVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV';
  let silentFrame24k = null;
  let manifest = { voices: {}, learner: {} };
  const LEARNER_KEY = 'digest_learner_mode';
  const LIGHT_KEY = 'digest_light_mode';
  let learnerMode = false;
  let lightMode = false;

  function silentMp3(seconds) {
    if (!silentFrame24k) {
      const bin = atob(SILENT_24K_48K_B64);
      silentFrame24k = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) silentFrame24k[i] = bin.charCodeAt(i);
    }
    const frames = Math.max(1, Math.round(seconds / 0.024));
    const out = new Uint8Array(frames * silentFrame24k.length);
    for (let i = 0; i < frames; i++) out.set(silentFrame24k, i * silentFrame24k.length);
    return out;
  }

  function prebuiltEntry(articleId, voiceId) {
    if (!voiceId || !voiceId.startsWith('kokoro-')) return null;
    const byVoice = manifest && manifest.voices && manifest.voices[voiceId];
    const entry = byVoice && byVoice[articleId];
    return (entry && typeof entry.file === 'string' && entry.file) ? entry : null;
  }

  function learnerEntry(articleId, voiceId) {
    if (!voiceId || !voiceId.startsWith('kokoro-')) return null;
    const byVoice = manifest && manifest.learner && manifest.learner[voiceId];
    const entry = byVoice && byVoice[articleId];
    return (entry && typeof entry.file === 'string' && entry.file) ? entry : null;
  }

  function lessonStories(voiceId, max) {
    const v = (voiceId && voiceId.startsWith('kokoro-')) ? voiceId : DEFAULT_VOICE;
    return catalog.filter((a) => !a.isStudy && learnerEntry(a.id, v)).slice(0, max || 5);
  }

  function selectLessonStories() {
    const picks = lessonStories(currentVoice(), 5);
    if (!picks.length) return false;
    selected = new Set(picks.map((a) => a.id));
    return true;
  }

  async function loadManifest() {
    try {
      if (navigator.onLine === false) {
        const cached = Store && Store.loadCachedManifest();
        manifest = cached || { voices: {}, learner: {} };
      } else {
        const res = await fetch(MANIFEST_URL, { cache: 'no-store' });
        if (!res.ok) {
          manifest = (Store && Store.loadCachedManifest()) || { voices: {}, learner: {} };
        } else {
          const data = await res.json();
          manifest = (data && typeof data === 'object' && data.voices && typeof data.voices === 'object')
            ? data : { voices: {}, learner: {} };
          if (!manifest.learner || typeof manifest.learner !== 'object') manifest.learner = {};
          if (Store) Store.saveCachedManifest(manifest);
        }
      }
    } catch (e) {
      manifest = (Store && Store.loadCachedManifest()) || { voices: {}, learner: {} };
    }
    if (learnerMode && !userTouched && catalog.length) selectLessonStories();
    if (catalog.length) renderList();
    updateCommuteEstimates();
    updateLearnerUi();
  }

  function corsFetch(url, timeoutMs) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs || 15000);
    return fetch(url, { cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', mode: 'cors', signal: ctrl.signal })
      .finally(() => clearTimeout(t));
  }

  /* ---------- text cleanup ---------- */
  const DROP = 'script,style,noscript,iframe,object,embed,video,audio,img,picture,svg,figure,figcaption,form,button,input,select,textarea,canvas,map,' +
    '.wp-caption,.wp-caption-text,.sharedaddy,.sd-sharing,.jp-relatedposts,.share,.sharing,.social,[class*="share"],[class*="related"],[class*="caption"]';
  const BOILER = /^(read more|continue reading|share this|share:|tweet|like this|related|see also|click here|subscribe|donate|follow us|the post .* appeared first on)/i;
  const ABBR = [
    [/\bU\.\s?S\.(?:\s?A\.)?/g, 'United States'],
    [/\bFRSO\b/g, 'Freedom Road Socialist Organization'],
    [/\be\.g\./gi, 'for example'],
    [/\bi\.e\./gi, 'that is'],
    [/\bvs\.?(?=\s)/gi, 'versus'],
    [/\bapprox\./gi, 'approximately'],
    [/\bDept\./g, 'Department'],
    [/\bGov\.(?=\s+[A-Z])/g, 'Governor'],
    [/\bSen\.(?=\s+[A-Z])/g, 'Senator'],
    [/\bRep\.(?=\s+[A-Z])/g, 'Representative'],
    [/\bSt\.(?=\s+[A-Z])/g, 'Saint'],
    [/\bNo\.\s?(?=\d)/g, 'number '],
    [/&/g, ' and '],
    [/(\d)\s?%/g, '$1 percent'],
    [/\s*[—–]\s*/g, ', '],
    [/[“”„]/g, '"'], [/[‘’]/g, "'"],
    [/\[\s*\.\.\.\s*\]|…/g, '...']
  ];
  function plain(s) {
    return String(s || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  }
  function speakable(s) {
    let t = String(s || '').replace(/https?:\/\/\S+|www\.\S+/gi, '').replace(/\S+@\S+\.\S+/g, '');
    for (const [re, rep] of ABBR) t = t.replace(re, rep);
    t = t.replace(/[#*_|<>{}\\^~`=+]/g, ' ').replace(/\s+([,.;:!?])/g, '$1').replace(/\s+/g, ' ').trim();
    if (t && !/[.!?:;"')]$/.test(t)) t += '.';
    return t;
  }
  function mdToHtml(md) {
    if (!md) return '';
    let s = String(md).replace(/\r\n/g, '\n');
    s = s.replace(/<!--[\s\S]*?-->/g, '');
    s = s.replace(/<div[^>]*sharingbuttons[^>]*>[\s\S]*?<\/div>/gi, '');
    s = s.replace(/!\[[^\]]*]\([^)]+\)/g, '');
    s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
    s = s.replace(/^\s*#[A-Za-z][\w-]*(?:\s+#[A-Za-z][\w-]*)*\s*$/gm, '');
    if (/<(p|div|h[1-6]|li|article|blockquote)\b/i.test(s) && /<\/(p|div|h[1-6]|li|article|blockquote)>/i.test(s)) {
      return s;
    }
    s = s.replace(/^#{1,6}\s+(.+)$/gm, '<h3>$1</h3>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/__([^_]+)__/g, '$1');
    s = s.replace(/\*([^*]+)\*/g, '$1');
    s = s.replace(/^>\s?(.+)$/gm, '<blockquote>$1</blockquote>');
    s = s.replace(/^\s*[-*+]\s+(.+)$/gm, '<li>$1</li>');
    s = s.replace(/^\s*\d+\.\s+(.+)$/gm, '<li>$1</li>');
    return s.split(/\n{2,}/).map((block) => {
      const t = block.trim();
      if (!t) return '';
      if (/^<(h\d|li|blockquote|p|ul|ol)\b/i.test(t)) return t;
      return '<p>' + t.replace(/\n/g, ' ') + '</p>';
    }).join('');
  }
  function articleText(html) {
    const doc = new DOMParser().parseFromString('<div id="x">' + html + '</div>', 'text/html');
    const root = doc.getElementById('x');
    root.querySelectorAll(DROP).forEach((el) => el.remove());
    root.querySelectorAll('a').forEach((a) => { if (/^\s*(https?:\/\/|www\.)/i.test(a.textContent)) a.remove(); });
    const words = (t) => (t.match(/[a-z0-9']+/gi) || []).length;
    let blocks = Array.from(root.querySelectorAll('p,h1,h2,h3,h4,h5,h6,li,blockquote,pre'))
      .filter((el) => !el.querySelector('p,li,blockquote'))
      .map((el) => el.textContent.replace(/\s+/g, ' ').trim())
      .filter((t) => words(t) >= 4 || /[.!?]["')]?$/.test(t) && words(t) >= 2 && !/^(more|via|source|photo|credit)\b/i.test(t));
    if (!blocks.length) blocks = [root.textContent.replace(/\s+/g, ' ').trim()];
    const out = [];
    for (const b of blocks) {
      if (!b || BOILER.test(b)) continue;
      const clean = speakable(b);
      if (clean) out.push(clean);
    }
    return out.join(' ');
  }
  function isSpanish(lang, title) {
    const l = String(lang || '').toLowerCase();
    if (l === 'es' || l.startsWith('es-') || l.startsWith('es_')) return true;
    return /[¡¿]/.test(title || '');
  }
  function takeByline(body, author) {
    let html = body || '';
    let who = author || '';
    const m = html.match(/^\s*By\s+([^\n<]+)\s*$/m);
    if (m) {
      const name = m[1].replace(/\s+/g, ' ').trim();
      if (!who || /^staff$/i.test(who)) who = name;
      html = html.replace(/^\s*By\s+[^\n<]+\s*$/m, '');
    }
    if (/^staff$/i.test(who)) who = '';
    return { html, author: who };
  }

  /* ---------- offline / calm status banners ---------- */
  function fmtSavedDate(iso) {
    if (!iso) return 'earlier';
    const d = new Date(iso);
    if (isNaN(d)) return 'earlier';
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }
  function showOfflineNote(text) {
    const el = $('offlineNote');
    if (!el) return;
    el.textContent = text;
    el.hidden = false;
  }
  function hideOfflineNote() {
    const el = $('offlineNote');
    if (el) el.hidden = true;
  }

  /* ---------- article sources ---------- */
  function feedError(text) {
    const e = new Error('Feed unavailable. ' + text);
    e.feed = text;
    return e;
  }
  function parseWriteAs(data) {
    const posts = (data && data.data && Array.isArray(data.data.posts)) ? data.data.posts : [];
    return posts.map((p) => {
      const title = plain(p.title || '');
      const date = p.created ? new Date(p.created) : null;
      const rawAuthor = (p.authors && p.authors[0] && p.authors[0].name) || '';
      const taken = takeByline(p.body || '', rawAuthor);
      const url = p.url || (p.slug ? ('https://fightbacknews.org/' + p.slug) : '');
      return {
        id: String(p.id || p.slug || title),
        title,
        date: date && !isNaN(date) ? date : null,
        author: taken.author,
        url,
        html: mdToHtml(taken.html),
        spanish: isSpanish(p.language, title),
        isStudy: false
      };
    });
  }
  function parseFeed(xmlText) {
    const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) throw feedError('The feed text could not be read as XML.');
    const items = Array.from(doc.getElementsByTagName('item'));
    if (!items.length) throw feedError('The feed has no articles.');
    return items.map((it, i) => {
      const pick = (tag) => { const el = it.getElementsByTagName(tag)[0]; return el ? el.textContent.trim() : ''; };
      const ns = (uri, tag) => { const el = it.getElementsByTagNameNS(uri, tag)[0]; return el ? el.textContent.trim() : ''; };
      const date = new Date(pick('pubDate'));
      const title = plain(pick('title'));
      const link = pick('link');
      const guid = pick('guid') || link || ('rss-' + i);
      const taken = takeByline(ns(NS_CONTENT, 'encoded') || pick('description'), ns(NS_DC, 'creator'));
      return {
        id: guid,
        title,
        date: isNaN(date) ? null : date,
        author: taken.author,
        url: link,
        html: taken.html,
        spanish: isSpanish('', title),
        isStudy: false
      };
    });
  }
  async function loadFeedXml() {
    if (manualXml) return { xml: manualXml, source: 'saved feed' };
    let res;
    try {
      res = await corsFetch(FEED_URL);
    } catch (e) {
      throw feedError(navigator.onLine === false ? 'You appear to be offline.' : 'The request was blocked or the site is down.');
    }
    if (!res.ok) throw feedError('The site answered with error ' + res.status + '.');
    return { xml: await res.text(), source: 'live feed' };
  }

  function rebuildCatalog(status) {
    const seen = new Set();
    catalog = [];
    for (const a of studyQueue) {
      if (!a || !a.id || seen.has(a.id)) continue;
      seen.add(a.id);
      catalog.push(a);
    }
    const sortedFeed = feedCatalog.slice().sort((a, b) => (b.date ? b.date.getTime() : 0) - (a.date ? a.date.getTime() : 0));
    for (const a of sortedFeed) {
      const id = a.id || a.title;
      if (seen.has(id)) continue;
      seen.add(id);
      catalog.push(a);
      if (catalog.length >= MAX_LIST + studyQueue.length) break;
    }
    const keep = new Set(catalog.map((a) => a.id));
    selected = new Set([...selected].filter((id) => keep.has(id)));
    if (!userTouched && catalog.length && selected.size === 0) {
      if (!(learnerMode && selectLessonStories())) selectLatest(Math.min(5, catalog.length), false);
    }
    renderList();
    updateCommuteEstimates();
    updateLearnerUi();
    if (status) $('listStatus').textContent = status;
  }

  function setCatalog(list, label, status, persistCache) {
    feedCatalog = (list || []).slice(0, MAX_LIST);
    sourceLabel = label;
    if (persistCache && Store && feedCatalog.length) {
      Store.saveCachedFeed(feedCatalog, label);
      usingCachedFeed = false;
      cachedFeedSavedAt = null;
      hideOfflineNote();
    }
    rebuildCatalog(status);
  }

  async function loadFromWriteAs() {
    const page1 = await corsFetch(WRITEAS_URL + '1');
    if (!page1.ok) throw new Error('Write.as answered with error ' + page1.status + '.');
    const first = parseWriteAs(await page1.json());
    if (!first.length) throw new Error('Write.as returned no articles.');
    setCatalog(first, 'Fight Back! News (Write.as)', first.length + ' articles loaded. Getting more…', true);
    const rest = [];
    for (let p = 2; p <= WRITEAS_PAGES; p++) rest.push(corsFetch(WRITEAS_URL + p).then(async (res) => {
      if (!res.ok) throw new Error('page ' + p);
      return parseWriteAs(await res.json());
    }));
    const settled = await Promise.allSettled(rest);
    const extra = [];
    let failed = 0;
    settled.forEach((r) => {
      if (r.status === 'fulfilled') extra.push(...r.value);
      else failed++;
    });
    setCatalog(first.concat(extra), 'Fight Back! News (Write.as)', '', true);
    $('listStatus').textContent = failed
      ? catalog.length + ' articles from Fight Back! News. Some later pages could not be loaded.'
      : catalog.length + ' articles from Fight Back! News.';
  }
  async function loadFromRss(reason) {
    const { xml, source } = await loadFeedXml();
    const items = parseFeed(xml);
    const note = source === 'saved feed'
      ? items.length + ' articles from the saved feed.'
      : items.length + ' articles from the news feed' + (reason ? ' (the longer list was unavailable).' : '.');
    setCatalog(items, source, note, source !== 'saved feed');
  }

  function loadCachedFeedFallback(offline) {
    const cached = Store && Store.loadCachedFeed();
    if (!cached || !cached.articles.length) return false;
    usingCachedFeed = true;
    cachedFeedSavedAt = cached.savedAt;
    const when = fmtSavedDate(cached.savedAt);
    const msg = offline
      ? 'Offline — showing saved stories from ' + when + '.'
      : 'Showing saved stories from ' + when + ' (live feed unreachable).';
    $('feedAlert').hidden = true;
    showOfflineNote(msg);
    setCatalog(cached.articles, 'saved offline copy', cached.articles.length + ' saved stories ready offline.', false);
    return true;
  }

  async function loadArticles() {
    $('listStatus').textContent = 'Loading articles…';
    $('feedAlert').hidden = true;
    if (manualXml) {
      try { await loadFromRss(); hideOfflineNote(); }
      catch (e) { showFeedAlert(e.feed || e.message); $('listStatus').textContent = 'Could not read the saved feed.'; }
      return;
    }
    if (navigator.onLine === false) {
      if (loadCachedFeedFallback(true)) return;
      if (studyQueue.length) {
        showOfflineNote('Offline — showing your Study Reader items.');
        rebuildCatalog(studyQueue.length + ' Study Reader item' + (studyQueue.length === 1 ? '' : 's') + ' ready offline.');
        return;
      }
      showOfflineNote('Offline — no saved stories yet. Connect once to cache the feed, or paste text in Study Reader in Settings.');
      $('listStatus').textContent = 'Offline. Paste text in Study Reader or upload a saved .xml feed.';
      return;
    }
    try {
      await loadFromWriteAs();
    } catch (e) {
      try {
        await loadFromRss(true);
      } catch (e2) {
        if (loadCachedFeedFallback(navigator.onLine === false)) return;
        if (studyQueue.length) {
          showOfflineNote('Live feed unreachable — showing your Study Reader items.');
          rebuildCatalog(studyQueue.length + ' Study Reader item' + (studyQueue.length === 1 ? '' : 's') + ' ready.');
          return;
        }
        showFeedAlert(e2.feed || (navigator.onLine === false ? 'You appear to be offline.' : 'The request was blocked or the site is down.'));
        $('listStatus').textContent = 'Could not load articles.';
      }
    }
  }

  window.addEventListener('offline', () => {
    if (catalog.length) {
      const when = cachedFeedSavedAt ? fmtSavedDate(cachedFeedSavedAt) : 'this session';
      showOfflineNote('Offline — showing saved stories from ' + when + '.');
    }
  });
  window.addEventListener('online', () => {
    if (!usingCachedFeed) hideOfflineNote();
  });

  /* ---------- Commute Mix estimates ---------- */
  function estimateArticleSec(a, voiceId) {
    if (!a) return 0;
    if (!a.isStudy) {
      if (learnerMode) {
        const le = learnerEntry(a.id, voiceId);
        if (le && typeof le.durationSec === 'number' && le.durationSec > 0) return le.durationSec;
      } else {
        const pe = prebuiltEntry(a.id, voiceId);
        if (pe && typeof pe.durationSec === 'number' && pe.durationSec > 0) return pe.durationSec;
      }
    }
    const text = (a.title || '') + ' ' + articleText(a.html || '');
    const words = (text.match(/[a-z0-9\u00c0-\u024f']+/gi) || []).length;
    return Math.max(20, (words / 150) * 60);
  }
  function fmtEstMin(sec) {
    const mins = Math.max(1, Math.round(sec / 60));
    return '(~' + mins + ' min)';
  }
  function updateCommuteEstimates() {
    const v = currentVoice();
    [3, 5, 10].forEach((n) => {
      const el = $('est' + n);
      if (!el) return;
      if (!catalog.length) { el.textContent = ''; return; }
      const slice = catalog.slice(0, Math.min(n, catalog.length));
      const sec = slice.reduce((acc, a) => acc + estimateArticleSec(a, v), 0);
      el.textContent = fmtEstMin(sec);
    });
  }

  /* ---------- picker ---------- */
  function shortDate(d) {
    if (!d) return '';
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }
  function selectedArticles() {
    return catalog.filter((a) => selected.has(a.id));
  }
  function updateCount() {
    const picks = selectedArticles();
    const n = picks.length;
    const v = currentVoice();
    const est = n > 0 ? ' · ' + fmtEstMin(picks.reduce((acc, a) => acc + estimateArticleSec(a, v), 0)).replace(/[()]/g, '') : '';
    $('selectedCount').textContent = n + ' / ' + MAX_SELECT + ' selected' + est;
    $('clearSel').disabled = building || n === 0;
    const hint = $('countHint');
    if (n === MAX_SELECT) { hint.textContent = 'Long build: keep the screen on and this page in front.'; hint.classList.add('warn'); }
    else { hint.textContent = ''; hint.classList.remove('warn'); }
    const atCap = n >= MAX_SELECT;
    document.querySelectorAll('#articleList input[type=checkbox]').forEach((box) => {
      box.disabled = building || (atCap && !box.checked);
    });
    updateLearnerVocabButtons();
  }
  function renderList() {
    const q = ($('filter').value || '').trim().toLowerCase();
    const root = $('articleList');
    root.innerHTML = '';
    let shown = 0;
    catalog.forEach((a) => {
      const hay = ((a.title || '') + ' ' + shortDate(a.date)).toLowerCase();
      if (q && hay.indexOf(q) === -1) return;
      shown++;
      const label = document.createElement('label');
      label.className = 'article';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.value = a.id;
      box.checked = selected.has(a.id);
      box.addEventListener('change', () => {
        userTouched = true;
        if (box.checked) {
          if (selected.size >= MAX_SELECT) { box.checked = false; return; }
          selected.add(a.id);
        } else {
          selected.delete(a.id);
        }
        updateCount();
      });
      const body = document.createElement('span');
      body.className = 'article-body';
      const date = document.createElement('span');
      date.className = 'article-date';
      date.textContent = a.isStudy ? 'Study Reader' : (shortDate(a.date) || 'No date');
      body.appendChild(date);
      if (a.isStudy) {
        const sb = document.createElement('span');
        sb.className = 'badge badge-study';
        sb.textContent = 'Study';
        body.appendChild(sb);
      }
      if (a.spanish) {
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = 'Spanish';
        body.appendChild(badge);
      }
      if (!a.isStudy) {
        if (learnerMode) {
          if (learnerEntry(a.id, currentVoice())) {
            const les = document.createElement('span');
            les.className = 'badge badge-lesson';
            les.textContent = 'Lesson';
            body.appendChild(les);
          }
        } else if (prebuiltEntry(a.id, currentVoice())) {
          const inst = document.createElement('span');
          inst.className = 'badge badge-instant';
          inst.textContent = 'Instant';
          body.appendChild(inst);
        }
      }
      const title = document.createElement('span');
      title.className = 'article-title';
      title.textContent = a.title || 'Untitled';
      body.appendChild(title);
      label.appendChild(box);
      label.appendChild(body);
      root.appendChild(label);
    });
    if (catalog.length && q && shown === 0) {
      const p = document.createElement('p');
      p.className = 'hint empty';
      p.textContent = 'No titles match that filter.';
      root.appendChild(p);
    }
    updateCount();
  }
  function selectLatest(n, fromUser) {
    if (!catalog.length) return;
    if (fromUser) userTouched = true;
    const take = Math.min(n, MAX_SELECT, catalog.length);
    selected = new Set(catalog.slice(0, take).map((a) => a.id));
    renderList();
  }
  $('latest3').addEventListener('click', () => selectLatest(3, true));
  $('latest5').addEventListener('click', () => selectLatest(5, true));
  $('latest10').addEventListener('click', () => selectLatest(10, true));
  $('clearSel').addEventListener('click', () => { userTouched = true; selected = new Set(); renderList(); });
  $('filter').addEventListener('input', renderList);

  /* ---------- script / filenames / tags / show notes ---------- */
  function longDate(d, withYear) {
    const o = { weekday: 'long', month: 'long', day: 'numeric' };
    if (withYear) o.year = 'numeric';
    return d.toLocaleDateString('en-US', o);
  }
  function spokenTransition(a, idx, total) {
    const title = speakable(a.title || 'Untitled').replace(/\.$/, '');
    const datePart = a.date
      ? (a.spanish ? (', ' + spanishLongDate(a.date)) : (', ' + longDate(a.date, false)))
      : '';
    let head = 'Article ' + (idx + 1) + ' of ' + total + ': ' + title + datePart + '.';
    if (a.author) head += (a.spanish ? ' Por ' : ' By ') + speakable(a.author);
    return head;
  }
  function makeScript(articles, today) {
    const n = articles.length;
    const parts = [{ kind: 'speak', text: 'Fight Back! News digest. ' + n + (n === 1 ? ' article, ' : ' articles, ') + longDate(today, true) + '.', label: 'Intro' },
      { kind: 'silence', seconds: 1.2 }];
    articles.forEach((a, i) => {
      parts.push({ kind: 'speak', text: spokenTransition(a, i, n), article: i, lang: articleLang(a) });
      parts.push({ kind: 'silence', seconds: 0.7 });
      parts.push({ kind: 'speak', text: articleText(a.html), article: i, body: true, lang: articleLang(a) });
      parts.push({ kind: 'silence', seconds: 2 });
    });
    parts.push({ kind: 'speak', text: "End of digest. Fight Back! News: news and views from the people's struggle.", label: 'Outro' });
    parts.push({ kind: 'silence', seconds: 1 });
    return parts;
  }
  function isoDay(d) {
    const p = (x) => String(x).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }
  function safeName(s) {
    return String(s || '')
      .replace(/[\/\\:*?"<>|]/g, ' ')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  function fileName(d, articles) {
    const day = isoDay(d);
    const list = articles || [];
    const n = list.length;
    if (n === 1) {
      let title = safeName(list[0].title || 'Untitled');
      if (title.length > 60) {
        const cut = title.slice(0, 60);
        title = (cut.replace(/\s+\S*$/, '') || cut).trim();
      }
      return safeName('Fight Back News - ' + day + ' - ' + title) + '.mp3';
    }
    return 'Fight Back News - ' + day + ' (' + n + ' articles).mp3';
  }
  function learnerFileName(d, articles) {
    const n = (articles || []).length;
    return 'Fight Back News - Spanish Learner - ' + isoDay(d) + ' (' + n + (n === 1 ? ' article' : ' articles') + ').mp3';
  }
  function learnerTagTitle(articles, today) {
    const when = today.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
    if (articles.length === 1) return 'Spanish Learner — ' + (articles[0].title || 'Untitled');
    return 'Spanish Learner — ' + when + ' (' + articles.length + ' articles)';
  }
  function tagTitle(articles, today) {
    if (articles.length === 1) return articles[0].title || 'Untitled';
    const when = today.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
    return 'Fight Back! News Digest — ' + when + ' (' + articles.length + ' articles)';
  }
  function formatShowNotes(articles, title, today) {
    const lines = [title || ('Fight Back! News Digest — ' + shortDate(today)), ''];
    articles.forEach((a, i) => {
      const dateStr = a.isStudy ? 'Study Reader' : (shortDate(a.date) || 'No date');
      lines.push((i + 1) + '. ' + (a.title || 'Untitled') + ' (' + dateStr + ')');
      if (a.url) lines.push('   ' + a.url);
    });
    return lines.join('\n');
  }

  /* ---------- Spanish Learner vocab export ---------- */
  function collectVocab(articles, voiceId) {
    const v = (voiceId && voiceId.startsWith('kokoro-')) ? voiceId : DEFAULT_VOICE;
    const groups = [];
    (articles || []).forEach((a) => {
      const entry = learnerEntry(a.id, v);
      if (entry && Array.isArray(entry.vocab) && entry.vocab.length) {
        groups.push({ title: a.title || 'Untitled', vocab: entry.vocab });
      }
    });
    return groups;
  }
  function formatVocabText(groups, today) {
    const lines = ['Fight Back! News — Spanish Learner Vocabulary (' + isoDay(today || new Date()) + ')', ''];
    groups.forEach((g) => {
      lines.push(g.title);
      g.vocab.forEach((pair) => {
        lines.push('  - ' + (pair.es || '') + ' — ' + (pair.en || ''));
      });
      lines.push('');
    });
    return lines.join('\n').trim() + '\n';
  }
  async function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* fallback */ }
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (e) {
      return false;
    }
  }
  function triggerBlobDownload(blob, filename) {
    const u = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = u;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(u), 2000);
  }
  function updateLearnerVocabButtons() {
    const tools = $('learnerTools');
    if (!tools) return;
    tools.hidden = !learnerMode;
    if (!learnerMode) return;
    const groups = collectVocab(selectedArticles(), currentVoice());
    const has = groups.length > 0;
    if ($('copyVocabTop')) $('copyVocabTop').disabled = !has;
    if ($('downloadVocabTop')) $('downloadVocabTop').disabled = !has;
    if ($('learnerVocabStatus')) {
      const count = groups.reduce((n, g) => n + g.vocab.length, 0);
      $('learnerVocabStatus').textContent = has
        ? count + ' vocab words ready from ' + groups.length + ' selected lesson' + (groups.length === 1 ? '' : 's') + '.'
        : 'Select a story with a Lesson badge to export its vocabulary list.';
    }
  }

  /* ---------- RSS .xml export for sharing ---------- */
  function xmlEsc(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
  function exportFeedXml(articles) {
    const now = new Date().toUTCString();
    const items = (articles || []).map((a) => {
      const cdata = String(a.html || '').replace(/]]>/g, ']]]]><![CDATA[>');
      const pub = a.date instanceof Date && !isNaN(a.date) ? a.date.toUTCString() : now;
      return '  <item>\n' +
        '    <title>' + xmlEsc(a.title || 'Untitled') + '</title>\n' +
        (a.url ? '    <link>' + xmlEsc(a.url) + '</link>\n' : '') +
        '    <guid>' + xmlEsc(a.id || a.title) + '</guid>\n' +
        '    <pubDate>' + xmlEsc(pub) + '</pubDate>\n' +
        (a.author ? '    <dc:creator>' + xmlEsc(a.author) + '</dc:creator>\n' : '') +
        '    <content:encoded><![CDATA[' + cdata + ']]></content:encoded>\n' +
        '  </item>';
    }).join('\n');
    return '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<rss version="2.0" xmlns:content="' + NS_CONTENT + '" xmlns:dc="' + NS_DC + '">\n' +
      '<channel>\n' +
      '  <title>Fight Back! News (Shared Feed)</title>\n' +
      '  <link>https://fightbacknews.org/</link>\n' +
      '  <description>Shared offline feed from Fight Back! Digest</description>\n' +
      '  <lastBuildDate>' + xmlEsc(now) + '</lastBuildDate>\n' +
      items + '\n' +
      '</channel>\n</rss>\n';
  }

  function loadCover() {
    if (coverBytes) return Promise.resolve(coverBytes);
    if (coverPromise) return coverPromise;
    coverPromise = fetch('cover.jpg').then((res) => {
      if (!res.ok) return null;
      return res.arrayBuffer();
    }).then((buf) => {
      coverBytes = buf ? new Uint8Array(buf) : null;
      return coverBytes;
    }).catch(() => null);
    return coverPromise;
  }

  /* ---------- wake lock ---------- */
  async function lockScreen() {
    if (!('wakeLock' in navigator)) { $('wakeNote').textContent = 'Keep your screen on while this runs.'; return; }
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      $('wakeNote').textContent = 'Keeping the screen awake while building.';
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch (e) {
      $('wakeNote').textContent = 'Keep your screen on while this runs.';
    }
  }
  function unlockScreen() { if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; } }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && building && !wakeLock) lockScreen();
  });

  /* ---------- UI helpers ---------- */
  function setStatus(t) { $('status').textContent = t; }
  function setProgress(frac, etaText) {
    const pct = Math.max(0, Math.min(100, Math.floor(frac * 100)));
    $('bar').value = pct;
    $('pct').textContent = pct + '%';
    $('eta').textContent = etaText || '';
  }
  function fmtTime(sec) {
    sec = Math.max(0, Math.round(sec));
    const m = Math.floor(sec / 60), s = sec % 60;
    return m ? m + ' min ' + String(s).padStart(2, '0') + ' s' : s + ' s';
  }
  function fmtClock(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    const m = Math.floor(sec / 60), s = sec % 60;
    return m + ':' + String(s).padStart(2, '0');
  }
  function logItems(articles) {
    const ol = $('log'); ol.innerHTML = '';
    articles.forEach((a) => {
      const li = document.createElement('li');
      li.textContent = a.title || 'Untitled';
      ol.appendChild(li);
    });
  }
  function markItem(i, state) {
    const li = $('log').children[i];
    if (li) li.className = state;
  }
  const PICKER_CONTROLS = ['latest3', 'latest5', 'latest10', 'filter', 'clearSel', 'voiceSelect', 'build', 'learnerMode', 'learnerUseKokoro', 'lightModeToggle'];
  function learnerBlocksBuild() {
    return learnerMode && !currentVoice().startsWith('kokoro-');
  }
  function setBuilding(on) {
    building = on;
    PICKER_CONTROLS.forEach((id) => { if ($(id)) $(id).disabled = on; });
    if (!on && $('build')) $('build').disabled = learnerBlocksBuild();
    if (!on) updateCount();
    else document.querySelectorAll('#articleList input[type=checkbox]').forEach((box) => { box.disabled = true; });
    $('cancel').hidden = !on;
  }
  function showFeedAlert(text) {
    $('feedAlertText').textContent = text;
    $('feedAlert').hidden = false;
    $('fallback').open = true;
  }

  /* ---------- voice preference & Light / Burner-phone mode ---------- */
  function detectLowResource() {
    const mem = typeof navigator.deviceMemory === 'number' ? navigator.deviceMemory : null;
    const cores = typeof navigator.hardwareConcurrency === 'number' ? navigator.hardwareConcurrency : null;
    if (mem !== null && mem <= 3) return 'low-memory';
    if (cores !== null && cores <= 2) return 'low-cpu';
    return null;
  }
  function readSavedVoice() {
    try {
      const v = localStorage.getItem(VOICE_KEY);
      if (v && VALID_VOICES[v]) return v;
    } catch (e) { /* private mode */ }
    return null;
  }
  function currentVoice() {
    const sel = $('voiceSelect');
    const v = sel ? sel.value : DEFAULT_VOICE;
    return VALID_VOICES[v] ? v : DEFAULT_VOICE;
  }
  function saveVoice(v) {
    if (!VALID_VOICES[v]) return;
    try { localStorage.setItem(VOICE_KEY, v); } catch (e) { /* private mode */ }
  }
  function updateFirstNote() {
    const v = currentVoice();
    const isKokoro = v.startsWith('kokoro-');
    $('firstNote').textContent = isKokoro
      ? 'The first build downloads the Kokoro voice (about 125 MB) once. Use Wi-Fi and keep the screen on. After that, the voice stays on this phone.'
      : 'The first build downloads the Piper voice (about 95 MB) once. Use Wi-Fi and keep the screen on. After that, the voice stays on this phone.';
  }
  function applyLightMode(on, fromUser, reasonNote) {
    lightMode = !!on;
    if ($('lightModeToggle')) $('lightModeToggle').checked = lightMode;
    if (fromUser && Store) Store.lsSet(LIGHT_KEY, lightMode ? '1' : '0');
    if (lightMode && $('voiceSelect')) {
      $('voiceSelect').value = 'piper-ljspeech';
      if (fromUser) saveVoice('piper-ljspeech');
    } else if (!lightMode && fromUser && $('voiceSelect') && currentVoice() === 'piper-ljspeech') {
      $('voiceSelect').value = DEFAULT_VOICE;
      saveVoice(DEFAULT_VOICE);
    }
    if (reasonNote && $('lightModeNote')) $('lightModeNote').textContent = reasonNote;
    updateFirstNote();
    updateCommuteEstimates();
    if (catalog.length) renderList();
    updateLearnerUi();
  }
  function initVoiceAndLightMode() {
    const crashedVoice = Store && Store.lsGet(Store.KEYS.IN_PROGRESS);
    if (crashedVoice) {
      Store.lsDel(Store.KEYS.IN_PROGRESS);
      if (crashedVoice.startsWith('kokoro-')) {
        const fails = parseInt(Store.lsGet(Store.KEYS.KOKORO_FAILS) || '0', 10) + 1;
        Store.lsSet(Store.KEYS.KOKORO_FAILS, String(fails));
        Store.lsSet(LIGHT_KEY, '1');
        saveVoice('piper-ljspeech');
        applyLightMode(true, false, 'Last Kokoro build did not finish — switched to Light mode (Piper) so builds stay reliable.');
        return;
      }
    }
    const savedLight = Store && Store.lsGet(LIGHT_KEY);
    const savedVoice = readSavedVoice();
    const lowRes = detectLowResource();
    const prevFails = parseInt((Store && Store.lsGet(Store.KEYS.KOKORO_FAILS)) || '0', 10);

    if (savedLight === '1') {
      applyLightMode(true, false);
    } else if (!savedVoice && (lowRes || prevFails > 0)) {
      const note = prevFails > 0
        ? 'Previous Kokoro issue detected — Light mode (Piper) is recommended on this device.'
        : 'Older or low-memory phone detected — Light mode (Piper) is recommended so builds do not crash.';
      applyLightMode(true, false, note);
    } else {
      if ($('voiceSelect')) $('voiceSelect').value = savedVoice || DEFAULT_VOICE;
      lightMode = currentVoice() === 'piper-ljspeech' && savedLight === '1';
      if ($('lightModeToggle')) $('lightModeToggle').checked = lightMode;
      updateFirstNote();
    }
  }
  if ($('voiceSelect')) {
    $('voiceSelect').addEventListener('change', () => {
      const v = currentVoice();
      saveVoice(v);
      if (v.startsWith('kokoro-') && lightMode) {
        lightMode = false;
        if ($('lightModeToggle')) $('lightModeToggle').checked = false;
        if (Store) Store.lsSet(LIGHT_KEY, '0');
      }
      updateFirstNote();
      updateCommuteEstimates();
      if (learnerMode && !userTouched && catalog.length) selectLessonStories();
      if (catalog.length) renderList();
      updateLearnerUi();
    });
  }
  if ($('lightModeToggle')) {
    $('lightModeToggle').addEventListener('change', () => {
      applyLightMode($('lightModeToggle').checked, true);
    });
  }

  /* ---------- build helpers ---------- */
  function fmtBuildTime(sec) {
    if (sec < 10) return Math.max(0.1, sec).toFixed(1) + 's';
    return fmtTime(sec);
  }
  function spanishLongDate(d) {
    const days = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
    const months = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
    return days[d.getDay()] + ', ' + d.getDate() + ' de ' + months[d.getMonth()];
  }
  function articleLang(a) {
    return a && a.spanish ? 'es' : 'en';
  }
  function bytesToMs(byteLen) {
    return Math.round((byteLen * 8) / KBPS);
  }
  function withTimeout(promise, ms, label) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(label + ' timed out')), ms);
      promise.then(
        (v) => { clearTimeout(t); resolve(v); },
        (e) => { clearTimeout(t); reject(e); }
      );
    });
  }

  async function ensureWorker(voiceId, onMp3) {
    const voiceLabel = voiceId === 'piper-ljspeech' ? 'Piper voice' : 'Kokoro voice';
    const onLoad = (m) => { if (m.total) setStatus('Loading the ' + voiceLabel + '... ' + Math.round(100 * m.loaded / m.total) + '%'); };
    const initTimeout = voiceId.startsWith('kokoro-') ? 90000 : 120000;
    if (!speech) {
      setStatus('Loading the ' + voiceLabel + '...');
      speech = new Speech({ load: onLoad, mp3: onMp3 });
      await withTimeout(speech.ask({ type: 'init', voice: voiceId }), initTimeout, voiceLabel + ' load');
      activeWorkerVoice = voiceId;
    } else {
      speech.h.load = onLoad;
      speech.h.mp3 = onMp3;
      if (activeWorkerVoice !== voiceId) {
        setStatus('Loading the ' + voiceLabel + '...');
        await withTimeout(speech.ask({ type: 'init', voice: voiceId }), initTimeout, voiceLabel + ' load');
        activeWorkerVoice = voiceId;
      }
    }
    if (cancelRequested) throw new Error('cancelled');
  }

  async function synthShortTransition(text, lang) {
    const buf = [];
    speech.h.mp3 = (m) => { if (!cancelRequested) buf.push(m.bytes); };
    await speech.ask({ type: 'begin', kbps: KBPS });
    const r = await withTimeout(speech.ask({ type: 'speak', text, lang: lang || 'en' }), 30000, 'Transition');
    if (r.type === 'cancelled') throw new Error('cancelled');
    await speech.ask({ type: 'silence', seconds: 0.5 });
    await speech.ask({ type: 'end' });
    return buf;
  }

  async function runVoiceBuild(articles, script, voiceId) {
    const chunks = [];
    let totalBytes = 0;
    const chapterStarts = new Map();
    const chapterEnds = new Map();
    const isKokoro = voiceId.startsWith('kokoro-');

    await ensureWorker(voiceId, (m) => { if (!cancelRequested) { chunks.push(m.bytes); totalBytes += m.bytes.length; } });

    const speakParts = script.filter((p) => p.kind === 'speak');
    const counted = await speech.ask({ type: 'count', texts: speakParts.map((p) => p.text) });
    speakParts.forEach((p, i) => { p.chunks = counted.chunks[i]; });
    const totalChunks = speakParts.reduce((a, p) => a + p.chunks, 0) || 1;
    let doneChunks = 0;
    const t0 = performance.now();

    await speech.ask({ type: 'begin', kbps: KBPS });
    speech.h.mp3 = (m) => {
      if (cancelRequested) return;
      chunks.push(m.bytes);
      totalBytes += m.bytes.length;
      if (m.chunk) {
        doneChunks++;
        const el = (performance.now() - t0) / 1000;
        const left = el / doneChunks * (totalChunks - doneChunks);
        setProgress(doneChunks / totalChunks, doneChunks > 2 ? 'about ' + fmtTime(left) + ' left' : 'estimating...');
      }
    };

    for (const part of script) {
      if (cancelRequested) throw new Error('cancelled');
      if (part.kind === 'silence') { await speech.ask({ type: 'silence', seconds: part.seconds }); continue; }
      if (part.article !== undefined) {
        if (!chapterStarts.has(part.article)) chapterStarts.set(part.article, bytesToMs(totalBytes));
        markItem(part.article, 'on');
        setStatus('Article ' + (part.article + 1) + ' of ' + articles.length + ': ' + (articles[part.article].title || 'Untitled'));
      } else {
        setStatus(part.label + '...');
      }
      const p = speech.ask({ type: 'speak', text: part.text, lang: part.lang || 'en' });
      const r = isKokoro ? await withTimeout(p, 60000, 'Kokoro synthesis') : await p;
      if (r.type === 'cancelled') throw new Error('cancelled');
      if (part.body) {
        chapterEnds.set(part.article, bytesToMs(totalBytes));
        markItem(part.article, 'ok');
      }
    }
    await speech.ask({ type: 'end' });
    if (cancelRequested) throw new Error('cancelled');

    const chapters = articles.map((a, i) => {
      const s = chapterStarts.get(i) || 0;
      const e = Math.max(s + 1000, chapterEnds.get(i) || bytesToMs(totalBytes));
      return { title: (i + 1) + '. ' + (a.title || 'Untitled'), startMs: s, endMs: e };
    });
    return { chunks, chapters, elapsedSec: (performance.now() - t0) / 1000 };
  }

  function mbLabel(bytes) {
    return (bytes / 1048576).toFixed(1) + ' MB';
  }

  async function fetchPrebuiltMp3(entry, onBytes) {
    const res = await fetch(entry.file, { cache: 'no-cache' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const total = Number(res.headers.get('content-length')) || (entry && entry.bytes) || 0;
    if (!res.body || !res.body.getReader) {
      const buf = await res.arrayBuffer();
      if (!buf || !buf.byteLength) throw new Error('empty');
      if (onBytes) onBytes(buf.byteLength, total || buf.byteLength);
      return new Uint8Array(buf);
    }
    const reader = res.body.getReader();
    const chunks = [];
    let received = 0;
    while (true) {
      const step = await reader.read();
      if (step.done) break;
      chunks.push(step.value);
      received += step.value.byteLength;
      if (onBytes) onBytes(received, total);
    }
    if (!received) throw new Error('empty');
    const out = new Uint8Array(received);
    let off = 0;
    for (let i = 0; i < chunks.length; i++) {
      out.set(chunks[i], off);
      off += chunks[i].byteLength;
    }
    return out;
  }

  async function runMixedKokoroBuild(articles, prebuiltBytes, prebuiltEntries, voiceId, t0) {
    const speakPairs = [];
    for (let i = 0; i < articles.length; i++) {
      if (prebuiltBytes[i]) continue;
      speakPairs.push({ idx: i, head: spokenTransition(articles[i], i, articles.length), body: articleText(articles[i].html), lang: articleLang(articles[i]) });
    }

    let currentBuf = [];
    await ensureWorker(voiceId, (m) => { if (!cancelRequested) currentBuf.push(m.bytes); });

    const texts = [];
    speakPairs.forEach((p) => { texts.push(p.head); texts.push(p.body); });
    const counted = await speech.ask({ type: 'count', texts });
    const totalChunks = counted.chunks.reduce((a, c) => a + c, 0) || 1;
    let doneChunks = 0;
    const tSynth = performance.now();

    speech.h.mp3 = (m) => {
      if (cancelRequested) return;
      currentBuf.push(m.bytes);
      if (m.chunk) {
        doneChunks++;
        const el = (performance.now() - tSynth) / 1000;
        const left = el / doneChunks * (totalChunks - doneChunks);
        setProgress(doneChunks / totalChunks, doneChunks > 2 ? 'about ' + fmtTime(left) + ' left' : 'estimating...');
      }
    };

    const generated = new Map();
    for (const pair of speakPairs) {
      if (cancelRequested) throw new Error('cancelled');
      currentBuf = [];
      markItem(pair.idx, 'on');
      setStatus('Generating article ' + (pair.idx + 1) + ' of ' + articles.length + ': ' + (articles[pair.idx].title || 'Untitled'));
      await speech.ask({ type: 'begin', kbps: KBPS });
      let r = await withTimeout(speech.ask({ type: 'speak', text: pair.head, lang: pair.lang || 'en' }), 60000, 'Kokoro synthesis');
      if (r.type === 'cancelled') throw new Error('cancelled');
      await speech.ask({ type: 'silence', seconds: 0.7 });
      r = await withTimeout(speech.ask({ type: 'speak', text: pair.body, lang: pair.lang || 'en' }), 60000, 'Kokoro synthesis');
      if (r.type === 'cancelled') throw new Error('cancelled');
      await speech.ask({ type: 'end' });
      if (cancelRequested) throw new Error('cancelled');
      generated.set(pair.idx, currentBuf.slice());
      markItem(pair.idx, 'ok');
    }

    // Since Kokoro worker is now loaded, synthesize short spoken transitions for prebuilt articles too!
    const chunks = [];
    const chapters = [];
    let cursorMs = 0;
    for (let i = 0; i < articles.length; i++) {
      const startMs = cursorMs;
      if (prebuiltBytes[i]) {
        if (articles.length > 1) {
          try {
            const tr = await synthShortTransition('Article ' + (i + 1) + ': ' + speakable(articles[i].title || 'Untitled'), articleLang(articles[i]));
            for (const b of tr) { chunks.push(b); cursorMs += bytesToMs(b.length); }
          } catch (e) { /* skip transition on error */ }
        }
        chunks.push(prebuiltBytes[i]);
        const durMs = (prebuiltEntries[i] && prebuiltEntries[i].durationSec)
          ? Math.round(prebuiltEntries[i].durationSec * 1000)
          : bytesToMs(prebuiltBytes[i].length);
        cursorMs += durMs;
      } else {
        const g = generated.get(i) || [];
        for (let j = 0; j < g.length; j++) {
          chunks.push(g[j]);
          cursorMs += bytesToMs(g[j].length);
        }
      }
      const endMs = Math.max(startMs + 1000, cursorMs);
      chapters.push({ title: (i + 1) + '. ' + (articles[i].title || 'Untitled'), startMs, endMs });
      const pauseSec = i < articles.length - 1 ? 2.0 : 1.0;
      chunks.push(silentMp3(pauseSec));
      cursorMs += Math.round(pauseSec * 1000);
    }
    return { chunks, chapters, elapsedSec: (performance.now() - t0) / 1000 };
  }

  /* ---------- In-app player, speed, resume, chapters, Media Session ---------- */
  function applyPlaybackRate(rate, persist) {
    playbackRate = rate;
    const audio = $('preview');
    if (audio) audio.playbackRate = rate;
    document.querySelectorAll('.speed-btn').forEach((btn) => {
      const r = parseFloat(btn.getAttribute('data-rate'));
      const on = Math.abs(r - rate) < 0.01;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    if (persist && Store) Store.savePlaybackRate(rate);
  }

  function renderChapters(chapters) {
    const box = $('chapterBox');
    const list = $('chapterList');
    if (!box || !list) return;
    list.innerHTML = '';
    if (!Array.isArray(chapters) || chapters.length <= 1) {
      box.hidden = true;
      return;
    }
    chapters.forEach((ch) => {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chapter-btn';
      btn.textContent = fmtClock((ch.startMs || 0) / 1000) + ' — ' + (ch.title || 'Chapter');
      btn.addEventListener('click', () => {
        const audio = $('preview');
        if (!audio) return;
        audio.currentTime = (ch.startMs || 0) / 1000;
        audio.play().catch(() => {});
      });
      li.appendChild(btn);
      list.appendChild(li);
    });
    box.hidden = false;
  }

  function setupMediaSession(title, album) {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: title || 'Fight Back! News Digest',
        artist: 'Fight Back! News',
        album: album || 'Fight Back! News Digest',
        artwork: [
          { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' }
        ]
      });
      const audio = $('preview');
      navigator.mediaSession.setActionHandler('play', () => audio && audio.play().catch(() => {}));
      navigator.mediaSession.setActionHandler('pause', () => audio && audio.pause());
      navigator.mediaSession.setActionHandler('seekbackward', (d) => {
        if (audio) audio.currentTime = Math.max(0, audio.currentTime - ((d && d.seekOffset) || 15));
      });
      navigator.mediaSession.setActionHandler('seekforward', (d) => {
        if (audio) audio.currentTime = Math.min(audio.duration || Infinity, audio.currentTime + ((d && d.seekOffset) || 15));
      });
      navigator.mediaSession.setActionHandler('seekto', (d) => {
        if (audio && d && typeof d.seekTime === 'number') audio.currentTime = d.seekTime;
      });
    } catch (e) { /* unsupported action */ }
  }

  function presentDigest(rec, restored) {
    if (!rec || !rec.blob) return;
    lastBlob = rec.blob;
    lastFileName = rec.name || 'digest.mp3';
    lastDigestTitle = rec.title || 'Fight Back! News Digest';
    lastDigestId = rec.id || lastFileName;
    lastShowNotes = rec.showNotes || '';
    lastVocabGroups = Array.isArray(rec.vocabGroups) ? rec.vocabGroups : [];
    lastChapters = Array.isArray(rec.chapters) ? rec.chapters : [];

    if (lastUrl) URL.revokeObjectURL(lastUrl);
    lastUrl = URL.createObjectURL(lastBlob);

    const audio = $('preview');
    pendingResumeSec = Store ? Store.loadResumePosition(lastDigestId) : 0;
    audio.src = lastUrl;
    applyPlaybackRate(playbackRate, false);

    $('download').href = lastUrl;
    $('download').setAttribute('download', lastFileName);
    $('outName').textContent = lastFileName + ' · ' + (lastBlob.size / 1048576).toFixed(1) + ' MB · ' + (rec.sourceLabel || 'saved digest');
    if ($('outVocabRow')) $('outVocabRow').hidden = !lastVocabGroups.length;
    if ($('outActionHint')) $('outActionHint').textContent = '';
    if ($('resumeHint')) {
      if (restored && pendingResumeSec > 1) {
        $('resumeHint').textContent = 'Resumed at ' + fmtClock(pendingResumeSec) + '.';
        $('resumeHint').hidden = false;
      } else {
        $('resumeHint').hidden = true;
      }
    }
    renderChapters(lastChapters);
    setupMediaSession(lastDigestTitle, rec.album || 'Fight Back! News Digest');
    $('outBox').hidden = false;
  }

  const audioEl = $('preview');
  if (audioEl) {
    audioEl.addEventListener('loadedmetadata', () => {
      audioEl.playbackRate = playbackRate;
      if (pendingResumeSec > 0 && isFinite(audioEl.duration) && pendingResumeSec < audioEl.duration - 1) {
        try { audioEl.currentTime = pendingResumeSec; } catch (e) { /* ignore */ }
      }
      pendingResumeSec = 0;
    });
    const savePos = (force) => {
      if (!Store || !lastDigestId) return;
      const now = Date.now();
      if (!force && now - lastSavedPosAt < 2000) return;
      lastSavedPosAt = now;
      Store.saveResumePosition(lastDigestId, audioEl.currentTime || 0, audioEl.duration || 0);
    };
    audioEl.addEventListener('timeupdate', () => savePos(false));
    audioEl.addEventListener('pause', () => savePos(true));
    audioEl.addEventListener('seeked', () => savePos(true));
    audioEl.addEventListener('ended', () => {
      if (Store && lastDigestId) Store.saveResumePosition(lastDigestId, 0, audioEl.duration || 0);
    });
    window.addEventListener('pagehide', () => savePos(true));
  }
  document.querySelectorAll('.speed-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const r = parseFloat(btn.getAttribute('data-rate'));
      if (r > 0) applyPlaybackRate(r, true);
    });
  });
  if ($('skipBack')) {
    $('skipBack').addEventListener('click', () => {
      if (audioEl) audioEl.currentTime = Math.max(0, (audioEl.currentTime || 0) - 15);
    });
  }
  if ($('skipFwd')) {
    $('skipFwd').addEventListener('click', () => {
      if (audioEl) audioEl.currentTime = Math.min(audioEl.duration || Infinity, (audioEl.currentTime || 0) + 15);
    });
  }

  /* ---------- Build ---------- */
  async function build() {
    if (building) return;
    const articles = selectedArticles();
    if (!articles.length) {
      $('countHint').textContent = 'Select at least one article, or choose Latest 3, 5, or 10 in Settings.';
      $('countHint').classList.remove('warn');
      return;
    }
    if (learnerMode) {
      await buildLearner(articles);
      return;
    }
    cancelRequested = false;
    setBuilding(true);
    $('feedAlert').hidden = true;
    $('progressBox').hidden = false;
    $('log').innerHTML = '';
    $('firstNote').hidden = true;
    setStatus('Starting...');
    setProgress(0, '');
    await lockScreen();
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) { /* optional */ }

    const requestedVoice = currentVoice();
    const tBuildStart = performance.now();
    let usedFallback = false;
    let fallbackReason = '';
    let instantCount = 0;
    let generatedCount = 0;
    try {
      logItems(articles);
      const today = new Date();
      let result = null;

      // Check for prebuilt instant MP3s when a Kokoro voice is selected and online
      const prebuiltBytes = new Array(articles.length).fill(null);
      const prebuiltEntries = new Array(articles.length).fill(null);
      if (requestedVoice.startsWith('kokoro-') && navigator.onLine !== false) {
        const candidates = [];
        articles.forEach((a, i) => {
          if (a.isStudy) return;
          const entry = prebuiltEntry(a.id, requestedVoice);
          if (entry) { candidates.push({ idx: i, entry }); prebuiltEntries[i] = entry; }
        });
        if (candidates.length > 0) {
          setStatus('Downloading ' + candidates.length + ' instant ' + (candidates.length === 1 ? 'article' : 'articles') + '...');
          const got = candidates.map(() => 0);
          const totals = candidates.map((c) => Number(c.entry.bytes) || 0);
          const reportDownload = () => {
            const received = got.reduce((a, b) => a + b, 0);
            const total = totals.reduce((a, b) => a + b, 0);
            if (total > 0) {
              setProgress(received / total, mbLabel(received) + ' of ' + mbLabel(total));
            }
          };
          await Promise.all(candidates.map(async (c, ci) => {
            if (cancelRequested) return;
            markItem(c.idx, 'on');
            try {
              const bytes = await fetchPrebuiltMp3(c.entry, (received, total) => {
                got[ci] = received;
                if (total && !totals[ci]) totals[ci] = total;
                reportDownload();
              });
              if (cancelRequested) return;
              prebuiltBytes[c.idx] = bytes;
              instantCount++;
              markItem(c.idx, 'ok');
            } catch (e) {
              markItem(c.idx, '');
            }
          }));
          if (cancelRequested) throw new Error('cancelled');
        }
      }

      generatedCount = articles.length - instantCount;
      if (generatedCount > 0 && Store) Store.lsSet(Store.KEYS.IN_PROGRESS, requestedVoice);
      if (requestedVoice.startsWith('kokoro-') && generatedCount > 0) {
        setStatus(generatedCount + (generatedCount === 1 ? ' selected story is' : ' selected stories are') + ' not prebuilt yet, so this phone will generate ' + (generatedCount === 1 ? 'it' : 'them') + '. That can take several minutes.');
      }

      if (instantCount === articles.length) {
        // All-instant assembly: do NOT force 125 MB model download just for transitions.
        // If the matching Kokoro worker is ALREADY warm in memory, synthesize short transitions; otherwise use clean silence.
        const useWarmTransitions = !!(speech && activeWorkerVoice === requestedVoice && articles.length > 1);
        const chunks = [];
        const chapters = [];
        let cursorMs = 0;
        for (let i = 0; i < articles.length; i++) {
          const startMs = cursorMs;
          if (useWarmTransitions) {
            try {
              const tr = await synthShortTransition('Article ' + (i + 1) + ': ' + speakable(articles[i].title || 'Untitled'), articleLang(articles[i]));
              for (const b of tr) { chunks.push(b); cursorMs += bytesToMs(b.length); }
            } catch (e) { /* skip transition */ }
          }
          chunks.push(prebuiltBytes[i]);
          const durMs = (prebuiltEntries[i] && prebuiltEntries[i].durationSec)
            ? Math.round(prebuiltEntries[i].durationSec * 1000)
            : bytesToMs(prebuiltBytes[i].length);
          cursorMs += durMs;
          chapters.push({ title: (i + 1) + '. ' + (articles[i].title || 'Untitled'), startMs, endMs: Math.max(startMs + 1000, cursorMs) });
          const pauseSec = i < articles.length - 1 ? 2.0 : 1.0;
          chunks.push(silentMp3(pauseSec));
          cursorMs += Math.round(pauseSec * 1000);
        }
        result = { chunks, chapters, elapsedSec: (performance.now() - tBuildStart) / 1000 };
      } else if (instantCount > 0) {
        try {
          result = await runMixedKokoroBuild(articles, prebuiltBytes, prebuiltEntries, requestedVoice, tBuildStart);
        } catch (err) {
          if (cancelRequested || err.message === 'cancelled') throw err;
          if (Store) {
            const fails = parseInt(Store.lsGet(Store.KEYS.KOKORO_FAILS) || '0', 10) + 1;
            Store.lsSet(Store.KEYS.KOKORO_FAILS, String(fails));
          }
          usedFallback = true;
          fallbackReason = (err && err.message) ? err.message : 'unavailable';
          instantCount = 0;
          generatedCount = articles.length;
          if (speech) { speech.terminate(); speech = null; activeWorkerVoice = null; }
          logItems(articles);
          setProgress(0, '');
          setStatus('Kokoro could not run on this device (' + fallbackReason + '). Switching to Piper (fast / light)...');
          result = await runVoiceBuild(articles, makeScript(articles, today), 'piper-ljspeech');
        }
      } else {
        const script = makeScript(articles, today);
        try {
          result = await runVoiceBuild(articles, script, requestedVoice);
        } catch (err) {
          if (cancelRequested || err.message === 'cancelled' || !requestedVoice.startsWith('kokoro-')) {
            throw err;
          }
          if (Store) {
            const fails = parseInt(Store.lsGet(Store.KEYS.KOKORO_FAILS) || '0', 10) + 1;
            Store.lsSet(Store.KEYS.KOKORO_FAILS, String(fails));
          }
          usedFallback = true;
          fallbackReason = (err && err.message) ? err.message : 'unavailable';
          if (speech) { speech.terminate(); speech = null; activeWorkerVoice = null; }
          logItems(articles);
          setProgress(0, '');
          setStatus('Kokoro could not run on this device (' + fallbackReason + '). Switching to Piper (fast / light)...');
          result = await runVoiceBuild(articles, script, 'piper-ljspeech');
        }
      }

      const chunks = result.chunks;
      const chapters = result.chapters || [];
      const cover = await loadCover();
      const title = tagTitle(articles, today);
      const id3 = self.Id3.tag({
        title,
        artist: 'Fight Back! News',
        albumArtist: 'Fight Back! News',
        album: 'Fight Back! News Digest',
        year: String(today.getFullYear()),
        cover,
        chapters
      });
      const blob = new Blob([id3, ...chunks], { type: 'audio/mpeg' });
      chunks.length = 0;
      const name = fileName(today, articles);
      const allStudy = articles.every((a) => a.isStudy);
      const srcDesc = allStudy ? 'Study Reader (offline)' : ('from ' + (sourceLabel || 'Fight Back! News'));
      const digestId = isoDay(today) + ':' + articles.map((a) => a.id).join(',');
      const showNotes = formatShowNotes(articles, title, today);
      const record = {
        id: digestId,
        blob,
        name,
        title,
        album: 'Fight Back! News Digest',
        size: blob.size,
        sourceLabel: srcDesc,
        createdAt: today.toISOString(),
        showNotes,
        vocabGroups: [],
        chapters
      };
      if (Store) {
        Store.saveResumePosition(digestId, 0, 0);
        await Store.saveLastDigest(record);
      }
      presentDigest(record, false);

      const elapsedLabel = fmtBuildTime(result.elapsedSec);
      setProgress(1, 'ready in ' + elapsedLabel);
      if (instantCount === articles.length) {
        setStatus('Ready in ' + elapsedLabel + ' (' + instantCount + ' instant).');
      } else if (instantCount > 0) {
        setStatus('Ready in ' + elapsedLabel + ' (' + instantCount + ' instant, ' + generatedCount + ' generated on device).');
      } else if (usedFallback) {
        setStatus('Done. ' + articles.length + (articles.length === 1 ? ' article' : ' articles') + ' (built with Piper fallback).');
      } else {
        setStatus('Done. ' + articles.length + (articles.length === 1 ? ' article.' : ' articles.'));
      }
      try { localStorage.setItem('fbdigest-built', '1'); } catch (e) { /* private mode */ }
    } catch (e) {
      if (e.message === 'cancelled' || cancelRequested) {
        setStatus($('outBox').hidden ? 'Cancelled. Nothing was saved.' : 'Cancelled. Your earlier digest is still below.');
        setProgress(0, '');
      } else if (e.feed) {
        setStatus('Feed unavailable.');
        showFeedAlert(e.feed);
      } else if (navigator.onLine === false) {
        setStatus('You are offline and this voice model is not cached on your device yet. Connect to Wi-Fi once to download it, or switch to a cached voice.');
        if (speech) { speech.terminate(); speech = null; activeWorkerVoice = null; }
      } else {
        setStatus('Something went wrong: ' + e.message);
        if (speech) { speech.terminate(); speech = null; activeWorkerVoice = null; }
      }
    } finally {
      if (Store) Store.lsDel(Store.KEYS.IN_PROGRESS);
      try { if ($('outBox').hidden && !localStorage.getItem('fbdigest-built')) $('firstNote').hidden = false; } catch (e) { /* private mode */ }
      document.querySelectorAll('#log li.on').forEach((li) => { li.className = ''; });
      unlockScreen();
      setBuilding(false);
    }
  }

  function showLearnerMessage(text) {
    $('progressBox').hidden = false;
    $('log').innerHTML = '';
    $('cancel').hidden = true;
    setProgress(0, '');
    setStatus(text);
  }

  async function buildLearner(articles) {
    const voiceId = currentVoice();
    if (!voiceId.startsWith('kokoro-')) {
      showLearnerMessage('Spanish Learner Mode uses prebuilt Kokoro lessons. Switch the Voice to Kokoro, then tap Build digest.');
      return;
    }
    if (navigator.onLine === false) {
      showLearnerMessage('You are offline. Prebuilt Spanish lessons need a connection to download — or turn off Spanish Learner Mode to build offline.');
      return;
    }
    const withLesson = articles.filter((a) => !a.isStudy && learnerEntry(a.id, voiceId));
    if (!withLesson.length) {
      showLearnerMessage('None of the selected stories has a Spanish lesson yet. Pick stories marked with the Lesson badge.');
      return;
    }
    cancelRequested = false;
    setBuilding(true);
    $('feedAlert').hidden = true;
    $('progressBox').hidden = false;
    $('log').innerHTML = '';
    $('firstNote').hidden = true;
    setStatus('Fetching Spanish lessons...');
    setProgress(0, '');
    const t0 = performance.now();
    try {
      logItems(articles);
      const today = new Date();
      const fetchedSlots = new Array(articles.length).fill(null);
      let failed = 0;
      const lessonJobs = [];
      for (let i = 0; i < articles.length; i++) {
        if (articles[i].isStudy) continue;
        const entry = learnerEntry(articles[i].id, voiceId);
        if (!entry) continue;
        lessonJobs.push({ idx: i, entry });
      }
      const got = lessonJobs.map(() => 0);
      const totals = lessonJobs.map((j) => Number(j.entry.bytes) || 0);
      const reportDownload = () => {
        const received = got.reduce((a, b) => a + b, 0);
        const total = totals.reduce((a, b) => a + b, 0);
        if (total > 0) setProgress(received / total, mbLabel(received) + ' of ' + mbLabel(total));
      };
      setStatus('Downloading ' + lessonJobs.length + (lessonJobs.length === 1 ? ' Spanish lesson...' : ' Spanish lessons...'));
      await Promise.all(lessonJobs.map(async (job, ji) => {
        if (cancelRequested) return;
        markItem(job.idx, 'on');
        try {
          const bytes = await fetchPrebuiltMp3(job.entry, (received, total) => {
            got[ji] = received;
            if (total && !totals[ji]) totals[ji] = total;
            reportDownload();
          });
          if (cancelRequested) return;
          fetchedSlots[job.idx] = { bytes, entry: job.entry };
          markItem(job.idx, 'ok');
        } catch (e) {
          failed++;
          markItem(job.idx, '');
        }
      }));
      if (cancelRequested) throw new Error('cancelled');
      const fetched = [];
      for (let i = 0; i < fetchedSlots.length; i++) {
        if (fetchedSlots[i]) fetched.push({ idx: i, bytes: fetchedSlots[i].bytes, entry: fetchedSlots[i].entry });
      }
      if (cancelRequested) throw new Error('cancelled');
      if (!fetched.length) {
        showLearnerMessage('The Spanish lessons could not be downloaded. Check your connection and try again.');
        return;
      }
      const chunks = [];
      const chapters = [];
      let cursorMs = 0;
      fetched.forEach((f, j) => {
        const startMs = cursorMs;
        chunks.push(f.bytes);
        const durMs = (f.entry && f.entry.durationSec) ? Math.round(f.entry.durationSec * 1000) : bytesToMs(f.bytes.length);
        cursorMs += durMs;
        chapters.push({ title: (j + 1) + '. ' + (articles[f.idx].title || 'Untitled'), startMs, endMs: Math.max(startMs + 1000, cursorMs) });
        const pauseSec = j < fetched.length - 1 ? 2.0 : 1.0;
        chunks.push(silentMp3(pauseSec));
        cursorMs += Math.round(pauseSec * 1000);
      });
      const used = fetched.map((f) => articles[f.idx]);
      const cover = await loadCover();
      const title = learnerTagTitle(used, today);
      const id3 = self.Id3.tag({
        title,
        artist: 'Fight Back! News',
        albumArtist: 'Fight Back! News',
        album: 'Fight Back! News Spanish Learner',
        year: String(today.getFullYear()),
        cover,
        chapters
      });
      const blob = new Blob([id3, ...chunks], { type: 'audio/mpeg' });
      chunks.length = 0;
      const name = learnerFileName(today, used);
      const digestId = 'learner:' + isoDay(today) + ':' + used.map((a) => a.id).join(',');
      const showNotes = formatShowNotes(used, title, today);
      const vocabGroups = collectVocab(used, voiceId);
      const record = {
        id: digestId,
        blob,
        name,
        title,
        album: 'Fight Back! News Spanish Learner',
        size: blob.size,
        sourceLabel: 'from ' + (sourceLabel || 'Fight Back! News'),
        createdAt: today.toISOString(),
        showNotes,
        vocabGroups,
        chapters
      };
      if (Store) {
        Store.saveResumePosition(digestId, 0, 0);
        await Store.saveLastDigest(record);
      }
      presentDigest(record, false);

      const elapsedSec = (performance.now() - t0) / 1000;
      const elapsedLabel = fmtBuildTime(elapsedSec);
      setProgress(1, 'ready in ' + elapsedLabel);
      const skipped = articles.length - fetched.length;
      let msg = 'Ready in ' + elapsedLabel + ' (' + fetched.length + (fetched.length === 1 ? ' lesson' : ' lessons');
      if (skipped > 0) msg += '; ' + skipped + ' skipped without prebuilt lesson';
      msg += ').';
      if (failed > 0) msg += ' ' + failed + ' lesson' + (failed === 1 ? '' : 's') + ' could not be downloaded.';
      setStatus(msg);
      try { localStorage.setItem('fbdigest-built', '1'); } catch (e) { /* private mode */ }
    } catch (e) {
      if (e.message === 'cancelled' || cancelRequested) {
        setStatus($('outBox').hidden ? 'Cancelled. Nothing was saved.' : 'Cancelled. Your earlier digest is still below.');
        setProgress(0, '');
      } else {
        setStatus('Something went wrong: ' + e.message);
      }
    } finally {
      try { if ($('outBox').hidden && !localStorage.getItem('fbdigest-built')) $('firstNote').hidden = false; } catch (e) { /* private mode */ }
      document.querySelectorAll('#log li.on').forEach((li) => { li.className = ''; });
      setBuilding(false);
    }
  }

  /* ---------- Sharing, Show Notes & Vocab buttons ---------- */
  if ($('shareMp3')) {
    $('shareMp3').addEventListener('click', async () => {
      if (!lastBlob) return;
      const hint = $('outActionHint');
      try {
        const file = new File([lastBlob], lastFileName || 'digest.mp3', { type: 'audio/mpeg' });
        if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: lastDigestTitle, text: 'Fight Back! News Audio Digest' });
          if (hint) hint.textContent = 'Shared MP3.';
          return;
        }
      } catch (e) {
        if (e && e.name === 'AbortError') return;
      }
      triggerBlobDownload(lastBlob, lastFileName || 'digest.mp3');
      if (hint) hint.textContent = 'Share sheet unavailable in this browser — downloaded the MP3 instead.';
    });
  }

  if ($('copyShowNotes')) {
    $('copyShowNotes').addEventListener('click', async () => {
      if (!lastShowNotes) return;
      const ok = await copyText(lastShowNotes);
      if ($('showNotesStatus')) $('showNotesStatus').textContent = ok ? 'Show notes copied — ready to paste into Signal.' : 'Could not copy show notes.';
    });
  }

  if ($('shareFeed')) {
    $('shareFeed').addEventListener('click', async () => {
      const hint = $('shareFeedHint');
      if (!catalog.length) {
        if (hint) hint.textContent = 'No stories loaded yet to export.';
        return;
      }
      const xml = exportFeedXml(catalog);
      const fname = 'fight-back-feed-' + isoDay(new Date()) + '.xml';
      const blob = new Blob([xml], { type: 'application/rss+xml;charset=utf-8' });
      try {
        const file = new File([blob], fname, { type: 'application/rss+xml' });
        if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: 'Fight Back! News Feed', text: 'Saved feed file for Fight Back! Digest' });
          if (hint) hint.textContent = 'Shared ' + fname + ' (' + catalog.length + ' stories).';
          return;
        }
      } catch (e) {
        if (e && e.name === 'AbortError') return;
      }
      triggerBlobDownload(blob, fname);
      if (hint) hint.textContent = 'Downloaded ' + fname + ' (' + catalog.length + ' stories) — share it via AirDrop, Signal, or Bluetooth.';
    });
  }

  function wireVocabAction(copyId, dlId, getGroups, statusEl) {
    if ($(copyId)) {
      $(copyId).addEventListener('click', async () => {
        const g = getGroups();
        if (!g.length) return;
        const ok = await copyText(formatVocabText(g, new Date()));
        if (statusEl) statusEl.textContent = ok ? 'Vocabulary list copied.' : 'Could not copy vocabulary list.';
      });
    }
    if ($(dlId)) {
      $(dlId).addEventListener('click', () => {
        const g = getGroups();
        if (!g.length) return;
        const txt = formatVocabText(g, new Date());
        const fname = 'fight-back-vocab-' + isoDay(new Date()) + '.txt';
        triggerBlobDownload(new Blob([txt], { type: 'text/plain;charset=utf-8' }), fname);
        if (statusEl) statusEl.textContent = 'Downloaded ' + fname + '.';
      });
    }
  }
  wireVocabAction('copyVocabTop', 'downloadVocabTop', () => collectVocab(selectedArticles(), currentVoice()), $('learnerVocabStatus'));
  wireVocabAction('copyVocabOut', 'downloadVocabOut', () => lastVocabGroups, $('outVocabStatus'));

  /* ---------- Study Reader queue (paste raw text / upload .txt, .md) ---------- */
  function renderStudyQueue() {
    const root = $('studyQueueList');
    const badge = $('studyBadge');
    if (badge) {
      badge.textContent = String(studyQueue.length);
      badge.hidden = studyQueue.length === 0;
    }
    if (!root) return;
    root.innerHTML = '';
    studyQueue.forEach((item) => {
      const row = document.createElement('div');
      row.className = 'study-item';
      const titleInput = document.createElement('input');
      titleInput.type = 'text';
      titleInput.className = 'study-title-input';
      titleInput.value = item.title || 'Untitled';
      titleInput.setAttribute('aria-label', 'Edit title for ' + (item.title || 'Study item'));
      titleInput.addEventListener('input', () => {
        item.title = titleInput.value.trim() || 'Untitled';
        if (Store) Store.saveStudyQueue(studyQueue);
        renderList();
        updateCommuteEstimates();
      });
      const meta = document.createElement('span');
      meta.className = 'study-meta small';
      meta.textContent = fmtEstMin(estimateArticleSec(item, currentVoice())).replace(/[()]/g, '');
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'study-remove';
      rm.textContent = 'Remove';
      rm.addEventListener('click', () => {
        studyQueue = studyQueue.filter((x) => x.id !== item.id);
        selected.delete(item.id);
        if (Store) Store.saveStudyQueue(studyQueue);
        renderStudyQueue();
        rebuildCatalog();
      });
      row.appendChild(titleInput);
      row.appendChild(meta);
      row.appendChild(rm);
      root.appendChild(row);
    });
  }

  function addStudyItem(titleRaw, bodyRaw) {
    const text = String(bodyRaw || '').trim();
    if (!text) return null;
    let title = String(titleRaw || '').trim();
    if (!title) {
      const firstLine = text.split(/\r?\n/).find((l) => l.trim().length > 0) || '';
      title = plain(firstLine.replace(/^#{1,6}\s+/, '')).slice(0, 70) || ('Study item ' + (studyQueue.length + 1));
    }
    const item = {
      id: 'study-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      title,
      date: new Date(),
      author: '',
      url: '',
      html: mdToHtml(text),
      spanish: isSpanish('', title),
      isStudy: true
    };
    studyQueue.unshift(item);
    if (Store) Store.saveStudyQueue(studyQueue);
    userTouched = true;
    if (selected.size < MAX_SELECT) selected.add(item.id);
    renderStudyQueue();
    rebuildCatalog();
    return item;
  }

  if ($('studyAdd')) {
    $('studyAdd').addEventListener('click', () => {
      const raw = ($('studyText').value || '').trim();
      if (!raw) {
        $('studyHint').textContent = 'Paste some text first.';
        return;
      }
      const item = addStudyItem($('studyTitle').value, raw);
      if (item) {
        $('studyTitle').value = '';
        $('studyText').value = '';
        $('studyHint').textContent = 'Added "' + item.title + '" to the article list (offline).';
        $('feedAlert').hidden = true;
      }
    });
  }

  if ($('studyFiles')) {
    $('studyFiles').addEventListener('change', async (e) => {
      const files = Array.from((e.target && e.target.files) || []);
      if (!files.length) return;
      let added = 0;
      for (const f of files) {
        try {
          const text = await f.text();
          const title = f.name.replace(/\.(txt|md|markdown)$/i, '').replace(/[_-]+/g, ' ').trim();
          if (addStudyItem(title, text)) added++;
        } catch (err) { /* skip unreadable file */ }
      }
      e.target.value = '';
      if (added) {
        $('studyHint').textContent = 'Added ' + added + ' file' + (added === 1 ? '' : 's') + ' to Study Reader (offline).';
        $('feedAlert').hidden = true;
      }
    });
  }

  /* ---------- Zero-trace clear ---------- */
  if ($('clearAllBtn')) {
    $('clearAllBtn').addEventListener('click', async () => {
      const includeVoice = !!($('clearVoiceModel') && $('clearVoiceModel').checked);
      const msg = includeVoice
        ? 'Clear all cached stories, built digests, resume positions, Study Reader items, AND delete the downloaded voice models (~125 MB)? (Your theme stays saved.)'
        : 'Clear all cached stories, built digests, resume positions, and Study Reader items? (Your theme and downloaded voice models stay saved.)';
      if (!window.confirm(msg)) return;

      if (building) cancel();
      if (includeVoice && speech) { speech.terminate(); speech = null; activeWorkerVoice = null; }
      if (Store) await Store.clearAllLocalData(includeVoice);

      if (lastUrl) { URL.revokeObjectURL(lastUrl); lastUrl = null; }
      lastBlob = null; lastFileName = ''; lastDigestTitle = ''; lastDigestId = '';
      lastShowNotes = ''; lastVocabGroups = []; lastChapters = [];
      if ($('preview')) { $('preview').pause(); $('preview').removeAttribute('src'); $('preview').load(); }
      if ($('outBox')) $('outBox').hidden = true;
      if ($('progressBox')) $('progressBox').hidden = true;

      studyQueue = [];
      manualXml = null;
      usingCachedFeed = false;
      cachedFeedSavedAt = null;
      selected = new Set();
      userTouched = false;
      learnerMode = false;
      lightMode = false;
      if ($('lightModeToggle')) $('lightModeToggle').checked = false;
      if ($('voiceSelect')) $('voiceSelect').value = DEFAULT_VOICE;
      if ($('clearVoiceModel')) $('clearVoiceModel').checked = false;
      applyPlaybackRate(1, false);
      renderStudyQueue();
      updateFirstNote();
      updateLearnerUi();
      rebuildCatalog('Local cache cleared.');
      if ($('clearStatus')) {
        $('clearStatus').textContent = includeVoice
          ? 'Local cache, history, and voice models cleared.'
          : 'Local cache and history cleared.';
      }
    });
  }

  /* ---------- Spanish Learner Mode toggle ---------- */
  function readLearnerMode() {
    try { return localStorage.getItem(LEARNER_KEY) === '1'; } catch (e) { return false; }
  }
  function saveLearnerMode(on) {
    try { localStorage.setItem(LEARNER_KEY, on ? '1' : '0'); } catch (e) { /* private mode */ }
  }
  function updateLearnerUi() {
    const box = $('learnerMode');
    if (box) box.checked = learnerMode;
    const hint = $('learnerPiperHint');
    if (hint) hint.hidden = !learnerBlocksBuild();
    if ($('build') && !building) $('build').disabled = learnerBlocksBuild();
    const note = $('firstNote');
    if (note && learnerMode) note.hidden = true;
    updateLearnerVocabButtons();
  }
  function setLearnerMode(on, fromUser) {
    learnerMode = !!on;
    if (fromUser) saveLearnerMode(learnerMode);
    if (learnerMode && !userTouched && catalog.length) selectLessonStories();
    if (!learnerMode && fromUser) {
      try { if ($('outBox').hidden && !localStorage.getItem('fbdigest-built')) $('firstNote').hidden = false; } catch (e) { /* private mode */ }
    }
    updateCommuteEstimates();
    if (catalog.length) renderList();
    updateLearnerUi();
  }
  if ($('learnerMode')) {
    $('learnerMode').addEventListener('change', () => setLearnerMode($('learnerMode').checked, true));
  }
  if ($('learnerUseKokoro')) {
    $('learnerUseKokoro').addEventListener('click', () => {
      const sel = $('voiceSelect');
      if (!sel) return;
      sel.value = DEFAULT_VOICE;
      saveVoice(DEFAULT_VOICE);
      lightMode = false;
      if ($('lightModeToggle')) $('lightModeToggle').checked = false;
      if (Store) Store.lsSet(LIGHT_KEY, '0');
      updateFirstNote();
      updateCommuteEstimates();
      if (learnerMode && !userTouched && catalog.length) selectLessonStories();
      if (catalog.length) renderList();
      updateLearnerUi();
    });
  }

  function cancel() {
    if (!building) return;
    cancelRequested = true;
    if (Store) Store.lsDel(Store.KEYS.IN_PROGRESS);
    setStatus('Cancelling...');
    if (speech) { speech.terminate(); speech = null; activeWorkerVoice = null; }
  }

  $('build').addEventListener('click', build);
  $('cancel').addEventListener('click', cancel);

  /* ---------- saved feed fallback ---------- */
  function useManual(xml, label) {
    try {
      const items = parseFeed(xml);
      manualXml = xml;
      userTouched = false;
      selected = new Set();
      hideOfflineNote();
      setCatalog(items, 'saved feed', 'Using ' + label + ': ' + items.length + ' articles found. Tap Build.', false);
      $('manualHint').textContent = 'Using ' + label + ': ' + items.length + ' articles found. Tap Build.';
      $('clearManual').hidden = false;
      $('feedAlert').hidden = true;
    } catch (e) {
      manualXml = null;
      $('manualHint').textContent = 'That does not look like a news feed. ' + (e.feed || '');
    }
  }
  $('feedFile').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) useManual(await f.text(), 'the uploaded file');
  });
  $('feedPaste').addEventListener('input', (e) => {
    const v = e.target.value.trim();
    if (v.length > 50) useManual(v, 'the pasted feed');
  });
  $('clearManual').addEventListener('click', () => {
    manualXml = null; $('feedFile').value = ''; $('feedPaste').value = '';
    $('manualHint').textContent = 'Back to the live list.'; $('clearManual').hidden = true;
    userTouched = false; selected = new Set();
    loadArticles();
  });

  /* ---------- offline shell + updates ---------- */
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').then((reg) => {
      const offer = (w) => {
        if (!w || !navigator.serviceWorker.controller) return;
        $('update').hidden = false;
        $('updateBtn').onclick = () => { if (!building) w.postMessage('activate-now'); };
      };
      if (reg.waiting) offer(reg.waiting);
      reg.addEventListener('updatefound', () => {
        const w = reg.installing;
        if (w) w.addEventListener('statechange', () => { if (w.state === 'installed') offer(w); });
      });
    }).catch(() => {});
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (!reloaded && !building) { reloaded = true; location.reload(); } });
  }

  /* ---------- startup ---------- */
  async function restoreLastDigest() {
    if (!Store) return;
    const rec = await Store.loadLastDigest();
    if (rec && rec.blob) presentDigest(rec, true);
  }

  try { if (localStorage.getItem('fbdigest-built')) $('firstNote').hidden = true; } catch (e) { /* private mode */ }
  studyQueue = Store ? Store.loadStudyQueue() : [];
  renderStudyQueue();
  initVoiceAndLightMode();
  learnerMode = readLearnerMode();
  applyPlaybackRate(playbackRate, false);
  updateLearnerUi();
  loadCover();
  restoreLastDigest();
  loadManifest();
  loadArticles();

  // Exposed for automated checks only; no effect on normal use.
  self.__digestTest = {
    articleText, makeScript, parseFeed, parseWriteAs, mdToHtml, fileName, tagTitle, safeName, isSpanish,
    currentVoice, loadManifest, prebuiltEntry, learnerEntry, detectLowResource, exportFeedXml, formatShowNotes, formatVocabText, collectVocab
  };
  Object.defineProperty(self.__digestTest, 'manifest', { get: () => manifest });
  Object.defineProperty(self.__digestTest, 'catalog', { get: () => catalog });
  Object.defineProperty(self.__digestTest, 'selected', { get: () => selectedArticles() });
  Object.defineProperty(self.__digestTest, 'studyQueue', { get: () => studyQueue });
})();

/* ---------- Settings panel: only remembered for this browser session ---------- */
(function () {
  'use strict';
  const dialog = document.getElementById('settingsDialog');
  const openBtn = document.getElementById('settingsOpen');
  const closeBtn = document.getElementById('settingsClose');
  if (!dialog || !openBtn || !closeBtn) return;
  const KEY = 'digest_settings_panel_open';
  let returnFocus = openBtn;
  let pressedBackdrop = false;

  function remember(open) {
    try { sessionStorage.setItem(KEY, open ? '1' : '0'); } catch (e) { /* session storage unavailable */ }
  }
  function syncTheme() {
    if (!document.documentElement.hasAttribute('data-theme')) {
      dialog.style.removeProperty('background-color');
      dialog.style.removeProperty('color');
      return;
    }
    const cs = getComputedStyle(document.body); // CSS object model is allowed by the CSP.
    dialog.style.backgroundColor = cs.backgroundColor;
    dialog.style.color = cs.color;
  }
  function open(trigger) {
    if (dialog.open) return;
    returnFocus = trigger || openBtn;
    syncTheme();
    dialog.showModal();
    openBtn.setAttribute('aria-expanded', 'true');
    document.documentElement.classList.add('settings-open');
    remember(true);
    closeBtn.focus({ preventScroll: true });
  }
  function close() {
    if (dialog.open) dialog.close();
  }
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    openBtn.setAttribute('aria-expanded', 'false');
    document.documentElement.classList.remove('settings-open');
    remember(false);
    const target = returnFocus && returnFocus.isConnected && returnFocus.getClientRects().length ? returnFocus : openBtn;
    target.focus({ preventScroll: true });
  });
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    close();
  });
  openBtn.addEventListener('click', () => open(openBtn));
  closeBtn.addEventListener('click', close);

  function outside(e) {
    if (e.target !== dialog) return false;
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  }
  dialog.addEventListener('pointerdown', (e) => { pressedBackdrop = outside(e); });
  dialog.addEventListener('click', (e) => {
    if (pressedBackdrop && outside(e)) close();
    pressedBackdrop = false;
  });
  dialog.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
      return;
    }
    if (e.key !== 'Tab') return;
    const items = Array.from(dialog.querySelectorAll('button, a[href], input, select, textarea, summary, [tabindex]'))
      .filter((el) => !el.disabled && el.tabIndex >= 0 && el.getClientRects().length && !el.closest('[hidden]'));
    const visible = items.filter((el) => {
      const details = el.closest('details:not([open])');
      return !details || (el.tagName === 'SUMMARY' && el.parentElement === details);
    });
    if (!visible.length) { e.preventDefault(); return; }
    const first = visible[0], last = visible[visible.length - 1];
    if (e.shiftKey && (document.activeElement === first || !visible.includes(document.activeElement))) {
      e.preventDefault(); last.focus();
    } else if (!e.shiftKey && (document.activeElement === last || !visible.includes(document.activeElement))) {
      e.preventDefault(); first.focus();
    }
  });

  const feedBtn = document.getElementById('feedSettingsBtn');
  if (feedBtn) feedBtn.addEventListener('click', () => {
    open(feedBtn);
    const fallback = document.getElementById('fallback');
    fallback.open = true;
    fallback.scrollIntoView({ block: 'start' });
  });
  const learningBtn = document.getElementById('learningSettingsBtn');
  if (learningBtn) learningBtn.addEventListener('click', () => {
    open(learningBtn);
    document.getElementById('settingsLearning').scrollIntoView({ block: 'start' });
  });

  function mirrorHidden(sourceId, targetId, invert) {
    const source = document.getElementById(sourceId);
    const target = document.getElementById(targetId);
    if (!source || !target) return;
    const sync = () => { target.hidden = source.hidden; };
    sync();
    new MutationObserver(sync).observe(source, { attributes: true, attributeFilter: ['hidden'] });
  }
  mirrorHidden('learnerPiperHint', 'learnerMainWarning');
  mirrorHidden('outBox', 'showNotesRow');
  new MutationObserver(syncTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  try {
    if (sessionStorage.getItem(KEY) === '1') open(openBtn);
  } catch (e) { /* start closed */ }
})();

/* ---------- Compact main-screen quick controls ---------- */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const wrap = $('quickControls');
  if (!wrap) return;
  const speed = $('quickSpeed'), mix = $('quickMix'), learner = $('quickLearner');
  const pops = [
    { button: speed, panel: $('quickSpeedPop') },
    { button: mix, panel: $('quickMixPop') }
  ];

  function sync() {
    const active = document.querySelector('#settingsDialog .speed-btn[aria-pressed="true"]');
    const rate = active ? parseFloat(active.getAttribute('data-rate')) : 1;
    const text = rate + '×';
    $('quickSpeedValue').textContent = text;
    speed.setAttribute('aria-label', 'Playback speed: ' + text);
    speed.title = 'Playback speed: ' + text;
    wrap.querySelectorAll('[data-quick-rate]').forEach((btn) => {
      btn.setAttribute('aria-pressed', parseFloat(btn.dataset.quickRate) === rate ? 'true' : 'false');
    });
    [3, 5, 10].forEach((n) => {
      const src = $('latest' + n);
      const dst = wrap.querySelector('[data-quick-mix="' + n + '"]');
      const est = $('est' + n).textContent.replace(/[()]/g, '');
      $('quickEst' + n).textContent = est;
      dst.disabled = src.disabled || !est;
    });
    mix.disabled = $('latest3').disabled;
    learner.disabled = $('learnerMode').disabled;
    const on = $('learnerMode').checked;
    learner.setAttribute('aria-pressed', on ? 'true' : 'false');
    $('quickLearnerLabel').textContent = on ? 'Spanish: On' : 'Spanish: Off';
    learner.title = on ? 'Spanish Learner Mode: on' : 'Spanish Learner Mode: off';
    pops.forEach((p) => { if (p.button.disabled) closePop(false); });
  }

  function markMix() {
    const cat = window.__digestTest ? window.__digestTest.catalog : [];
    const sel = window.__digestTest ? window.__digestTest.selected : [];
    [3, 5, 10].forEach((n) => {
      const expected = cat.slice(0, n);
      const same = expected.length > 0 && sel.length === expected.length &&
        expected.every((a, i) => sel[i] && a.id === sel[i].id);
      wrap.querySelector('[data-quick-mix="' + n + '"]').setAttribute('aria-pressed', same ? 'true' : 'false');
    });
  }

  function closePop(restore) {
    let closed = null;
    pops.forEach((p) => {
      if (!p.panel.hidden) closed = p.button;
      p.panel.hidden = true;
      p.button.setAttribute('aria-expanded', 'false');
    });
    if (restore && closed) closed.focus({ preventScroll: true });
  }

  function openPop(p) {
    const wasOpen = !p.panel.hidden;
    closePop(false);
    if (wasOpen) return;
    sync(); markMix();
    p.panel.hidden = false;
    p.button.setAttribute('aria-expanded', 'true');
    if (document.documentElement.hasAttribute('data-theme')) {
      const cs = getComputedStyle(document.body);
      p.panel.style.backgroundColor = cs.backgroundColor;
      p.panel.style.color = cs.color;
    } else {
      p.panel.style.removeProperty('background-color');
      p.panel.style.removeProperty('color');
    }
    const rect = wrap.getBoundingClientRect();
    const height = p.panel.getBoundingClientRect().height;
    const above = window.innerHeight - rect.bottom < height + 12 && rect.top > window.innerHeight - rect.bottom;
    p.panel.classList.toggle('above', above);
    if ((above && rect.top < height + 8) || (!above && window.innerHeight - rect.bottom < height + 8)) {
      p.panel.scrollIntoView({ block: 'nearest' });
    }
    const first = p.panel.querySelector('button[aria-pressed="true"]:not(:disabled)') ||
                  p.panel.querySelector('button:not(:disabled)');
    if (first) first.focus({ preventScroll: true });
  }

  pops.forEach((p) => {
    p.button.addEventListener('click', () => openPop(p));
    p.panel.addEventListener('keydown', (e) => {
      if (!['ArrowDown','ArrowUp','ArrowLeft','ArrowRight','Home','End'].includes(e.key)) return;
      const items = Array.from(p.panel.querySelectorAll('button:not(:disabled)'));
      if (!items.length) return;
      e.preventDefault();
      let i = items.indexOf(document.activeElement);
      if (e.key === 'Home') i = 0;
      else if (e.key === 'End') i = items.length - 1;
      else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') i = (i + 1) % items.length;
      else i = (i - 1 + items.length) % items.length;
      items[i].focus();
    });
  });
  wrap.querySelectorAll('[data-quick-rate]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const src = document.querySelector('#settingsDialog .speed-btn[data-rate="' + btn.dataset.quickRate + '"]');
      if (src) src.click();
      sync(); closePop(true);
    });
  });
  wrap.querySelectorAll('[data-quick-mix]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const src = $('latest' + btn.dataset.quickMix);
      if (src && !src.disabled) src.click();
      sync(); markMix(); closePop(true);
    });
  });
  learner.addEventListener('click', () => {
    closePop(false);
    if (!$('learnerMode').disabled) $('learnerMode').click();
    sync();
  });
  document.addEventListener('click', (e) => {
    if (!wrap.contains(e.target)) closePop(false);
    sync();
  });
  document.addEventListener('change', sync);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && pops.some((p) => !p.panel.hidden)) {
      e.preventDefault();
      closePop(true);
    }
  });
  wrap.addEventListener('focusout', (e) => {
    if (e.relatedTarget && !wrap.contains(e.relatedTarget)) closePop(false);
  });
  $('settingsOpen').addEventListener('click', () => closePop(false));

  const observer = new MutationObserver(sync);
  observer.observe(document.getElementById('settingsPlayback'), {
    subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ['aria-pressed','disabled','class']
  });
  observer.observe($('learnerPiperHint'), { attributes: true, attributeFilter: ['hidden'] });
  observer.observe($('learnerMode'), { attributes: true, attributeFilter: ['disabled','checked'] });
  observer.observe($('build'), { attributes: true, attributeFilter: ['disabled'] });
  observer.observe($('learnerMainWarning'), { attributes: true, attributeFilter: ['hidden'] });
  observer.observe($('selectedCount'), { childList: true, characterData: true, subtree: true });
  // updateLearnerUi also changes the learner tools; observe those for programmatic resets.
  observer.observe($('learnerTools'), { attributes: true, attributeFilter: ['hidden'] });
  observer.observe($('firstNote'), { attributes: true, childList: true, characterData: true, subtree: true });
  window.addEventListener('pageshow', sync);

  let tipTimer = null;
  document.querySelectorAll('main [data-tip], #settingsOpen').forEach((el) => {
    el.addEventListener('click', () => {
      document.querySelectorAll('.show-tip').forEach((item) => item.classList.remove('show-tip'));
      el.classList.add('show-tip');
      clearTimeout(tipTimer);
      tipTimer = setTimeout(() => el.classList.remove('show-tip'), 1200);
    });
  });
  $('settingsOpen').setAttribute('data-tip', 'Settings');
  sync();
})();
