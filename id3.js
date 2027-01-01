/* ID3v2.3 tag writer with optional CHAP/CTOC chapter frames. No dependencies. Prepend the result to an MP3 frame buffer. */
'use strict';
(function (root) {
  function be32(n) {
    return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
  }
  function synchsafe(n) {
    if (n < 0 || n > 0x0fffffff) throw new Error('ID3 tag too large');
    return new Uint8Array([(n >>> 21) & 0x7f, (n >>> 14) & 0x7f, (n >>> 7) & 0x7f, n & 0x7f]);
  }
  function concat(parts) {
    let n = 0;
    for (const p of parts) n += p.length;
    const out = new Uint8Array(n);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  }
  function ascii(s) {
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
    return out;
  }
  // UTF-16LE code units, including surrogate pairs already present in the JS string.
  function utf16le(s) {
    const out = new Uint8Array(s.length * 2);
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      out[i * 2] = c & 0xff;
      out[i * 2 + 1] = c >> 8;
    }
    return out;
  }
  // ID3v2.3 text frame: encoding $01, UTF-16 BOM, text, $00 00 terminator.
  // Frame size is a plain 32-bit big-endian integer (not synchsafe).
  function textFrame(id, text) {
    const bom = new Uint8Array([0xff, 0xfe]);
    const term = new Uint8Array([0x00, 0x00]);
    const body = concat([new Uint8Array([0x01]), bom, utf16le(String(text || '')), term]);
    return concat([ascii(id), be32(body.length), new Uint8Array([0x00, 0x00]), body]);
  }
  // Front-cover APIC. MIME is ISO-8859-1; description left empty.
  function apicFrame(jpeg) {
    const mime = ascii('image/jpeg');
    const body = concat([
      new Uint8Array([0x00]),          // ISO-8859-1
      mime,
      new Uint8Array([0x00, 0x03, 0x00]), // NUL, type front cover, empty description
      jpeg
    ]);
    return concat([ascii('APIC'), be32(body.length), new Uint8Array([0x00, 0x00]), body]);
  }
  // ID3v2 Chapter frame (CHAP): elementId\0 + startMs + endMs + 0xFFFFFFFF + 0xFFFFFFFF + embedded TIT2.
  function chapFrame(elementId, startMs, endMs, title) {
    const idBytes = ascii(String(elementId || 'ch'));
    const noOff = new Uint8Array([0xff, 0xff, 0xff, 0xff]);
    const sMs = Math.max(0, Math.round(startMs || 0));
    const eMs = Math.max(sMs, Math.round(endMs || sMs));
    const sub = textFrame('TIT2', title || elementId);
    const body = concat([idBytes, new Uint8Array([0x00]), be32(sMs), be32(eMs), noOff, noOff, sub]);
    return concat([ascii('CHAP'), be32(body.length), new Uint8Array([0x00, 0x00]), body]);
  }
  // ID3v2 Table of Contents frame (CTOC): top-level ordered list of chapter elementIds.
  function ctocFrame(childIds) {
    const parts = [ascii('toc'), new Uint8Array([0x00, 0x03, childIds.length & 0xff])];
    for (const cid of childIds) {
      parts.push(ascii(cid), new Uint8Array([0x00]));
    }
    parts.push(textFrame('TIT2', 'Chapters'));
    const body = concat(parts);
    return concat([ascii('CTOC'), be32(body.length), new Uint8Array([0x00, 0x00]), body]);
  }
  // info: { title, artist, albumArtist, album, year, cover, chapters }
  // chapters: optional array of { title, startMs, endMs }
  function tag(info) {
    const frames = [
      textFrame('TIT2', info.title),
      textFrame('TPE1', info.artist),
      textFrame('TPE2', info.albumArtist || info.artist),
      textFrame('TALB', info.album),
      textFrame('TYER', String(info.year || ''))
    ];
    if (info.cover && info.cover.length) frames.push(apicFrame(info.cover));
    if (Array.isArray(info.chapters) && info.chapters.length > 0) {
      const childIds = [];
      info.chapters.forEach((ch, idx) => {
        const cid = 'ch' + (idx + 1);
        childIds.push(cid);
        frames.push(chapFrame(cid, ch.startMs, ch.endMs, ch.title));
      });
      frames.push(ctocFrame(childIds));
    }
    const body = concat(frames);
    const header = concat([ascii('ID3'), new Uint8Array([0x03, 0x00, 0x00]), synchsafe(body.length)]);
    return concat([header, body]);
  }
  root.Id3 = { tag, textFrame, apicFrame, chapFrame, ctocFrame, synchsafe, be32 };
})(typeof self !== 'undefined' ? self : globalThis);
