/* Small promise wrapper around tts-worker.js. One request at a time. */
'use strict';
(function () {
  const DONE = { ready: 1, spoken: 1, begun: 1, ended: 1, count: 1, cancelled: 1, error: 1 };
  function Speech(handlers) {
    this.h = handlers || {};
    this.worker = new Worker('tts-worker.js');
    this.pending = null;
    this.seq = 0;
    this.worker.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'mp3') { if (this.h.mp3) this.h.mp3(m); return; }
      if (m.type === 'load-progress') { if (this.h.load) this.h.load(m); return; }
      if (DONE[m.type] && this.pending) {
        const p = this.pending; this.pending = null;
        if (m.type === 'error') p.reject(new Error(m.message)); else p.resolve(m);
      }
    };
    this.worker.onerror = (e) => {
      if (this.pending) { const p = this.pending; this.pending = null; p.reject(new Error(e.message || 'Speech worker failed')); }
    };
  }
  Speech.prototype.ask = function (msg) {
    if (this.pending) return Promise.reject(new Error('busy'));
    msg.id = ++this.seq;
    return new Promise((resolve, reject) => { this.pending = { resolve, reject }; this.worker.postMessage(msg); });
  };
  Speech.prototype.cancel = function () { this.worker.postMessage({ type: 'cancel' }); };
  Speech.prototype.terminate = function () { this.worker.terminate(); if (this.pending) { this.pending.reject(new Error('stopped')); this.pending = null; } };
  self.Speech = Speech;
})();
