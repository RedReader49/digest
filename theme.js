'use strict';
/* Apply the saved Digest theme before first paint. No inline script: CSP forbids it. */
(function () {
  var KEY = 'digest_theme';
  var COLORS = {
    'default': '#ffffff',
    snes: '#0b0a3a',
    matrix: '#030804',
    osrs: '#2b241b',
    ios6: '#c5ccd4',
    aero: '#063a4a',
    win95: '#008080'
  };

  function normalize(v) {
    return Object.prototype.hasOwnProperty.call(COLORS, v) ? v : 'default';
  }

  function apply(v) {
    v = normalize(v);
    var root = document.documentElement;
    if (v === 'default') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', v);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', COLORS[v]);
    return v;
  }

  var saved = 'default';
  try { saved = localStorage.getItem(KEY) || 'default'; } catch (e) { /* private mode */ }
  saved = apply(saved);

  function bind() {
    var sel = document.getElementById('themeSelect');
    if (!sel) return;
    sel.value = saved;
    sel.addEventListener('change', function () {
      saved = apply(sel.value);
      sel.value = saved;
      try { localStorage.setItem(KEY, saved); } catch (e) { /* private mode */ }
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();
