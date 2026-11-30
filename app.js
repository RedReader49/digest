'use strict';
(function () {
  const FEED_URL = 'https://fightbacknews.org/feed/';
  const KBPS = 48;
  const NS_CONTENT = 'http://purl.org/rss/1.0/modules/content/';
  const NS_DC = 'http://purl.org/dc/elements/1.1/';
  const $ = (id) => document.getElementById(id);

  let speech = null;          // worker wrapper, kept warm between builds
  let building = false;
  let cancelRequested = false;
  let wakeLock = null;
  let manualXml = null;       // saved feed from paste/upload
  let lastUrl = null;

  /* ---------- count picker ---------- */
  function count() { return +document.querySelector('input[name=count]:checked').value; }
  function updateHint() {
    const n = count();
    const h = $('countHint');
    if (n === 10) { h.textContent = 'Long build: keep the screen on and this page in front.'; h.classList.add('warn'); }
    else { h.textContent = ''; h.classList.remove('warn'); }
  }
  document.querySelectorAll('input[name=count]').forEach((r) => r.addEventListener('change', updateHint));
  updateHint();
  try { if (localStorage.getItem('fbdigest-built')) $('firstNote').hidden = true; } catch (e) { /* private mode */ }

  /* ---------- feed ---------- */
  async function loadFeedXml() {
    if (manualXml) return { xml: manualXml, source: 'saved feed' };
    let res;
    try {
      res = await fetch(FEED_URL, { cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', mode: 'cors' });
    } catch (e) {
      throw feedError(navigator.onLine === false ? 'You appear to be offline.' : 'The request was blocked or the site is down.');
    }
    if (!res.ok) throw feedError('The site answered with error ' + res.status + '.');
    return { xml: await res.text(), source: 'live feed' };
  }
  function feedError(text) {
    const e = new Error('Feed unavailable. ' + text);
    e.feed = text;
    return e;
  }

  function parseFeed(xmlText) {
    const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) throw feedError('The feed text could not be read as XML.');
    const items = Array.from(doc.getElementsByTagName('item'));
    if (!items.length) throw feedError('The feed has no articles.');
    return items.map((it) => {
      const pick = (tag) => { const el = it.getElementsByTagName(tag)[0]; return el ? el.textContent.trim() : ''; };
      const ns = (uri, tag) => { const el = it.getElementsByTagNameNS(uri, tag)[0]; return el ? el.textContent.trim() : ''; };
      const date = new Date(pick('pubDate'));
      return {
        title: plain(pick('title')),
        date: isNaN(date) ? null : date,
        author: ns(NS_DC, 'creator'),
        html: ns(NS_CONTENT, 'encoded') || pick('description')
      };
    });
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
    return s.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  }
  function speakable(s) {
    let t = s.replace(/https?:\/\/\S+|www\.\S+/gi, '').replace(/\S+@\S+\.\S+/g, '');
    for (const [re, rep] of ABBR) t = t.replace(re, rep);
    t = t.replace(/[#*_|<>{}\\^~`=+]/g, ' ').replace(/\s+([,.;:!?])/g, '$1').replace(/\s+/g, ' ').trim();
    if (t && !/[.!?:;"')]$/.test(t)) t += '.';
    return t;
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

  /* ---------- script ---------- */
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
      if (a.date) head += ' Published ' + longDate(a.date, false) + '.';
      if (a.author) head += ' By ' + speakable(a.author);
      parts.push({ kind: 'speak', text: head, article: i });
      parts.push({ kind: 'silence', seconds: 0.7 });
      parts.push({ kind: 'speak', text: articleText(a.html), article: i, body: true });
      parts.push({ kind: 'silence', seconds: 2 });
    });
    parts.push({ kind: 'speak', text: "End of digest. Fight Back! News: news and views from the people's struggle.", label: 'Outro' });
    parts.push({ kind: 'silence', seconds: 1 });
    return parts;
  }
  function fileName(d) {
    const p = (x) => String(x).padStart(2, '0');
    return 'fightback-digest-' + d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + '.mp3';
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
  function setBuilding(on) {
    building = on;
    $('build').disabled = on;
    document.querySelectorAll('input[name=count]').forEach((r) => { r.disabled = on; });
    $('cancel').hidden = !on;
  }
  function showFeedAlert(text) {
    $('feedAlertText').textContent = text;
    $('feedAlert').hidden = false;
    $('fallback').open = true;
  }

  /* ---------- build ---------- */
  async function build() {
    if (building) return;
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

    const chunks = [];
    try {
      setStatus('Getting the latest articles...');
      const { xml, source } = await loadFeedXml();
      const all = parseFeed(xml);
      const articles = all.slice(0, count());
      if (cancelRequested) throw new Error('cancelled');
      logItems(articles);
      const today = new Date();
      const script = makeScript(articles, today);

      if (!speech) {
        setStatus('Loading the voice...');
        speech = new Speech({
          load: (m) => { if (m.total) setStatus('Loading the voice... ' + Math.round(100 * m.loaded / m.total) + '%'); },
          mp3: (m) => { if (!cancelRequested) chunks.push(m.bytes); }
        });
        await speech.ask({ type: 'init' });
      } else {
        speech.h.mp3 = (m) => { if (!cancelRequested) chunks.push(m.bytes); };
      }
      if (cancelRequested) throw new Error('cancelled');

      const speakParts = script.filter((p) => p.kind === 'speak');
      const counted = await speech.ask({ type: 'count', texts: speakParts.map((p) => p.text) });
      speakParts.forEach((p, i) => { p.chunks = counted.chunks[i]; });
      const totalChunks = speakParts.reduce((a, p) => a + p.chunks, 0) || 1;
      let doneChunks = 0;
      const t0 = performance.now();

      await speech.ask({ type: 'begin', kbps: KBPS });
      const onChunk = (m) => {
        if (cancelRequested) return;
        chunks.push(m.bytes);
        if (m.chunk) {
          doneChunks++;
          const el = (performance.now() - t0) / 1000;
          const left = el / doneChunks * (totalChunks - doneChunks);
          setProgress(doneChunks / totalChunks, doneChunks > 2 ? 'about ' + fmtTime(left) + ' left' : 'estimating...');
        }
      };
      speech.h.mp3 = onChunk;

      for (const part of script) {
        if (cancelRequested) throw new Error('cancelled');
        if (part.kind === 'silence') { await speech.ask({ type: 'silence', seconds: part.seconds }); continue; }
        if (part.article !== undefined) {
          markItem(part.article, 'on');
          setStatus('Article ' + (part.article + 1) + ' of ' + articles.length + ': ' + (articles[part.article].title || 'Untitled'));
        } else {
          setStatus(part.label + '...');
        }
        const r = await speech.ask({ type: 'speak', text: part.text });
        if (r.type === 'cancelled') throw new Error('cancelled');
        if (part.body) markItem(part.article, 'ok');
      }
      await speech.ask({ type: 'end' });
      if (cancelRequested) throw new Error('cancelled');

      const blob = new Blob(chunks, { type: 'audio/mpeg' });
      chunks.length = 0;
      if (lastUrl) URL.revokeObjectURL(lastUrl);
      lastUrl = URL.createObjectURL(blob);
      const name = fileName(today);
      $('preview').src = lastUrl;
      $('download').href = lastUrl;
      $('download').setAttribute('download', name);
      $('outName').textContent = name + ' · ' + (blob.size / 1048576).toFixed(1) + ' MB · from the ' + source;
      $('outBox').hidden = false;
      setProgress(1, 'built in ' + fmtTime((performance.now() - t0) / 1000));
      setStatus('Done. ' + articles.length + ' articles.');
      try { localStorage.setItem('fbdigest-built', '1'); } catch (e) { /* private mode */ }
    } catch (e) {
      chunks.length = 0;
      if (e.message === 'cancelled' || cancelRequested) {
        setStatus($('outBox').hidden ? 'Cancelled. Nothing was saved.' : 'Cancelled. Your earlier digest is still below.');
        setProgress(0, '');
      } else if (e.feed) {
        setStatus('Feed unavailable.');
        showFeedAlert(e.feed);
      } else {
        setStatus('Something went wrong: ' + e.message);
        if (speech) { speech.terminate(); speech = null; }
      }
    } finally {
      try { if ($('outBox').hidden && !localStorage.getItem('fbdigest-built')) $('firstNote').hidden = false; } catch (e) { /* private mode */ }
      document.querySelectorAll('#log li.on').forEach((li) => { li.className = ''; });
      unlockScreen();
      setBuilding(false);
    }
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
      const n = parseFeed(xml).length;
      manualXml = xml;
      $('manualHint').textContent = 'Using ' + label + ': ' + n + ' articles found. Tap Build.';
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
    if (v.length > 50) useManual(v, 'the pasted feed'); else if (!v) { manualXml = null; $('manualHint').textContent = ''; }
  });
  $('clearManual').addEventListener('click', () => {
    manualXml = null; $('feedFile').value = ''; $('feedPaste').value = '';
    $('manualHint').textContent = 'Back to the live feed.'; $('clearManual').hidden = true;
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

  // Exposed for automated checks only; no effect on normal use.
  self.__digestTest = { articleText, makeScript, parseFeed, fileName };
})();
