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
  let catalog = [];           // loaded articles, newest first
  let sourceLabel = '';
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
  let learnerMode = false;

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
    return catalog.filter((a) => !a.spanish && learnerEntry(a.id, v)).slice(0, max || 5);
  }

  function selectLessonStories() {
    const picks = lessonStories(currentVoice(), 5);
    if (!picks.length) return false;
    selected = new Set(picks.map((a) => a.id));
    return true;
  }

  async function loadManifest() {
    try {
      const res = await fetch(MANIFEST_URL, { cache: 'no-store' });
      if (!res.ok) { manifest = { voices: {}, learner: {} }; return; }
      const data = await res.json();
      manifest = (data && typeof data === 'object' && data.voices && typeof data.voices === 'object')
        ? data : { voices: {}, learner: {} };
      if (!manifest.learner || typeof manifest.learner !== 'object') manifest.learner = {};
    } catch (e) {
      manifest = { voices: {}, learner: {} };
    }
    if (learnerMode && !userTouched && catalog.length) selectLessonStories();
    if (catalog.length) renderList();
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
    let t = s.replace(/https?:\/\/\S+|www\.\S+/gi, '').replace(/\S+@\S+\.\S+/g, '');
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
    return blocks.filter((b) => b && !BOILER.test(b) && /[a-z]/i.test(b)).map(speakable).filter(Boolean).join(' ');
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
      return {
        id: String(p.id || p.slug || title),
        title,
        date: date && !isNaN(date) ? date : null,
        author: taken.author,
        html: mdToHtml(taken.html),
        spanish: isSpanish(p.language, title)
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
      const guid = pick('guid') || pick('link') || ('rss-' + i);
      const taken = takeByline(ns(NS_CONTENT, 'encoded') || pick('description'), ns(NS_DC, 'creator'));
      return {
        id: guid,
        title,
        date: isNaN(date) ? null : date,
        author: taken.author,
        html: taken.html,
        spanish: isSpanish('', title)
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
  function setCatalog(list, label, status) {
    const seen = new Set();
    catalog = [];
    for (const a of list) {
      const id = a.id || a.title;
      if (seen.has(id)) continue;
      seen.add(id);
      catalog.push(a);
      if (catalog.length >= MAX_LIST) break;
    }
    catalog.sort((a, b) => (b.date ? b.date.getTime() : 0) - (a.date ? a.date.getTime() : 0));
    sourceLabel = label;
    const keep = new Set(catalog.map((a) => a.id));
    selected = new Set([...selected].filter((id) => keep.has(id)));
    if (!userTouched && catalog.length && selected.size === 0) {
      if (!(learnerMode && selectLessonStories())) selectLatest(Math.min(5, catalog.length), false);
    }
    renderList();
    if (status) $('listStatus').textContent = status;
  }
  async function loadFromWriteAs() {
    const page1 = await corsFetch(WRITEAS_URL + '1');
    if (!page1.ok) throw new Error('Write.as answered with error ' + page1.status + '.');
    const first = parseWriteAs(await page1.json());
    if (!first.length) throw new Error('Write.as returned no articles.');
    setCatalog(first, 'Fight Back! News (Write.as)', first.length + ' articles loaded. Getting more…');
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
    setCatalog(first.concat(extra), 'Fight Back! News (Write.as)', '');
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
    setCatalog(items, source, note);
  }
  async function loadArticles() {
    $('listStatus').textContent = 'Loading articles…';
    $('feedAlert').hidden = true;
    if (manualXml) {
      try { await loadFromRss(); }
      catch (e) { showFeedAlert(e.feed || e.message); $('listStatus').textContent = 'Could not read the saved feed.'; }
      return;
    }
    try {
      await loadFromWriteAs();
    } catch (e) {
      try {
        await loadFromRss(true);
      } catch (e2) {
        showFeedAlert(e2.feed || (navigator.onLine === false ? 'You appear to be offline.' : 'The request was blocked or the site is down.'));
        $('listStatus').textContent = 'Could not load articles.';
      }
    }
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
    const n = selected.size;
    $('selectedCount').textContent = n + ' / ' + MAX_SELECT + ' selected';
    $('clearSel').disabled = building || n === 0;
    const hint = $('countHint');
    if (n === MAX_SELECT) { hint.textContent = 'Long build: keep the screen on and this page in front.'; hint.classList.add('warn'); }
    else { hint.textContent = ''; hint.classList.remove('warn'); }
    const atCap = n >= MAX_SELECT;
    document.querySelectorAll('#articleList input[type=checkbox]').forEach((box) => {
      box.disabled = building || (atCap && !box.checked);
    });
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
      date.textContent = shortDate(a.date) || 'No date';
      body.appendChild(date);
      if (a.spanish) {
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = 'Spanish';
        body.appendChild(badge);
      }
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
      const title = document.createElement('span');
      title.className = 'article-title';
      title.textContent = a.title || 'Untitled';
      body.appendChild(title);
      label.appendChild(box);
      label.appendChild(body);
      root.appendChild(label);
    });
    if (!catalog.length) {
      // keep status on the listStatus line
    } else if (q && shown === 0) {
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

  /* ---------- script / filenames / tags ---------- */
  function longDate(d, withYear) {
    const o = { weekday: 'long', month: 'long', day: 'numeric' };
    if (withYear) o.year = 'numeric';
    return d.toLocaleDateString('en-US', o);
  }
  function makeScript(articles, today) {
    const n = articles.length;
    const parts = [{ kind: 'speak', text: 'Fight Back! News digest. ' + n + (n === 1 ? ' article, ' : ' articles, ') + longDate(today, true) + '.', label: 'Intro' },
      { kind: 'silence', seconds: 1.2 }];
    articles.forEach((a, i) => {
      let head = 'Article ' + (i + 1) + ' of ' + n + '. ' + speakable(a.title);
      if (a.spanish) {
        if (a.date) head += ' Publicado ' + spanishLongDate(a.date) + '.';
        if (a.author) head += ' Por ' + speakable(a.author);
      } else {
        if (a.date) head += ' Published ' + longDate(a.date, false) + '.';
        if (a.author) head += ' By ' + speakable(a.author);
      }
      parts.push({ kind: 'speak', text: head, article: i, lang: articleLang(a) });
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
  function loadCover() {
    if (coverBytes) return Promise.resolve(coverBytes);
    if (coverPromise) return coverPromise;
    coverPromise = fetch('cover.jpg').then((res) => {
      if (!res.ok) return null;
      return res.arrayBuffer();
    }).then((buf) => {
      coverBytes = buf ? new Uint8Array(buf) : null;
      return coverBytes;
    }).catch(() => { coverBytes = null; return null; });
    return coverPromise;
  }

  /* ---------- wake lock ---------- */
  async function lockScreen() {
    if (!('wakeLock' in navigator)) { $('wakeNote').textContent = 'This browser cannot keep the screen on by itself. Keep it awake and this page in front.'; return; }
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      $('wakeNote').textContent = 'Screen will stay on while building. Keep this page in front.';
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch (e) {
      $('wakeNote').textContent = 'Could not keep the screen on. Keep it awake and this page in front.';
    }
  }
  function unlockScreen() { if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; } $('wakeNote').textContent = ''; }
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
  const PICKER_CONTROLS = ['latest3', 'latest5', 'latest10', 'filter', 'clearSel', 'voiceSelect', 'build', 'learnerMode', 'learnerUseKokoro'];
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

  /* ---------- voice preference ---------- */
  function readSavedVoice() {
    try {
      const v = localStorage.getItem(VOICE_KEY);
      if (v && VALID_VOICES[v]) return v;
    } catch (e) { /* private mode */ }
    return DEFAULT_VOICE;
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
  if ($('voiceSelect')) {
    $('voiceSelect').value = readSavedVoice();
    updateFirstNote();
    $('voiceSelect').addEventListener('change', () => {
      saveVoice(currentVoice());
      updateFirstNote();
      if (learnerMode && !userTouched && catalog.length) selectLessonStories();
      if (catalog.length) renderList();
      updateLearnerUi();
    });
  }

  /* ---------- build ---------- */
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
  function articleHead(a) {
    const spanish = !!(a && a.spanish);
    let head = speakable(a.title || 'Untitled');
    if (a.date) head += spanish ? (' Publicado ' + spanishLongDate(a.date) + '.') : (' Published ' + longDate(a.date, false) + '.');
    if (a.author) head += (spanish ? ' Por ' : ' By ') + speakable(a.author);
    return head;
  }

  async function ensureWorker(voiceId, onMp3) {
    const voiceLabel = voiceId === 'piper-ljspeech' ? 'Piper voice' : 'Kokoro voice';
    const onLoad = (m) => { if (m.total) setStatus('Loading the ' + voiceLabel + '... ' + Math.round(100 * m.loaded / m.total) + '%'); };
    if (!speech) {
      setStatus('Loading the ' + voiceLabel + '...');
      speech = new Speech({ load: onLoad, mp3: onMp3 });
      await speech.ask({ type: 'init', voice: voiceId });
      activeWorkerVoice = voiceId;
    } else {
      speech.h.load = onLoad;
      speech.h.mp3 = onMp3;
      if (activeWorkerVoice !== voiceId) {
        setStatus('Loading the ' + voiceLabel + '...');
        await speech.ask({ type: 'init', voice: voiceId });
        activeWorkerVoice = voiceId;
      }
    }
    if (cancelRequested) throw new Error('cancelled');
  }

  async function runVoiceBuild(articles, script, voiceId) {
    const chunks = [];
    await ensureWorker(voiceId, (m) => { if (!cancelRequested) chunks.push(m.bytes); });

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
        markItem(part.article, 'on');
        setStatus('Article ' + (part.article + 1) + ' of ' + articles.length + ': ' + (articles[part.article].title || 'Untitled'));
      } else {
        setStatus(part.label + '...');
      }
      const r = await speech.ask({ type: 'speak', text: part.text, lang: part.lang || 'en' });
      if (r.type === 'cancelled') throw new Error('cancelled');
      if (part.body) markItem(part.article, 'ok');
    }
    await speech.ask({ type: 'end' });
    if (cancelRequested) throw new Error('cancelled');
    return { chunks, elapsedSec: (performance.now() - t0) / 1000 };
  }

  async function fetchPrebuiltMp3(entry) {
    const res = await fetch(entry.file, { cache: 'no-cache' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = await res.arrayBuffer();
    if (!buf || !buf.byteLength) throw new Error('empty');
    return new Uint8Array(buf);
  }

  async function runMixedKokoroBuild(articles, prebuiltBytes, voiceId, t0) {
    const missingIdx = [];
    const speakPairs = [];
    for (let i = 0; i < articles.length; i++) {
      if (prebuiltBytes[i]) continue;
      missingIdx.push(i);
      speakPairs.push({ idx: i, head: articleHead(articles[i]), body: articleText(articles[i].html), lang: articleLang(articles[i]) });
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
      let r = await speech.ask({ type: 'speak', text: pair.head, lang: pair.lang || 'en' });
      if (r.type === 'cancelled') throw new Error('cancelled');
      await speech.ask({ type: 'silence', seconds: 0.7 });
      r = await speech.ask({ type: 'speak', text: pair.body, lang: pair.lang || 'en' });
      if (r.type === 'cancelled') throw new Error('cancelled');
      await speech.ask({ type: 'end' });
      if (cancelRequested) throw new Error('cancelled');
      generated.set(pair.idx, currentBuf.slice());
      markItem(pair.idx, 'ok');
    }

    const chunks = [];
    for (let i = 0; i < articles.length; i++) {
      if (prebuiltBytes[i]) chunks.push(prebuiltBytes[i]);
      else {
        const g = generated.get(i) || [];
        for (let j = 0; j < g.length; j++) chunks.push(g[j]);
      }
      chunks.push(silentMp3(i < articles.length - 1 ? 2.0 : 1.0));
    }
    return { chunks, elapsedSec: (performance.now() - t0) / 1000 };
  }

  async function build() {
    if (building) return;
    const articles = selectedArticles();
    if (!articles.length) {
      $('countHint').textContent = 'Select at least one article, or tap Latest 3, 5, or 10.';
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

      // Check for prebuilt instant MP3s when a Kokoro voice is selected
      const prebuiltBytes = new Array(articles.length).fill(null);
      if (requestedVoice.startsWith('kokoro-')) {
        const candidates = [];
        articles.forEach((a, i) => {
          const entry = prebuiltEntry(a.id, requestedVoice);
          if (entry) candidates.push({ idx: i, entry });
        });
        if (candidates.length > 0) {
          setStatus('Fetching ' + candidates.length + ' instant ' + (candidates.length === 1 ? 'article' : 'articles') + '...');
          let fetchedDone = 0;
          await Promise.all(candidates.map(async (c) => {
            if (cancelRequested) return;
            markItem(c.idx, 'on');
            try {
              const bytes = await fetchPrebuiltMp3(c.entry);
              if (cancelRequested) return;
              prebuiltBytes[c.idx] = bytes;
              instantCount++;
              markItem(c.idx, 'ok');
            } catch (e) {
              markItem(c.idx, '');
            } finally {
              fetchedDone++;
              setProgress(fetchedDone / articles.length, '');
            }
          }));
          if (cancelRequested) throw new Error('cancelled');
        }
      }

      generatedCount = articles.length - instantCount;

      if (instantCount === articles.length) {
        // All-instant assembly: never initialize or load the 88 MB ONNX worker
        const chunks = [];
        for (let i = 0; i < articles.length; i++) {
          chunks.push(prebuiltBytes[i]);
          chunks.push(silentMp3(i < articles.length - 1 ? 2.0 : 1.0));
        }
        result = { chunks, elapsedSec: (performance.now() - tBuildStart) / 1000 };
      } else if (instantCount > 0) {
        // Mixed build: combine fetched instant MP3s with on-device Kokoro generation for missing articles
        try {
          result = await runMixedKokoroBuild(articles, prebuiltBytes, requestedVoice, tBuildStart);
        } catch (err) {
          if (cancelRequested || err.message === 'cancelled') throw err;
          // Automatic fallback to Piper for all articles so sample rate stays uniform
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
        // Full on-device build (Piper, offline, or no prebuilt stories selected)
        const script = makeScript(articles, today);
        try {
          result = await runVoiceBuild(articles, script, requestedVoice);
        } catch (err) {
          if (cancelRequested || err.message === 'cancelled' || !requestedVoice.startsWith('kokoro-')) {
            throw err;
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
      const cover = await loadCover();
      const id3 = self.Id3.tag({
        title: tagTitle(articles, today),
        artist: 'Fight Back! News',
        albumArtist: 'Fight Back! News',
        album: 'Fight Back! News Digest',
        year: String(today.getFullYear()),
        cover: cover
      });
      const blob = new Blob([id3, ...chunks], { type: 'audio/mpeg' });
      chunks.length = 0;
      if (lastUrl) URL.revokeObjectURL(lastUrl);
      lastUrl = URL.createObjectURL(blob);
      const name = fileName(today, articles);
      $('preview').src = lastUrl;
      $('download').href = lastUrl;
      $('download').setAttribute('download', name);
      $('outName').textContent = name + ' · ' + (blob.size / 1048576).toFixed(1) + ' MB · from the ' + sourceLabel;
      $('outBox').hidden = false;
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
      } else {
        setStatus('Something went wrong: ' + e.message);
        if (speech) { speech.terminate(); speech = null; activeWorkerVoice = null; }
      }
    } finally {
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
    const withLesson = articles.filter((a) => learnerEntry(a.id, voiceId));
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
      const fetched = [];
      let failed = 0;
      for (let i = 0; i < articles.length; i++) {
        if (cancelRequested) throw new Error('cancelled');
        const entry = learnerEntry(articles[i].id, voiceId);
        if (!entry) continue;
        markItem(i, 'on');
        try {
          fetched.push({ idx: i, bytes: await fetchPrebuiltMp3(entry) });
          markItem(i, 'ok');
        } catch (e) {
          failed++;
          markItem(i, '');
        }
        setProgress(fetched.length / withLesson.length, '');
      }
      if (cancelRequested) throw new Error('cancelled');
      if (!fetched.length) {
        showLearnerMessage('The Spanish lessons could not be downloaded. Check your connection and try again.');
        return;
      }
      const chunks = [];
      fetched.forEach((f, j) => {
        chunks.push(f.bytes);
        chunks.push(silentMp3(j < fetched.length - 1 ? 2.0 : 1.0));
      });
      const used = fetched.map((f) => articles[f.idx]);
      const cover = await loadCover();
      const id3 = self.Id3.tag({
        title: learnerTagTitle(used, today),
        artist: 'Fight Back! News',
        albumArtist: 'Fight Back! News',
        album: 'Fight Back! News Spanish Learner',
        year: String(today.getFullYear()),
        cover: cover
      });
      const blob = new Blob([id3, ...chunks], { type: 'audio/mpeg' });
      chunks.length = 0;
      if (lastUrl) URL.revokeObjectURL(lastUrl);
      lastUrl = URL.createObjectURL(blob);
      const name = learnerFileName(today, used);
      $('preview').src = lastUrl;
      $('download').href = lastUrl;
      $('download').setAttribute('download', name);
      $('outName').textContent = name + ' · ' + (blob.size / 1048576).toFixed(1) + ' MB · from the ' + sourceLabel;
      $('outBox').hidden = false;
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
  }
  function setLearnerMode(on, fromUser) {
    learnerMode = !!on;
    if (fromUser) saveLearnerMode(learnerMode);
    if (learnerMode && !userTouched && catalog.length) selectLessonStories();
    if (!learnerMode && fromUser) {
      try { if ($('outBox').hidden && !localStorage.getItem('fbdigest-built')) $('firstNote').hidden = false; } catch (e) { /* private mode */ }
    }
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
      updateFirstNote();
      if (learnerMode && !userTouched && catalog.length) selectLessonStories();
      if (catalog.length) renderList();
      updateLearnerUi();
    });
  }

  function cancel() {
    if (!building) return;
    cancelRequested = true;
    setStatus('Cancelling...');
    // Stop at once: drop the worker. The voice files stay cached, so the next build restarts quickly.
    if (speech) { speech.terminate(); speech = null; }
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
      setCatalog(items, 'saved feed', 'Using ' + label + ': ' + items.length + ' articles found. Tap Build.');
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
    else if (!v) { /* wait for a real paste */ }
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

  try { if (localStorage.getItem('fbdigest-built')) $('firstNote').hidden = true; } catch (e) { /* private mode */ }
  learnerMode = readLearnerMode();
  updateLearnerUi();
  loadCover();
  loadManifest();
  loadArticles();

  // Exposed for automated checks only; no effect on normal use.
  self.__digestTest = { articleText, makeScript, parseFeed, parseWriteAs, mdToHtml, fileName, tagTitle, safeName, isSpanish, currentVoice, loadManifest, prebuiltEntry, learnerEntry };
  Object.defineProperty(self.__digestTest, 'manifest', { get: () => manifest });
  Object.defineProperty(self.__digestTest, 'catalog', { get: () => catalog });
  Object.defineProperty(self.__digestTest, 'selected', { get: () => selectedArticles() });
})();
