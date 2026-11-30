/* Vinculación de dispositivos por código (ES5, funciona en el navegador del Kindle).
   El Kindle muestra un código; el móvil cifra el token con ese código y lo deja en ntfy.sh;
   el Kindle lo recoge y lo descifra. Por ntfy.sh solo pasa el token cifrado. */
var KPair = (function () {
  'use strict';
  var ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sin O/0/I/1 para no confundir
  var SERVER = 'https://ntfy.sh/';

  // --- SHA-256 compacto (texto ASCII/UTF-8) ---
  function sha256(ascii) {
    function rr(v, a) { return (v >>> a) | (v << (32 - a)); }
    var mp = Math.pow, mw = mp(2, 32), i, j, result = '';
    var words = [], abl = ascii.length * 8, hash = [], k = [], pc = 0, ic = {};
    for (var c = 2; pc < 64; c++) {
      if (!ic[c]) {
        for (i = 0; i < 313; i += c) ic[i] = c;
        hash[pc] = (mp(c, .5) * mw) | 0; k[pc++] = (mp(c, 1 / 3) * mw) | 0;
      }
    }
    hash = hash.slice(0, 8);
    ascii += '\x80';
    while (ascii.length % 64 - 56) ascii += '\x00';
    for (i = 0; i < ascii.length; i++) {
      j = ascii.charCodeAt(i);
      words[i >> 2] |= j << ((3 - i) % 4) * 8;
    }
    words[words.length] = ((abl / mw) | 0); words[words.length] = (abl);
    for (j = 0; j < words.length;) {
      var w = words.slice(j, j += 16), oh = hash;
      hash = hash.slice(0, 8);
      for (i = 0; i < 64; i++) {
        var w15 = w[i - 15], w2 = w[i - 2], a = hash[0], e = hash[4];
        var t1 = hash[7] + (rr(e, 6) ^ rr(e, 11) ^ rr(e, 25)) + ((e & hash[5]) ^ ((~e) & hash[6])) + k[i] +
          (w[i] = (i < 16) ? w[i] : (w[i - 16] + (rr(w15, 7) ^ rr(w15, 18) ^ (w15 >>> 3)) + w[i - 7] + (rr(w2, 17) ^ rr(w2, 19) ^ (w2 >>> 10))) | 0);
        var t2 = (rr(a, 2) ^ rr(a, 13) ^ rr(a, 22)) + ((a & hash[1]) ^ (a & hash[2]) ^ (hash[1] & hash[2]));
        hash = [(t1 + t2) | 0].concat(hash); hash[4] = (hash[4] + t1) | 0;
      }
      for (i = 0; i < 8; i++) hash[i] = (hash[i] + oh[i]) | 0;
    }
    for (i = 0; i < 8; i++) for (j = 3; j + 1; j--) { var b = (hash[i] >> (j * 8)) & 255; result += ((b < 16) ? 0 : '') + b.toString(16); }
    return result;
  }
  function utf8(s) { return unescape(encodeURIComponent(s)); }
  function unutf8(s) { return decodeURIComponent(escape(s)); }

  function newCode() {
    var out = '', n = 16, buf = null, i;
    try { if (window.crypto && window.crypto.getRandomValues) { buf = new Uint8Array(n); window.crypto.getRandomValues(buf); } } catch (e) { buf = null; }
    for (i = 0; i < n; i++) out += ALPHA.charAt((buf ? buf[i] : Math.floor(Math.random() * 256)) % 32);
    return out;
  }
  function clean(code) {
    return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  }
  function pretty(code) { return code.replace(/(.{4})(?=.)/g, '$1-'); }
  function topic(code) { return 'lector-' + sha256('t:' + code).substring(0, 24); }
  function keystream(code, len) {
    var ks = '', i = 0;
    while (ks.length < len * 2) ks += sha256('k:' + code + ':' + (i++));
    return ks;
  }
  function encrypt(secret, code) {
    var s = utf8(secret), ks = keystream(code, s.length), out = '', i, b;
    for (i = 0; i < s.length; i++) { b = s.charCodeAt(i) ^ parseInt(ks.substr(i * 2, 2), 16); out += (b < 16 ? '0' : '') + b.toString(16); }
    return out + '.' + sha256('m:' + code + ':' + s).substring(0, 16);
  }
  function decrypt(payload, code) {
    var parts = String(payload).split('.'), hex = parts[0], mac = parts[1], n = hex.length / 2;
    var ks = keystream(code, n), s = '', i;
    for (i = 0; i < n; i++) s += String.fromCharCode(parseInt(hex.substr(i * 2, 2), 16) ^ parseInt(ks.substr(i * 2, 2), 16));
    if (sha256('m:' + code + ':' + s).substring(0, 16) !== mac) return null; // código incorrecto o mensaje dañado
    return unutf8(s);
  }

  // Móvil/PC: enviar el token cifrado
  function send(code, secret, cb) {
    code = clean(code);
    if (code.length !== 16) { cb('El código debe tener 16 caracteres'); return; }
    var x = new XMLHttpRequest();
    x.open('POST', SERVER + topic(code), true);
    x.setRequestHeader('Content-Type', 'text/plain');
    x.onreadystatechange = function () { if (x.readyState === 4) cb(x.status >= 200 && x.status < 300 ? null : 'Error ' + x.status); };
    x.onerror = function () { cb('Sin conexión'); };
    x.send(encrypt(secret, code));
  }

  // Kindle: esperar el token (consulta cada 4 s durante 10 min)
  function wait(code, onToken, onStatus) {
    var t = topic(code), tries = 0, stopped = false;
    function poll() {
      if (stopped) return;
      if (++tries > 150) { onStatus && onStatus('timeout'); return; }
      var x = new XMLHttpRequest();
      x.open('GET', SERVER + t + '/json?poll=1&since=15m', true);
      x.onreadystatechange = function () {
        if (x.readyState !== 4 || stopped) return;
        if (x.status === 200) {
          var lines = x.responseText.split('\n'), i, m, tok;
          for (i = lines.length - 1; i >= 0; i--) {
            if (!lines[i]) continue;
            try { m = JSON.parse(lines[i]); } catch (e) { continue; }
            if (m.event === 'message' && m.message) { tok = decrypt(m.message, code); if (tok) { stopped = true; onToken(tok); return; } }
          }
          onStatus && onStatus('waiting');
        } else onStatus && onStatus('error ' + x.status);
        setTimeout(poll, 4000);
      };
      x.send();
    }
    poll();
    return function () { stopped = true; };
  }

  return { newCode: newCode, clean: clean, pretty: pretty, send: send, wait: wait, encrypt: encrypt, decrypt: decrypt, sha256: sha256, topic: topic };
})();
