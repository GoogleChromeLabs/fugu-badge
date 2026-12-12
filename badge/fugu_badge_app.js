/*
 * Copyright 2026 Google LLC
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/* Project Fugu Espruino Badge Firmware (.bootcde) */
(function(G) {
  var prevBleConnected = false;
  var wasReloaded = false;
  if (G.__FUGU_RELOAD__) {
    wasReloaded = true;
    prevBleConnected = !!G.__FUGU_RELOAD__.ble;
    delete G.__FUGU_RELOAD__;
  } else if (G.FUGU && typeof G.FUGU._teardown === "function" && ("" + G.FUGU._teardown).indexOf("function") === 0) {
    wasReloaded = true;
    try { prevBleConnected = !!G.FUGU._teardown(); } catch (e) {}
  } else if (G.FUGU) {
    wasReloaded = true;
    try { clearInterval(); } catch (e) {}
    try { clearTimeout(); } catch (e) {}
    try { clearWatch(); } catch (e) {}
  }

  var S = require("Storage");
  var W = 800, H = 480;
  var PIN_BTN1 = (typeof D3 !== "undefined") ? D3 : (typeof BTN1 !== "undefined" ? BTN1 : undefined);
  var PIN_BTN2 = (typeof D2 !== "undefined") ? D2 : (typeof BTN2 !== "undefined" ? BTN2 : undefined);
  var AMBIENT_MS = 15 * 60 * 1000;
  var BLE_IDLE_MS = 20 * 60 * 1000;
  var AWAKE_MS = 15 * 60 * 1000;
  var LED_CAP_MS = 60 * 1000;
  var SHAKE_G = 1.5;
  var RING_SIZE = 16;
  var PHOTO_POOL = 32;
  var MAX_ENTRIES = 100;
  var MAX_UPLOAD = 30980;
  var FLOG_SIZE = 4096;
  var UPLOAD_STALE_MS = 30000;
  var APP_URL = "googlechromelabs.github.io/fugu-badge";
  var MASTER_LED_SCALE = 0.82;
  var ARC_IDX = [1, 2, 3, 4, 5, 6, 7, 8];
  var PAL = new Uint8Array([0,210,255,0,130,215, 20,230,125,0,195,210, 255,195,35,20,230,125, 255,110,30,255,180,40, 175,95,255,0,205,255, 185,85,255,115,35,230, 45,125,255,0,225,255, 185,238,255,255,215,115]);
  var P_OCEAN = 0, P_KELP = 6, P_HORIZON = 12, P_CORAL = 18, P_VIOLET = 24, P_MERCY = 30, P_COBALT = 36, P_ICE = 42;
  var STICKER_KEYS = ["happy-fugu", "puffed-fugu", "starfish", "pearl-clam", "crab"];
  var STICKER_IDX = { "happy-fugu": 3, "puffed-fugu": 4, "starfish": 5, "pearl-clam": 6, "crab": 7 };
  function getQuip(i) {
    if (i === 1) return "No install needed. Just open a tab.";
    if (i === 2) return "BLE Nordic UART straight from Chrome!";
    if (i === 3) return "Four e-paper inks + eight ocean LEDs.";
    return "Just swimming through the open web.";
  }

  var QR = new Int32Array([533223295,274427201,391009373,391833693,390402909,274005057,534074751,86272,528338602,18370545,149649760,386815418,366643212,446011377,476346668,195911970,80857612,270016501,300656036,303436642,275237879,1114399,534258524,272910096,392030709,391257359,391935230,273823722,534641332]);
  var SIN16 = new Uint8Array([128,176,218,245,255,245,218,176,128,79,37,10,0,10,37,79]);

  function makeLut2x() {
    if (typeof E !== "undefined" && typeof E.toArrayBuffer === "function" && typeof atob === "function") {
      return new Uint16Array(E.toArrayBuffer(atob("AAAABQAKAA8AUABVAFoAXwCgAKUAqgCvAPAA9QD6AP8FAAUFBQoFDwVQBVUFWgVfBaAFpQWqBa8F8AX1BfoF/woACgUKCgoPClAKVQpaCl8KoAqlCqoKrwrwCvUK+gr/DwAPBQ8KDw8PUA9VD1oPXw+gD6UPqg+vD/AP9Q/6D/9QAFAFUApQD1BQUFVQWlBfUKBQpVCqUK9Q8FD1UPpQ/1UAVQVVClUPVVBVVVVaVV9VoFWlVapVr1XwVfVV+lX/WgBaBVoKWg9aUFpVWlpaX1qgWqVaqlqvWvBa9Vr6Wv9fAF8FXwpfD19QX1VfWl9fX6BfpV+qX69f8F/1X/pf/6AAoAWgCqAPoFCgVaBaoF+goKCloKqgr6DwoPWg+qD/pQClBaUKpQ+lUKVVpVqlX6WgpaWlqqWvpfCl9aX6pf+qAKoFqgqqD6pQqlWqWqpfqqCqpaqqqq+q8Kr1qvqq/68ArwWvCq8Pr1CvVa9ar1+voK+lr6qvr6/wr/Wv+q//8ADwBfAK8A/wUPBV8FrwX/Cg8KXwqvCv8PDw9fD68P/1APUF9Qr1D/VQ9VX1WvVf9aD1pfWq9a/18PX19fr1//oA+gX6CvoP+lD6Vfpa+l/6oPql+qr6r/rw+vX6+vr//wD/Bf8K/w//UP9V/1r/X/+g/6X/qv+v//D/9f/6//8=")));
    }
    var t = new Uint16Array(256);
    for (var lb = 0; lb < 256; lb++) {
      var lp0 = (lb >> 6) & 3, lp1 = (lb >> 4) & 3, lp2 = (lb >> 2) & 3, lp3 = lb & 3;
      t[lb] = ((lp0 << 6) | (lp0 << 4) | (lp1 << 2) | lp1) | (((lp2 << 6) | (lp2 << 4) | (lp3 << 2) | lp3) << 8);
    }
    return t;
  }

  var ledBuf = new Uint8Array(30);
  var ledTimer = null, ledAnimTimer = null, renderLedTimer = null, upTimer = null;
  var idleTimer = null, shakeTimer = null, renderRetryTimer = null;
  var watchIds = [], onNrfConnect = null, onNrfDisconnect = null;
  var ledActive = false, ledKind = "", ledHoldUntil = 0, upFrac = 0;
  var bleConnected = prevBleConnected, renderBusy = false;
  var bleSleeping = !!G.__FUGU_RELOAD_SLEEP__;
  delete G.__FUGU_RELOAD_SLEEP__;
  var booted = false, renderCount = 0, slicesDrawn = 0, lastFault = null;
  var curRenderScreen = null, curSnap = null, lastRender = null;
  var lastBtnMs = -1000;
  var btnPressedState = false, btn1Down = false, btn1LongFired = false, btn1HoldTimer = null;
  try {
    if (!bleConnected && typeof NRF !== "undefined" && typeof NRF.getSecurityStatus === "function") {
      var sec = NRF.getSecurityStatus();
      if (sec && sec.connected) bleConnected = true;
    }
  } catch (e) {}
  var pendingJob = null, lastShakeMs = -10000, up = null, SY1 = 0, SY2 = H;
  var mode = "ambient", modeSeq = 0;
  var flogBank = 0, flogOff = 0, flogSeq = 0, flogReady = false;
  var logRing = [];

  function runGc(){if(typeof process!=="undefined"&&process.memory)try{process.memory(true);}catch(e){}}
  function parseVer() {
    var s = (typeof process !== "undefined" && process.version) ? String(process.version) : "";
    var m = s.match(/(\d+)v(\d+)(?:\.(\d+))?/);
    if (!m) return { major: 0, minor: 0, patch: 0 };
    return {
      major: parseInt(m[1], 10),
      minor: parseInt(m[2], 10),
      patch: m[3] ? parseInt(m[3], 10) : 0
    };
  }

  function verNum() {
    var v = parseVer();
    return v.major * 100 + v.minor;
  }

  function supportsTimedSleep() {
    var v = parseVer();
    if (v.major > 2) return true;
    if (v.major === 2 && v.minor >= 30) return true;
    return v.major === 2 && v.minor === 29 && v.patch >= 500;
  }

  function scanFlogBank(bank) {
    var fn = "flog" + bank;
    var head = S.read(fn, 0, 64);
    if (!head || head.length < 6) return { valid: false, seq: 0, off: 0 };
    var nl = head.indexOf("\n");
    if (nl < 0) return { valid: false, seq: 0, off: 0 };
    var m = head.slice(0, nl).match(/^#seq=(\d+)/);
    if (!m) return { valid: false, seq: 0, off: 0 };
    var seq = parseInt(m[1], 10) || 0;
    var off = 0;
    while (off < FLOG_SIZE) {
      var ch = S.read(fn, off, 256);
      if (!ch || !ch.length) break;
      var zi = ch.indexOf("\xff");
      if (zi >= 0) { off += zi; break; }
      off += ch.length;
    }
    return { valid: true, seq: seq, off: Math.min(off, FLOG_SIZE) };
  }

  function initFlogBank(bank, seq) {
    var hdr = "#seq=" + seq + "\n";
    flogBank = bank ? 1 : 0;
    flogSeq = seq;
    flogOff = hdr.length;
    try { S.write("flog" + flogBank, hdr, 0, FLOG_SIZE); } catch (e) {}
  }

  function ensureFlog() {
    if (flogReady) return;
    flogReady = true;
    var b0 = scanFlogBank(0);
    var b1 = scanFlogBank(1);
    if (!b0.valid && !b1.valid) {
      initFlogBank(0, 1);
    } else if (b1.valid && (!b0.valid || b1.seq >= b0.seq)) {
      flogBank = 1; flogSeq = b1.seq; flogOff = b1.off;
    } else {
      flogBank = 0; flogSeq = b0.seq; flogOff = b0.off;
    }
  }

  function appendFlogLine(line) {
    try {
      ensureFlog();
      if (flogOff + line.length > FLOG_SIZE) {
        initFlogBank(flogBank ? 0 : 1, flogSeq + 1);
      }
      S.write("flog" + flogBank, line, flogOff);
      flogOff += line.length;
    } catch (e) {}
  }

  function flushLogRing(force) {
    if (!logRing.length || (!force && up !== null)) return;
    var copy = logRing.slice();
    logRing = [];
    for (var i = 0; i < copy.length; i++) {
      appendFlogLine(copy[i]);
    }
  }

  function diagLog(tag, info) {
    try {
      var entry = { t: Math.round(Date.now()), m: mode, tag: String(tag || "") };
      if (info !== undefined) entry.info = String(info).slice(0, 48);
      if (!Array.isArray(G.__FUGU_DIAG__)) G.__FUGU_DIAG__ = [];
      G.__FUGU_DIAG__.push(entry);
      if (G.__FUGU_DIAG__.length > 5) G.__FUGU_DIAG__.shift();
      logRing.push(JSON.stringify(entry) + "\n");
      if (logRing.length > 6) logRing.shift();
      if (entry.tag.indexOf("FAULT:") === 0) flushLogRing(true);
      else if (logRing.length >= 5 && up === null) flushLogRing(false);
    } catch (e) {}
  }

  function recordFault(tag, err) {
    var msg = (err && err.message) ? err.message : String(err || "unknown");
    lastFault = String(tag || "fault") + ": " + msg.slice(0, 80);
    diagLog("FAULT:" + tag, msg);
  }

  function rJ(name) {
    try {
      if (typeof S.readJSON === "function") return S.readJSON(name, true) || null;
      var raw = S.read(name);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function wJ(name, obj) {
    if (typeof S.getFree === "function" && S.getFree() < 16384 && typeof S.compact === "function") {
      try { S.compact(); } catch (ce) {}
    }
    var payload = JSON.stringify(obj);
    var ok = false;
    try {
      ok = !!S.write(name, payload);
    } catch (e) {
      ok = false;
    }
    if (!ok && typeof S.compact === "function") {
      try { S.compact(); } catch (ce2) {}
      try {
        ok = !!S.write(name, payload);
      } catch (e2) {
        ok = false;
      }
    }
    return ok;
  }

  function ambCap() { return supportsTimedSleep() ? 8 : 2; }

  function loadState() {
    var st = rJ("state.json") || {};
    if (typeof st.ambientPose !== "number") st.ambientPose = 0;
    if (typeof st.ambientRemaining !== "number") st.ambientRemaining = ambCap();
    if (typeof st.shakeCount !== "number") st.shakeCount = 0;
    if (typeof st.fuguWins !== "number") st.fuguWins = 0;
    if (typeof st.humanWins !== "number") st.humanWins = 0;
    if (typeof st.draws !== "number") st.draws = 0;
    if (typeof st.bestPearls !== "number") st.bestPearls = 0;
    if (!st.bestHolder) st.bestHolder = "Maya";
    if (!Array.isArray(st.pairDeck)) st.pairDeck = [];
    if (!Array.isArray(st.lastPair)) st.lastPair = [];
    if (!Array.isArray(st.singleDeck)) st.singleDeck = [];
    if (typeof st.lastSingle !== "number") st.lastSingle = null;
    return st;
  }

  function pickSticker(num) {
    return STICKER_KEYS[(Math.max(1, num || 1) - 1) % 5];
  }

  function loadGuestbook() {
    var gb = rJ("guestbook.json") || {};
    if (typeof gb.totalVisitors !== "number") gb.totalVisitors = 0;
    if (typeof gb.head !== "number") gb.head = 0;
    if (typeof gb.archiveCount !== "number") gb.archiveCount = 0;
    if (!Array.isArray(gb.entries)) gb.entries = [];
    return gb;
  }

  function evictEntryPhoto(e, eraseFile) {
    if (e && typeof e.slot === "number" && e.slot >= 0) {
      if (eraseFile) S.erase("p_" + e.slot + ".img");
      e.slot = null;
      e.sticker = e.sticker || pickSticker(e.num);
      e.evicted = 1;
      return true;
    }
    return false;
  }

  function freeOldestPhoto(gb, skipSlot) {
    if (gb.archiveCount > 0) {
      var arch = rJ("gb_archive.json");
      if (!Array.isArray(arch)) arch = [];
      for (var j = arch.length - 1; j >= 0; j--) {
        var ae = arch[j];
        if (ae && typeof ae.slot === "number" && ae.slot >= 0 && ae.slot !== skipSlot) {
          evictEntryPhoto(ae, true);
          wJ("gb_archive.json", arch);
          return { kind: 2, bytes: MAX_UPLOAD };
        }
      }
    }
    for (var i = gb.entries.length - 1; i >= 0; i--) {
      var e = gb.entries[i];
      if (e && typeof e.slot === "number" && e.slot >= 0 && e.slot !== skipSlot) {
        evictEntryPhoto(e, true);
        return { kind: 1, bytes: MAX_UPLOAD };
      }
    }
    return null;
  }

  function evictSlotOwners(gb, slot) {
    for (var ei = 0; ei < gb.entries.length; ei++) {
      if (gb.entries[ei] && gb.entries[ei].slot === slot) {
        evictEntryPhoto(gb.entries[ei], false);
      }
    }
    if (gb.archiveCount > 0) {
      var arch = rJ("gb_archive.json");
      if (!Array.isArray(arch)) arch = [];
      var archDirty = false;
      for (var ai = 0; ai < arch.length; ai++) {
        if (arch[ai] && arch[ai].slot === slot) {
          evictEntryPhoto(arch[ai], false);
          archDirty = true;
        }
      }
      if (archDirty) wJ("gb_archive.json", arch);
    }
  }

  function collectAllEntries(gb) {
    var all = gb.entries.slice();
    if (gb.archiveCount > 0) {
      var arch = rJ("gb_archive.json");
      if (Array.isArray(arch)) {
        for (var i = 0; i < arch.length; i++) all.push(arch[i]);
      }
    }
    return all;
  }

  function findIdxByKey(arr, cleanNum, cleanName) {
    for (var i = 0; i < arr.length; i++) {
      var e = arr[i];
      if (!e) continue;
      if (cleanNum > 0 ? (e.num === cleanNum) : (String(e.name || "").trim().toLowerCase() === cleanName)) {
        return i;
      }
    }
    return -1;
  }

  function lookupEntry(num, name, promote) {
    var gb = loadGuestbook();
    var hasNum = typeof num === "number" && isFinite(num) && num >= 1;
    var cleanNum = hasNum ? Math.floor(num) : -1;
    var cleanName = (typeof name === "string") ? name.trim().toLowerCase() : "";
    if (cleanName === "guest") cleanName = "";
    if (cleanNum <= 0 && !cleanName) return { gb: gb, entry: null, promoted: false };

    var idx = findIdxByKey(gb.entries, cleanNum, cleanName);
    if (idx >= 0) {
      var hot = gb.entries[idx];
      if (promote && idx > 0) {
        gb.entries.splice(idx, 1);
        gb.entries.unshift(hot);
        wJ("guestbook.json", gb);
      }
      return { gb: gb, entry: hot, promoted: !!(promote && idx > 0) };
    }
    if (gb.archiveCount > 0) {
      var arch = rJ("gb_archive.json");
      if (!Array.isArray(arch)) arch = [];
      var aIdx = findIdxByKey(arch, cleanNum, cleanName);
      if (aIdx >= 0) {
        if (!promote) return { gb: gb, entry: arch[aIdx], promoted: false };
        var found = arch.splice(aIdx, 1)[0];
        gb.entries.unshift(found);
        if (gb.entries.length > RING_SIZE) {
          var ov = gb.entries.splice(RING_SIZE);
          for (var oi = ov.length - 1; oi >= 0; oi--) arch.unshift(ov[oi]);
        }
        gb.archiveCount = arch.length;
        if (arch.length) wJ("gb_archive.json", arch);
        else S.erase("gb_archive.json");
        wJ("guestbook.json", gb);
        return { gb: gb, entry: found, promoted: true };
      }
    }
    return { gb: gb, entry: null, promoted: false };
  }

  function shuffleArray(a) {
    for (var i = a.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var tmp = a[i];
      a[i] = a[j];
      a[j] = tmp;
    }
  }

  function prepareDeck(gb, curDeck) {
    var all = collectAllEntries(gb);
    var valid = {};
    var allNums = [];
    for (var i = 0; i < all.length; i++) {
      var en = all[i] && all[i].num;
      if (typeof en === "number") { valid[en] = true; allNums.push(en); }
    }
    var deck = [];
    if (Array.isArray(curDeck)) {
      for (var d = 0; d < curDeck.length; d++) {
        if (valid[curDeck[d]]) deck.push(curDeck[d]);
      }
    }
    return { allNums: allNums, deck: deck };
  }

  function refillDeck(allNums, avoidFirst) {
    var d = allNums.slice();
    shuffleArray(d);
    if (d.length > 1 && avoidFirst !== undefined && d[0] === avoidFirst) {
      var sw = d[0]; d[0] = d[d.length - 1]; d[d.length - 1] = sw;
    }
    return d;
  }

  function drawNextPair(st, gb) {
    var info = prepareDeck(gb, st.pairDeck);
    var allNums = info.allNums, deck = info.deck;
    if (!allNums.length) return [];
    if (allNums.length === 1) return [allNums[0]];
    var out = [];
    while (out.length < 2) {
      if (!deck.length) {
        deck = refillDeck(allNums, out.length === 1 ? out[0] : undefined);
        if (out.length === 0 && deck.length > 2 && st.lastPair && deck[0] === st.lastPair[0] && deck[1] === st.lastPair[1]) {
          var sw2 = deck[0]; deck[0] = deck[deck.length - 1]; deck[deck.length - 1] = sw2;
        }
      }
      var pick = deck.shift();
      if (out.length === 0 || pick !== out[0]) out.push(pick);
    }
    st.pairDeck = deck;
    st.lastPair = out.slice();
    wJ("state.json", st);
    return out;
  }

  function drawNextSingle(st, gb) {
    var info = prepareDeck(gb, st.singleDeck);
    var allNums = info.allNums, deck = info.deck;
    if (!allNums.length) return null;
    if (!deck.length) deck = refillDeck(allNums, st.lastSingle);
    var pick = deck.shift();
    st.singleDeck = deck;
    st.lastSingle = pick;
    wJ("state.json", st);
    return pick;
  }

  function emit(obj) {
    print("\x02" + JSON.stringify(obj) + "\x03");
  }

  function clearT(id) { if (id) clearTimeout(id); return null; }

  function stopLedAnim() {
    if (ledAnimTimer) { clearInterval(ledAnimTimer); ledAnimTimer = null; }
    if (renderLedTimer) { clearTimeout(renderLedTimer); renderLedTimer = null; }
    ledKind = "";
  }

  function ledClearBuf() {
    for (var i = 0; i < 30; i++) ledBuf[i] = 0;
  }

  function setLedPx(idx, r, g, b) {
    if (idx < 0 || idx >= 10) return;
    var p = idx * 3;
    ledBuf[p] = g < 0 ? 0 : (g > 255 ? 255 : Math.round(g));
    ledBuf[p + 1] = r < 0 ? 0 : (r > 255 ? 255 : Math.round(r));
    ledBuf[p + 2] = b < 0 ? 0 : (b > 255 ? 255 : Math.round(b));
  }

  function setArcPx(pos, r, g, b) {
    if (pos < 0 || pos >= 8) return;
    setLedPx(ARC_IDX[pos], r * MASTER_LED_SCALE, g * MASTER_LED_SCALE, b * MASTER_LED_SCALE);
  }

  function setArcMix(pos, p, t, sc) {
    var k = t < 0 ? 0 : (t > 1 ? 1 : t);
    setArcPx(
      pos,
      (PAL[p] + (PAL[p + 3] - PAL[p]) * k) * sc,
      (PAL[p + 1] + (PAL[p + 4] - PAL[p + 1]) * k) * sc,
      (PAL[p + 2] + (PAL[p + 5] - PAL[p + 2]) * k) * sc
    );
  }

  function drawFinale(cu, modeKind) {
    var u = cu < 0 ? 0 : (cu > 1 ? 1 : cu);
    var tail = u > 0.76 ? (1 - u) / 0.24 : 1;
    var i;
    if (modeKind === "draw") {
      var b2 = Math.sin(u * 6.2832);
      var lv = (0.12 + 0.88 * b2 * b2) * tail * 0.84;
      for (i = 0; i < 8; i++) setArcMix(i, i < 4 ? P_ICE : P_CORAL, 0, lv);
      return;
    }
    var pal = modeKind === "fugu" ? P_CORAL : P_KELP;
    var c1 = (u * 11) % 8;
    var c2 = 7 - ((u * 9) % 8);
    for (i = 0; i < 8; i++) {
      var w = Math.max(0.15, Math.min(1, Math.max(1 - Math.abs(i - c1) * 0.45, 1 - Math.abs(i - c2) * 0.45)));
      setArcMix(i, pal, 1 - w, w * tail * 0.84);
    }
  }

  function pushLeds(powerOn) {
    try {
      if (powerOn) {
        if (typeof Badge !== "undefined") {
          if (typeof Badge.setLEDArray === "function") Badge.setLEDArray(ledBuf);
          else if (typeof Badge.setLEDs === "function") Badge.setLEDs(1);
        }
      } else {
        ledClearBuf();
        if (typeof Badge !== "undefined" && typeof Badge.setLEDs === "function") Badge.setLEDs(0);
        if (typeof LED_EN !== "undefined" && LED_EN && LED_EN.write) LED_EN.write(0);
      }
    } catch (e) {}
  }

  function ledOff() {
    stopLedAnim();
    ledTimer = clearT(ledTimer);
    ledHoldUntil = 0;
    ledActive = false;
    pushLeds(false);
  }

  function ensureRenderLeds() {
    if (mode === "stopped" || typeof Badge === "undefined") return;
    if (!ledActive || ledKind === "" || (ledKind === "upload" && up === null)) {
      startLedAnim("render");
    }
  }

  function finishLedCue(fromKind) {
    if (fromKind !== "render" && mode !== "stopped" && (renderBusy || pendingJob)) {
      startLedAnim("render");
    } else {
      ledOff();
    }
  }

  function drawUploadBar(now) {
    ledClearBuf();
    var full = Math.floor(upFrac * 8);
    if (full > 8) full = 8;
    var ph = Math.floor((now % 720) / 45) & 15;
    var pulse = SIN16[ph];
    for (var i = 0; i < 8; i++) {
      var lp = ARC_IDX[i] * 3;
      var r, g, b;
      if (i < full) {
        r = ((40 + i * 18) * 145) >> 8;
        g = (165 * 145) >> 8;
        b = ((110 - i * 8) * 145) >> 8;
      } else if (i === full && full < 8) {
        r = ((35 + ((pulse * 220) >> 8)) * 210) >> 8;
        g = ((30 + ((pulse * 215) >> 8)) * 210) >> 8;
        b = ((15 + ((pulse * 185) >> 8)) * 210) >> 8;
      } else {
        r = 4;
        g = 14;
        b = 24;
      }
      ledBuf[lp] = g;
      ledBuf[lp + 1] = r;
      ledBuf[lp + 2] = b;
    }
    pushLeds(true);
  }

  function setUploadLeds(received, total) {
    if (typeof Badge === "undefined") return;
    upFrac = Math.max(0, Math.min(1, (typeof total === "number" && total > 0) ? (received / total) : (received || 0)));
    if (ledKind !== "upload") {
      stopLedAnim();
      ledTimer = clearT(ledTimer);
      ledActive = true;
      ledKind = "upload";
      ledTimer = setTimeout(ledOff, LED_CAP_MS);
      var stepUploadLed = function() {
        renderLedTimer = null;
        if (mode === "stopped" || !ledActive || ledKind !== "upload") return;
        drawUploadBar(Date.now());
        if (mode !== "stopped" && ledActive && ledKind === "upload") {
          renderLedTimer = setTimeout(stepUploadLed, 75);
        }
      };
      drawUploadBar(Date.now());
      renderLedTimer = setTimeout(stepUploadLed, 75);
    } else if (upFrac >= 1) {
      drawUploadBar(Date.now());
    }
  }

  function startLedAnim(kind,opts){
    stopLedAnim();ledTimer=clearT(ledTimer);
    if(typeof Badge==="undefined")return;
    opts=opts||{};var k=String(kind||"ble");
    if(k==="off"){ledOff();return;}
    if(k!=="render")diagLog("led",k);
    var t0=Date.now(),oa=opts.outcome?String(opts.outcome):"";
    var tf=(k==="turn_human"&&(oa==="human"||oa==="draw"))||(k==="turn_fugu"&&(oa==="fugu"||oa==="draw"));
    var dd=k==="turn_human"?(tf?3250:1450):(k==="turn_fugu"?(tf?3250:1100):(k==="probe_idx"?1800:(k==="btn1"?1300:(k==="btn1_long"?1600:(k==="render"?LED_CAP_MS:(k==="ble"?5000:((k==="win_human"||k==="win_fugu"||k==="puff"||k==="puff_burst"||k==="draw"||oa==="puff"||oa==="banked")?2800:1200)))))));
    var dur=Math.min(Math.max(Number(opts.duration||opts.ms||dd),150),LED_CAP_MS),hue=String(opts.hue||opts.cue||k);
    ledActive=true;ledKind=k;
    function tick(){
      if(mode==="stopped"){stopLedAnim();return;}
      var el=Date.now()-t0;
      if(k!=="render"&&el>=dur){finishLedCue(k);return;}
      var tf2=k==="render"?1:(el>dur-380?Math.max(0,(dur-el)/380):1);
      var u=Math.min(1,el/Math.max(1,dur)),fade=u>0.72?(1-u)/0.28:1;
      ledClearBuf();
      var i,pos,w,sc;
      if(k==="probe_idx"){
        var pIdx=Math.max(0,Math.min(9,Math.floor(Number(opts.idx||0))));
        var pr=0.55+0.45*(0.5+0.5*Math.sin(el/140));
        setLedPx(pIdx,45*pr*tf2,220*pr*tf2,255*pr*tf2);
      }else if(k==="btn1"){
        pos=u<0.6?(7-(u/0.6)*7):(((u-0.6)/0.4)*4);
        for(i=0;i<8;i++){w=Math.max(0.08,1-Math.abs(i-pos)*0.36);setArcMix(i,P_OCEAN,1-w,w*fade*0.65);}
      }else if(k==="btn1_long"){
        if(el<600){
          var fPh=el%300,fLv=fPh<200?(0.45+0.55*Math.sin((fPh/200)*Math.PI)):0.08,fFlip=el>=300?1:0;
          for(i=0;i<8;i++){if(((i+fFlip)&1)===0)setArcPx(i,255*fLv,195*fLv,20*fLv);else setArcPx(i,255*fLv,60*fLv,120*fLv);}
        }else{
          var bu=Math.min(1,(el-600)/Math.max(1,dur-600)),bFade=bu>0.65?(1-bu)/0.35:1,rad=bu*4.2;
          for(i=0;i<8;i++){var bds=Math.abs(i-3.5),bw=Math.max(0.08,Math.min(1,1-Math.abs(bds-rad)*0.65))*bFade,cm=bds/3.5;setArcPx(i,255*bw,(195-135*cm)*bw,(20+100*cm)*bw);}
        }
      }else if(k==="render"){
        var ph=(el>>8)&15;for(i=0;i<8;i++){var lv=20+((SIN16[(ph+i*2)&15]*76)>>8),lp=ARC_IDX[i]*3;if(i&1){ledBuf[lp]=(lv*205)>>8;ledBuf[lp+1]=0;ledBuf[lp+2]=lv;}else{ledBuf[lp]=(lv*95)>>8;ledBuf[lp+1]=(lv*175)>>8;ledBuf[lp+2]=lv;}}
      }else if(k==="ble"){
        var fe=Math.max(0,1-el/Math.max(1,dur)),rock=Math.cos((el*6.2832)/950);
        for(i=0;i<8;i++){var side=(i-3.5)/3.5;w=Math.max(0.08,Math.min(1,0.48+0.52*side*rock));setArcMix(i,P_COBALT,(side+1)/2,w*fe*0.63);}
      }else if(k==="turn_human"){
        if((oa==="human"||oa==="draw")&&el>=450){drawFinale((el-450)/Math.max(1,dur-450),oa);}
        else if(el<550){var sw=0.6+0.4*Math.sin((el/550)*Math.PI);for(i=0;i<8;i++)setArcMix(i,i<4?P_ICE:P_CORAL,0,(i<4?sw:0.08)*0.55*tf2);}
        else{var sp=0.45+0.45*Math.sin(((el-550)/750)*6.2832);for(i=0;i<8;i++){if(i===3||i===4)setArcMix(i,P_CORAL,1,sp*0.55*tf2);else setArcMix(i,i<4?P_ICE:P_CORAL,0,(i<4?0.22:0.14)*0.55*tf2);}}
      }else if(k==="turn_fugu"){
        if((oa==="fugu"||oa==="draw")&&el>=450){drawFinale((el-450)/Math.max(1,dur-450),oa);}
        else{var fsw=0.6+0.4*Math.sin(Math.min(1,el/750)*Math.PI);for(i=0;i<8;i++)setArcMix(i,i>=4?P_CORAL:P_ICE,0,(i>=4?fsw:0.08)*0.55*tf2);}
      }else if(k==="puff"||k==="puff_burst"||hue==="puff"||oa==="puff"){
        var pTail=u>0.78?(1-u)/0.22:1,stp=Math.floor(el/65);
        for(i=0;i<8;i++){var rnd=Math.random(),isRed=((i+stp)&1)===0;if(rnd<0.22)isRed=!isRed;var flk=(rnd<0.18?0.22:(rnd>0.55?1:0.65))*pTail;if(isRed)setArcPx(i,255*flk,18*flk,0);else setArcPx(i,255*flk,200*flk,0);}
      }else if(k==="win_fugu"||hue==="loss"){drawFinale(u,"fugu");}
      else if(k==="win_human"||hue==="win"||((k==="pearl"||k==="dont_puff_safe")&&oa==="banked")){drawFinale(u,"human");}
      else if(k==="draw"||hue==="draw"){drawFinale(u,"draw");}
      else if(k==="new_match"){var r=u*4.4;for(i=0;i<8;i++){var ds=Math.abs(i-3.5);w=Math.max(0.08,Math.min(1,1-Math.abs(ds-r)*0.65));setArcMix(i,P_KELP,1-w,w*fade*0.50);}}
      else if(k==="pearl"||k==="dont_puff_safe"||k==="mercy_swap"){var dp=(k==="mercy_swap"||opts.mercy)?P_MERCY:P_OCEAN;pos=u*7;for(i=0;i<8;i++){w=Math.max(0.1,Math.min(1,1-Math.abs(i-pos)*0.42));setArcMix(i,dp,1-w,w*fade*0.50);}}
      else{var ph2=(el%1600)/800;pos=(ph2<=1?ph2:2-ph2)*7;for(i=0;i<8;i++){sc=(0.20+0.80*Math.max(0,1-Math.abs(i-pos)*0.42))*tf2;setArcMix(i,P_OCEAN,0,sc*0.63);}}
      pushLeds(true);
    }
    if(k==="render"){function stepRenderLed(){renderLedTimer=null;if(mode==="stopped"||!ledActive||ledKind!=="render")return;tick();if(mode!=="stopped"&&ledActive&&ledKind==="render")renderLedTimer=setTimeout(stepRenderLed,220);}tick();renderLedTimer=setTimeout(stepRenderLed,220);}else{tick();ledAnimTimer=setInterval(tick,60);}
    ledTimer=setTimeout(function(){finishLedCue(k);},dur);
  }

  function lightCue(cue, ms) {
    startLedAnim(cue, { duration: ms });
  }

  function applyBleName() {
    try {
      if (typeof NRF !== "undefined" && typeof NRF.setAdvertising === "function") {
        NRF.setAdvertising({}, { name: "Espruino Badge" });
      }
    } catch (e) {}
  }

  function drawQR(g, x, y, mod) {
    var total = 33 * mod;
    if (y >= SY2 || y + total <= SY1) return total;
    g.setColor(1).fillRect(x, y, x + total - 1, y + total - 1);
    g.setColor(0).drawRect(x, y, x + total - 1, y + total - 1);
    for (var r = 0; r < 29; r++) {
      var py = y + (r + 2) * mod;
      if (py >= SY2 || py + mod <= SY1) continue;
      var bits = QR[r], runStart = -1;
      for (var c = 0; c <= 29; c++) {
        var on = c < 29 && ((bits >> (28 - c)) & 1);
        if (on) {
          if (runStart < 0) runStart = c;
        } else if (runStart >= 0) {
          g.fillRect(x + (runStart + 2) * mod, py, x + (c + 2) * mod - 1, py + mod - 1);
          runStart = -1;
        }
      }
    }
    return total;
  }

  function box(g, x, y, w, h, bg, brd) {
    if (y >= SY2 || y + h <= SY1) return;
    g.setColor(bg).fillRect(x, y, x + w - 1, y + h - 1);
    if (brd !== undefined) g.setColor(brd).drawRect(x, y, x + w - 1, y + h - 1);
  }

  function drawStr(g, txt, x, y, h) {
    if (y > SY2 || y + (h || 28) < SY1) return;
    g.drawString(String(txt || ""), x, y);
  }

  function pill(g, x, y, w, h, bg, fg, txt, maxFs, minFs, snap, cacheKey) {
    if (y >= SY2 || y + h <= SY1) return;
    box(g, x, y, w, h, bg, 0);
    var lo = typeof minFs === "number" ? minFs : 14;
    var fs = typeof maxFs === "number" ? maxFs : Math.min(28, Math.max(16, h - 8));
    if (snap && cacheKey && snap._fs && snap._fs[cacheKey]) {
      fs = snap._fs[cacheKey];
      g.setColor(fg).setFont("Vector", fs);
    } else {
      g.setColor(fg).setFont("Vector", fs);
      var sw = g.stringWidth(txt);
      if (sw > w - 16 && sw > 0) {
        fs = Math.max(lo, Math.floor((fs * (w - 18)) / sw));
        g.setFont("Vector", fs);
        while (fs > lo && g.stringWidth(txt) > w - 16) {
          fs -= 1;
          g.setFont("Vector", fs);
        }
      }
      if (snap && cacheKey) {
        if (!snap._fs) snap._fs = {};
        snap._fs[cacheKey] = fs;
      }
    }
    g.setFontAlign(0, 0).drawString(txt, x + w / 2, y + h / 2);
    g.setFontAlign(-1, -1);
  }

  function drawFitStr(g, txt, x, y, maxW, maxFs, minFs, snap, cacheKey) {
    if (y > SY2 || y + maxFs + 4 < SY1) return;
    var fs = maxFs;
    if (snap && cacheKey && snap._fs && snap._fs[cacheKey]) {
      fs = snap._fs[cacheKey];
      g.setFont("Vector", fs);
    } else {
      g.setFont("Vector", fs);
      while (fs > minFs && g.stringWidth(txt) > maxW) {
        fs -= 1;
        g.setFont("Vector", fs);
      }
      if (snap && cacheKey) {
        if (!snap._fs) snap._fs = {};
        snap._fs[cacheKey] = fs;
      }
    }
    g.drawString(txt, x, y);
  }

  function getWrappedLines(g, snap, key, txt, maxW) {
    if (snap && snap._lines && snap._lines[key]) return snap._lines[key];
    var words = String(txt || "").split(" "), lines = [], line = "";
    for (var i = 0; i < words.length; i++) {
      var test = line ? (line + " " + words[i]) : words[i];
      if (g.stringWidth(test) > maxW && line) {
        lines.push(line);
        line = words[i];
      } else { line = test; }
    }
    if (line) lines.push(line);
    if (snap) {
      if (!snap._lines) snap._lines = {};
      snap._lines[key] = lines;
    }
    return lines;
  }

  function drawLines(g, lines, x, y, lh, maxLines) {
    if (!lines || y > SY2) return;
    var n = maxLines ? Math.min(lines.length, maxLines) : lines.length;
    for (var i = 0; i < n; i++) {
      var cy = y + i * lh;
      if (cy > SY2) return;
      if (cy + lh >= SY1) g.drawString(lines[i], x, cy);
    }
  }

  function readSpriteSlices(idxList) {
    var sp = {};
    if (!idxList || !idxList.length) return sp;
    try {
      var h0 = S.read("fugu_sprites.bin", 0, 6);
      if (!h0 || h0.length < 6) return sp;
      var hb = E.toUint8Array(h0), cnt = hb[5], tl = 6 + cnt * 6;
      if (hb[0] !== 70 || hb[1] !== 71 || hb[2] !== 83 || hb[3] !== 80 || !cnt || tl > 512) return sp;
      var hr = S.read("fugu_sprites.bin", 0, tl);
      if (!hr || hr.length < tl) return sp;
      var h = E.toUint8Array(hr);
      function ld(ix) {
        if (sp[ix] || ix < 0 || ix >= cnt) return;
        var b = 6 + ix * 6, o = (h[b] | (h[b + 1] << 8) | (h[b + 2] << 16) | (h[b + 3] << 24)) >>> 0, l = h[b + 4] | (h[b + 5] << 8);
        if (o < tl || l < 4) return;
        var sh = S.read("fugu_sprites.bin", o, 3);
        if (sh && sh.length === 3) {
          var iw = sh.charCodeAt(0), ih = sh.charCodeAt(1), bp = sh.charCodeAt(2);
          if (iw > 0 && ih > 0 && (iw & 3) === 0 && l >= 3 + (iw >> 2) * ih) sp[ix] = { flash: 1, off: o + 3, w: iw, h: ih, bpp: bp };
        }
      }
      for (var i = 0; i < idxList.length; i++) {
        var ix = idxList[i];
        ld(ix);
        if (ix >= 0 && ix < 3 && ix + 8 < cnt) ld(ix + 8);
      }
    } catch (e) {}
    return sp;
  }

  function flipRow2bpp(st, so, sr, rv) {
    for (var i = 0; i < sr; i++) {
      var b = st[so + sr - 1 - i];
      rv[i] = (b === 0 || b === 85 || b === 170 || b === 255) ? b : (((b & 3) << 6) | ((b & 12) << 2) | ((b & 48) >> 2) | ((b >> 6) & 3));
    }
    return rv;
  }

  function drawSpriteInt(g, spr, idx, x, y, fac, sY, sH, tr, lut, sn, flX) {
    var sp = spr ? spr[idx] : null;
    if (tr === 1 && idx >= 0 && idx < 3 && spr && spr[idx + 8]) {
      drawSpriteInt(g, spr, idx + 8, x, y, fac, sY, sH, 0, lut, sn, flX);
    }
    var fl = !!(sp && sp.flash), st = !fl && typeof sp === "string", sl = sp ? (fl ? (3 + (sp.w >> 2) * sp.h) : sp.length) : 0;
    var bp = fl ? sp.bpp : (sl >= 4 ? (st ? sp.charCodeAt(2) : sp[2]) : 0);
    if (bp === 2) {
      var iw = fl ? sp.w : (st ? sp.charCodeAt(0) : sp[0]), ih = fl ? sp.h : (st ? sp.charCodeAt(1) : sp[1]), sr = iw >> 2;
      if (iw > 0 && ih > 0 && (iw & 3) === 0 && (fl || sl >= 3 + sr * ih)) {
        var fr = fac > 4 ? fac / iw : fac, f = (fr === 4) ? 4 : (fr === 2 ? 2 : (fr === 1.5 ? 1.5 : 1));
        if (f === 1.5 && (sr & 1) !== 0) f = 1;
        var dw = (f === 1.5) ? ((iw * 3) >> 1) : (iw * f), dh = (f === 1.5) ? ((ih * 3) >> 1) : (ih * f);
        if (y >= sY + sH || y + dh <= sY) return;
        var vt = Math.max(y, sY), vb = Math.min(y + dh, sY + sH);
        var y0 = (f === 1.5) ? Math.max(0, Math.floor(((vt - y) * 2) / 3)) : Math.max(0, Math.floor((vt - y) / f));
        var y1 = (f === 1.5) ? Math.min(ih - 1, Math.floor(((vb - 1 - y) * 2) / 3)) : Math.min(ih - 1, Math.floor((vb - 1 - y) / f));
        if (y1 < y0) return;
        function rb(by, bc) {
          if (fl) {
            var rf = S.read("fugu_sprites.bin", sp.off + by * sr, bc * sr);
            if (!rf || rf.length !== bc * sr) return null;
            var ub = E.toUint8Array(rf);
            rf = null;
            return ub;
          }
          return st ? E.toUint8Array(sp.slice(3 + by * sr, 3 + (by + bc) * sr)) : new Uint8Array(sp.buffer, sp.byteOffset + 3 + by * sr, bc * sr);
        }
        var sc = sn || {}, rv = null, stepR = sr > 24 ? 8 : 16, b0, bc, sb;
        if (flX) { if (!sc._rev || sc._rev.length !== sr) sc._rev = new Uint8Array(sr); rv = sc._rev; }
        if (f === 1) {
          var d1 = { width: iw, height: 1, bpp: 2, buffer: rv };
          if (tr !== undefined) d1.transparent = tr;
          for (b0 = y0; b0 <= y1; b0 += stepR) {
            bc = Math.min(stepR, y1 - b0 + 1);
            sb = rb(b0, bc);
            if (!sb) break;
            if (!flX) { d1.height = bc; d1.buffer = sb; g.drawImage(d1, x, y + b0); }
            else { for (var s1 = 0; s1 < bc; s1++) { flipRow2bpp(sb, s1 * sr, sr, rv); g.drawImage(d1, x, y + b0 + s1); } }
            sb = null;
          }
          return;
        }
        if (f === 1.5) {
          var ol = (sr * 3) >> 1;
          if (!sc._x15 || sc._x15.length !== ol) sc._x15 = new Uint8Array(ol);
          var x15 = sc._x15, r15 = { width: dw, height: 1, bpp: 2, buffer: x15 };
          if (tr !== undefined) r15.transparent = tr;
          var a0, a1, bgb = (tr === 0 ? 0 : (tr === 1 ? 85 : -1)), nz;
          for (b0 = y0; b0 <= y1; b0 += stepR) {
            bc = Math.min(stepR, y1 - b0 + 1);
            sb = rb(b0, bc);
            if (!sb) break;
            for (var sy15 = b0; sy15 < b0 + bc; sy15++) {
              var so15 = (sy15 - b0) * sr, s15 = flX ? flipRow2bpp(sb, so15, sr, rv) : sb.subarray(so15, so15 + sr);
              nz = 0;
              for (var bi = 0, oi = 0; bi < sr; bi += 2, oi += 3) {
                a0 = s15[bi]; a1 = s15[bi + 1];
                if (a0 === bgb && a1 === bgb) {
                  x15[oi] = x15[oi + 1] = x15[oi + 2] = bgb;
                } else {
                  nz = 1;
                  x15[oi] = (a0 & 192) | (a0 >> 2);
                  x15[oi + 1] = ((a0 << 4) & 240) | ((a1 >> 4) & 12) | (a1 >> 6);
                  x15[oi + 2] = ((a1 << 2) & 240) | (a1 & 15);
                }
              }
              if (tr === 0 && !nz) continue;
              var oy15 = y + ((sy15 * 3 + 1) >> 1), rp15 = (sy15 & 1) ? 1 : 2;
              for (var k15 = 0; k15 < rp15; k15++) { var py15 = oy15 + k15; if (py15 >= sY && py15 < sY + sH) g.drawImage(r15, x, py15); }
            }
            sb = null;
          }
          return;
        }
        lut = lut || (sn && sn.lut) || makeLut2x();
        if (!sc._x2ab || sc._x2sr !== sr) { sc._x2sr = sr; sc._x2ab = new ArrayBuffer(sr * 2); sc._x2_16 = new Uint16Array(sc._x2ab); sc._x2_8 = new Uint8Array(sc._x2ab); }
        var x2_16 = sc._x2_16, x2_8 = sc._x2_8, x4_16 = null, rbuf = x2_8, ri2 = null;
        if (f === 4) {
          if (!sc._x4ab || sc._x4sr !== sr) { sc._x4sr = sr; sc._x4ab = new ArrayBuffer(sr * 4); sc._x4_16 = new Uint16Array(sc._x4ab); sc._x4_8 = new Uint8Array(sc._x4ab); }
          x4_16 = sc._x4_16; rbuf = sc._x4_8;
        } else {
          if (!sc._x2d || sc._x2d.length !== sr * 4) sc._x2d = new Uint8Array(sr * 4);
          ri2 = { width: dw, height: 2, bpp: 2, buffer: sc._x2d };
          if (tr !== undefined) ri2.transparent = tr;
        }
        var hm = typeof E !== "undefined" && typeof E.mapInPlace === "function", ri = { width: dw, height: 1, bpp: 2, buffer: rbuf };
        if (tr !== undefined) ri.transparent = tr;
        var ds = !!(sn && sn._direct2bpp && tr === undefined && (x & 3) === 0 && sn._dstBuf), sbx = x >> 2;
        for (b0 = y0; b0 <= y1; b0 += stepR) {
          bc = Math.min(stepR, y1 - b0 + 1);
          sb = rb(b0, bc);
          if (!sb) break;
          for (var sy = b0; sy < b0 + bc; sy++) {
            var so = (sy - b0) * sr, srw = flX ? flipRow2bpp(sb, so, sr, rv) : sb.subarray(so, so + sr);
            if (hm) E.mapInPlace(srw, x2_16, lut);
            else for (var m = 0; m < sr; m++) x2_16[m] = lut[srw[m]];
            if (f === 4) { if (hm) E.mapInPlace(x2_8, x4_16, lut); else for (var m2 = 0; m2 < sr * 2; m2++) x4_16[m2] = lut[x2_8[m2]]; }
            var oy = y + sy * f;
            if (ds) { var dS = sn._dstBuf; for (var k = 0; k < f; k++) { var py = oy + k; if (py >= sY && py < sY + sH) dS.set(rbuf, (py - sY) * 200 + sbx); } }
            else if (f === 2 && oy >= sY && oy + 1 < sY + sH) { sc._x2d.set(x2_8, 0); sc._x2d.set(x2_8, sr * 2); g.drawImage(ri2, x, oy); }
            else { for (var k2 = 0; k2 < f; k2++) { var py2 = oy + k2; if (py2 >= sY && py2 < sY + sH) g.drawImage(ri, x, py2); } }
          }
          sb = null;
        }
        return;
      }
    }
    var sz = fac > 4 ? fac : 88 * fac;
    if (y >= sY + sH || y + sz <= sY) return;
    g.setColor(2).fillCircle(x + sz / 2, y + sz / 2, sz * 0.42);
    g.setColor(0).drawCircle(x + sz / 2, y + sz / 2, sz * 0.42);
    g.setColor(3).fillCircle(x + sz * 0.35, y + sz * 0.4, sz * 0.08);
  }

  function inspectPhotoFile(fn) {
    var hd = S.read(fn, 0, 4);
    if (!hd || hd.length < 4) return null;
    if (hd.charCodeAt(0) === 70 && hd.charCodeAt(1) === 86) {
      var dim = hd.charCodeAt(2) | (hd.charCodeAt(3) << 8);
      if (dim === 352) {
        var tl352 = S.read(fn, MAX_UPLOAD - 1, 1);
        if (tl352 && tl352.length === 1) return { name: fn, dim: 352, hdr: 4, framed: 1 };
      }
    }
    return null;
  }

  function drawPhotoCard(g, card, sprites, fx, fy, sliceY, sliceH, lut, snap) {
    var r0 = Math.max(0, sliceY - fy);
    var r1 = Math.min(352, sliceY + sliceH - fy);
    if (r1 <= r0) return;
    if (card && card.photo) {
      var p = card.photo;
      for (var ry = r0; ry < r1; ry += 4) {
        var rc=Math.min(4,r1-ry),tR0=Date.now(),raw=S.read(p.name,4+ry*88,rc*88);
        if(raw&&raw.length===rc*88){
          var strip=E.toUint8Array(raw),tB0=Date.now();
          raw=null;
          if(snap)snap._rdMs=(snap._rdMs||0)+(tB0-tR0);
          if(snap&&snap._direct2bpp&&(fx&3)===0&&snap._dstBuf){var dstP=snap._dstBuf,pbx=fx>>2,baseRow=fy+ry-sliceY;for(var k=0;k<rc;k++)dstP.set(strip.subarray(k*88,(k+1)*88),(baseRow+k)*200+pbx);}
          else{g.drawImage({width:352,height:rc,bpp:2,buffer:strip},fx,fy+ry);}
          strip=null;
          if(snap)snap._blMs=(snap._blMs||0)+(Date.now()-tB0);
        }
      }
    } else if (card && card.entry) {
      drawSpriteInt(g, sprites, card.stIdx, fx, fy, 352, sliceY, sliceH, undefined, lut, snap);
    } else {
      drawSpriteInt(g, sprites, 3, fx + 88, fy + 40, 176, sliceY, sliceH, undefined, lut, snap);
      pill(g, fx + 24, fy + 240, 304, 38, 3, 1, "BE THE FIRST GUEST", 24, 16, snap, "fg" + fx);
      g.setColor(0).setFont("Vector", 20);
      drawStr(g, "Scan QR on right to sign &", fx + 28, fy + 292, 24);
      drawStr(g, "snap your badge photo!", fx + 46, fy + 320, 24);
    }
  }

  function resolveEntryCard(ent, overrideSlot, defIdx, need) {
    var pInfo = null, sIdx = defIdx, sk = null;
    var sl = (overrideSlot !== undefined) ? overrideSlot : (ent ? ent.slot : null);
    if (typeof sl === "number" && sl >= 0 && !(ent && ent.sticker && overrideSlot === undefined)) {
      pInfo = inspectPhotoFile("p_" + sl + ".img");
    }
    if (!pInfo) {
      sk = (ent && ent.sticker && Object.prototype.hasOwnProperty.call(STICKER_IDX, ent.sticker))
        ? ent.sticker
        : (ent ? pickSticker(ent.num) : null);
      sIdx = sk ? STICKER_IDX[sk] : defIdx;
      need.push(sIdx);
    }
    var slim = ent ? { num: ent.num, banner: entryBanner(ent), note: String(ent.note || "") } : null;
    return { entry: slim, photo: pInfo, stIdx: sIdx, stKey: sk };
  }

  function findByNums(gb, nums) {
    var all = collectAllEntries(gb);
    var map = {};
    for (var i = 0; i < all.length; i++) {
      if (all[i]) map[all[i].num] = all[i];
    }
    var out = [];
    for (var k = 0; k < nums.length; k++) {
      if (map[nums[k]]) out.push(map[nums[k]]);
    }
    return out;
  }

  function captureSnap(job) {
    var st = loadState(), gb = loadGuestbook();
    var totalVisitors = gb.totalVisitors || 0;
    var sc = job.screen || "idle";
    var stage = typeof job.stage === "number" ? (job.stage % 3) : (st.ambientPose % 3);
    var need = [];
    var cards = [];
    var topTtt = null, topPearls = null;
    var pairQrY = 40, pairFx = 336, pairFy = 260, pairFlip = 0;
    if (sc === "idle") {
      need.push(stage === 1 ? 1 : (stage === 2 ? 2 : 0));
      var feat = null;
      if (typeof job.featuredNum === "number") {
        var got = findByNums(gb, [job.featuredNum]);
        if (got.length) feat = got[0];
      }
      if (!feat) feat = gb.entries.length ? gb.entries[0] : null;
      if (!feat) need.push(3);
      cards.push(resolveEntryCard(feat, job.slot, 3, need));
    } else if (sc === "pair") {
      need.push(0);
      var picked = [];
      if (Array.isArray(job.pairNums) && job.pairNums.length) {
        picked = findByNums(gb, job.pairNums);
      }
      if (picked.length < 2) {
        var all = collectAllEntries(gb);
        for (var ai = 0; ai < all.length && picked.length < 2; ai++) {
          if (!picked.length || all[ai].num !== picked[0].num) picked.push(all[ai]);
        }
        all = null;
      }
      var eA = picked[0] || null;
      var eB = picked[1] || null;
      picked = null;
      if (!eA) need.push(3);
      if (!eB) need.push(3);
      cards.push(resolveEntryCard(eA, job.slot, 3, need));
      cards.push(resolveEntryCard(eB, undefined, 3, need));
      var qrTop = (job.qrTop !== undefined) ? !!job.qrTop : (Math.random() < 0.5);
      var fSlot = (typeof job.fuguSlot === "number" && isFinite(job.fuguSlot))
        ? (((Math.floor(job.fuguSlot) % 5) + 5) % 5)
        : Math.floor(Math.random() * 5);
      pairFlip = (job.flipX !== undefined) ? (job.flipX ? 1 : 0) : (Math.random() < 0.5 ? 1 : 0);
      pairQrY = qrTop ? 40 : 293;
      if (fSlot === 0) { pairFx = 336; pairFy = qrTop ? 260 : 40; }
      else if (fSlot === 1) { pairFx = 0; pairFy = 40; }
      else if (fSlot === 2) { pairFx = 668; pairFy = 40; }
      else if (fSlot === 3) { pairFx = 0; pairFy = 260; }
      else { pairFx = 668; pairFy = 260; }
    } else if (sc === "puff") {
      need.push(4);
      var pe = null;
      if (typeof job.featuredNum === "number") {
        var pGot = findByNums(gb, [job.featuredNum]);
        if (pGot.length) pe = pGot[0];
      }
      if (!pe) pe = gb.entries.length ? gb.entries[0] : null;
      if (!pe) need.push(3);
      cards.push(resolveEntryCard(pe, undefined, 3, need));
    } else if (sc === "leaderboard") {
      need.push(2);
      topTtt = [];
      topPearls = [];
      var scanLb = function(arr) {
        if (!Array.isArray(arr)) return;
        for (var li = 0; li < arr.length; li++) {
          var le = arr[li];
          if (!le) continue;
          var nm = (cleanStr(le.name, 14) || "GUEST").toUpperCase();
          var ln = le.num || 0;
          var tw = le.tttWins || 0, td = le.tttDraws || 0, tl = le.tttLosses || 0;
          if (tw > 0 || td > 0) {
            var ti = topTtt.length;
            while (ti > 0) {
              var ct = topTtt[ti - 1];
              var bet = (tw !== ct.w) ? (tw > ct.w) : ((td !== ct.d) ? (td > ct.d) : ((tl !== ct.l) ? (tl < ct.l) : (ln > ct.num)));
              if (!bet) break;
              ti--;
            }
            if (ti < 3) {
              topTtt.splice(ti, 0, { n: nm, w: tw, d: td, l: tl, num: ln });
              if (topTtt.length > 3) topTtt.length = 3;
            }
          }
          var bp = le.bestPearls || 0;
          if (bp > 0) {
            var pi = topPearls.length;
            while (pi > 0) {
              var cp = topPearls[pi - 1];
              if (!(bp > cp.p || (bp === cp.p && ln > cp.num))) break;
              pi--;
            }
            if (pi < 3) {
              topPearls.splice(pi, 0, { n: nm, p: bp, num: ln });
              if (topPearls.length > 3) topPearls.length = 3;
            }
          }
        }
      };
      var hasArch = gb.archiveCount > 0;
      scanLb(gb.entries);
      gb = null;
      if (hasArch) {
        var arch = rJ("gb_archive.json");
        scanLb(arch);
        arch = null;
      }
      scanLb = null;
    } else if (sc === "sleep") {
      need.push(0);
    }
    gb = null;
    var needLut = (sc !== "pair" && sc !== "leaderboard") || (sc === "pair" && ((cards[0] && !cards[0].photo) || (cards[1] && !cards[1].photo)));
    var snap = {
      stage: stage,
      totalVisitors: totalVisitors,
      shakeCount: st.shakeCount || 0,
      fuguWins: st.fuguWins || 0,
      humanWins: st.humanWins || 0,
      draws: st.draws || 0,
      bestPearls: st.bestPearls || 0,
      bestHolder: cleanStr(st.bestHolder, 14) || "Maya",
      quipIdx: (job.quipIdx !== undefined ? job.quipIdx : (st.ambientPose || 0)) % 4,
      pairQrY: pairQrY,
      pairFx: pairFx,
      pairFy: pairFy,
      pairFlip: pairFlip,
      topTtt: topTtt,
      topPearls: topPearls,
      cards: cards,
      sprites: readSpriteSlices(need),
      lut: needLut ? makeLut2x() : null,
      _lines: null,
      _fs: null
    };
    st = null;
    return snap;
  }

  function cleanStr(s, n) {
    return String(s || "").replace(/[^\x20-\x7e]/g, "").trim().slice(0, n);
  }

  function entryBanner(e) {
    var base = (cleanStr(e.name, 14) || "GUEST").toUpperCase();
    var pts = [];
    if ((e.tttWins || 0) + (e.tttDraws || 0) + (e.tttLosses || 0) > 0) {
      pts.push((e.tttWins || 0) + "W");
    }
    if ((e.bestPearls || 0) > 0) {
      pts.push(e.bestPearls + "P");
    }
    return pts.length ? (base + " * " + pts.join(" ")) : base;
  }

  function drawScene(g, job, snap, sliceY, sliceH) {
    snap = snap || captureSnap(job);
    if (typeof sliceY !== "number") sliceY = 0;
    if (typeof sliceH !== "number") sliceH = (g && typeof g.getHeight === "function") ? g.getHeight() : H;
    SY1 = sliceY;
    SY2 = sliceY + sliceH;
    try {
      var sprites = snap.sprites, lut = snap.lut;
      if (!(typeof Badge !== "undefined" && Badge._fuguPolyfill)) {
        if (typeof g.setBgColor === "function") g.setBgColor(1).clear();
        else box(g, 0, sliceY, W, sliceH, 1);
      }
      if(snap._direct2bpp===undefined){snap._direct2bpp=0;var u8=g&&g._u8;if(!u8&&g&&g.buffer&&g.buffer.byteLength===sliceH*200){var ab0=g.buffer.buffer||g.buffer;u8=new Uint8Array(ab0,g.buffer.byteOffset||0,g.buffer.byteLength);}if(u8&&u8.length===sliceH*200&&typeof g.setPixel==="function"){var ob=u8[0];g.setColor(3).setPixel(0,sliceY);if((u8[0]&0xC0)===0xC0){snap._direct2bpp=1;snap._dstBuf=u8;if(!g._u8)try{g._u8=u8;}catch(e){}}u8[0]=ob;}}else if(snap._direct2bpp&&g&&g._u8){snap._dstBuf=g._u8;}
      var sc = job.screen || "idle";

      if(sc==="idle"||sc==="puff"){
        var card0=snap.cards[0],e0=card0?card0.entry:null;
        drawPhotoCard(g,card0,sprites,12,8,sliceY,sliceH,lut,snap);
        pill(g,8,364,368,40,e0?2:0,e0?0:1,e0?e0.banner:"FUGU REEF GUESTBOOK",30,15,snap,"b0");
        box(g,8,408,368,66,1,0);
        g.setColor(0).setFont("Vector",24);
        var n0=e0?(e0.note===""?"Signed the Reef Guestbook!":'"'+e0.note+'"'):'"Open the Web App to sign!"';
        drawLines(g,getWrappedLines(g,snap,"n0",n0,352),16,414,27,2);
        if(sc==="puff"){
          pill(g,384,10,404,38,3,1,"DON'T TAP THE GLASS!",24,16,snap,"pt");
          drawSpriteInt(g,sprites,4,496,56,176,sliceY,sliceH,undefined,lut,snap);
          box(g,384,240,404,92,1,0);
          g.setColor(3).setFont("Vector",28);drawStr(g,"Puff #"+snap.shakeCount,404,254,34);
          g.setColor(0).setFont("Vector",18);drawStr(g,"Reef tank was shaken!",404,294,24);
        }else if(snap.stage===1){
          pill(g,384,10,404,38,0,1,"PROJECT FUGU * CAPABILITIES",22,14,snap,"st1");
          drawSpriteInt(g,sprites,1,384,56,2,sliceY,sliceH,undefined,lut,snap);
          var caps=[[60,3,"Web Bluetooth"],[104,0,"Web Serial"],[148,0,"WebHID"],[192,3,"WebUSB"]];
          for(var ck=0;ck<4;ck++){var cp=caps[ck];pill(g,570,cp[0],218,36,cp[1]===3?2:1,0,cp[2],22,14,snap,"cp"+ck);}
          box(g,384,240,404,92,2,0);
          g.setColor(0).setFont("Vector",20);drawStr(g,"Static Web Page -> Hardware",400,250,24);
          g.setFont("Vector",18);drawLines(g,getWrappedLines(g,snap,"cap","Zero install. Pairs live from Chrome.",372),400,286,24,2);
        }else if(snap.stage===2){
          pill(g,384,10,404,38,3,1,"REEF LEADERBOARD",24,16,snap,"st2");
          drawSpriteInt(g,sprites,2,608,56,2,sliceY,sliceH,undefined,lut,snap);
          box(g,384,56,220,176,1,0);
          g.setColor(3).setFont("Vector",15);drawStr(g,"REEF XO (F-H-D)",396,68,20);
          g.setColor(0).setFont("Vector",18);drawStr(g,snap.fuguWins+" - "+snap.humanWins+" - "+snap.draws,396,92,24);
          g.setColor(3).setFont("Vector",15);drawStr(g,"PEARL RECORD",396,128,20);
          g.setColor(0);drawFitStr(g,snap.bestPearls+" ("+snap.bestHolder+")",396,152,208,16,11,snap,"ibp");
          g.setColor(3).setFont("Vector",15);drawStr(g,"GUESTBOOK",396,186,20);
          g.setColor(0).setFont("Vector",16);drawStr(g,snap.totalVisitors+" Signed",396,208,22);
          box(g,384,240,404,92,2,0);
          g.setColor(0).setFont("Vector",20);drawLines(g,getWrappedLines(g,snap,"lb","Challenge Fugu on your phone!",372),400,260,26,2);
        }else{
          pill(g,384,10,404,38,0,1,"PROJECT FUGU * REEF BADGE",22,14,snap,"st0");
          drawSpriteInt(g,sprites,0,496,56,2,sliceY,sliceH,undefined,lut,snap);
          box(g,384,240,404,92,1,0);
          g.setColor(0).setFont("Vector",22);drawLines(g,getWrappedLines(g,snap,"q0",getQuip(snap.quipIdx),372),400,254,28,2);
        }
        drawQR(g,386,352,3);
        g.setColor(0).setFont("Vector",22);drawStr(g,"Sign & Play on Phone",498,360,26);
        g.setFont("Vector",15);drawStr(g,APP_URL,498,398,20);
        g.setFont("Vector",22);drawStr(g,"Reef Guests: "+snap.totalVisitors,498,432,28);
      }else if(sc==="pair"){
        box(g,0,0,W,38,0);
        if(SY1<=38){g.setColor(1).setFont("Vector",24);drawStr(g,"FUGU'S REEF GUESTBOOK",14,7,30);}
        pill(g,548,4,240,30,2,0,(snap.totalVisitors||0)+" Visitors",22,14,snap,"pv");
        var cA=snap.cards[0]||{entry:null,photo:null,stIdx:3},cB=snap.cards[1]||{entry:null,photo:null,stIdx:3};
        drawPhotoCard(g,cA,sprites,16,40,sliceY,sliceH,lut,snap);
        drawPhotoCard(g,cB,sprites,432,40,sliceY,sliceH,lut,snap);
        drawSpriteInt(g,sprites,0,snap.pairFx,snap.pairFy,1.5,sliceY,sliceH,1,lut,snap,snap.pairFlip);
        drawQR(g,350,snap.pairQrY,3);
        for(var pk=0;pk<2;pk++){
          var cx=pk===0?6:414,ent=pk===0?cA.entry:cB.entry;
          pill(g,cx,393,380,38,ent?2:1,0,ent?ent.banner:"SCAN QR TO JOIN",30,15,snap,"pb"+pk);
          box(g,cx,432,380,47,1,0);
          if(432<SY2&&479>=SY1){
            var nTxt=ent?(ent.note===""?"Signed the Reef Guestbook!":'"'+ent.note+'"'):APP_URL;
            var pKey="p"+pk,pFsKey="pf"+pk,pLines=snap._lines&&snap._lines[pKey],pFs=snap._fs&&snap._fs[pFsKey];
            if(!pLines||!pFs){
              if(!ent){pFs=17;pLines=[nTxt];if(!snap._lines)snap._lines={};snap._lines[pKey]=pLines;g.setColor(0).setFont("Vector",17);}
              else{
                g.setColor(0).setFont("Vector",24);
                if(g.stringWidth(nTxt)<=364){pFs=24;pLines=[nTxt];if(!snap._lines)snap._lines={};snap._lines[pKey]=pLines;}
                else{pFs=21;g.setFont("Vector",21);pLines=getWrappedLines(g,snap,pKey,nTxt,364);}
              }
              if(!snap._fs)snap._fs={};snap._fs[pFsKey]=pFs;
            }else{g.setColor(0).setFont("Vector",pFs);}
            if(pFs===24||pFs===17)drawStr(g,pLines[0],cx+8,pFs===17?447:442,28);
            else drawLines(g,pLines,cx+8,434,23,2);
          }
        }
      }else if(sc==="leaderboard"){
        box(g,0,0,W,38,0);
        if(SY1<=38){g.setColor(1).setFont("Vector",24);drawStr(g,"FUGU REEF LEADERBOARD",14,7,30);}
        pill(g,548,4,240,30,2,0,(snap.totalVisitors||0)+" Visitors",22,14,snap,"lbv");
        pill(g,12,48,380,36,3,1,"PUFFER TAC TOE",24,16,snap,"lbt");
        box(g,12,84,380,252,1,0);
        g.setColor(3).setFont("Vector",15);drawStr(g,"Reef Tally (Fugu, Human, Draw)",24,94,20);
        g.setColor(0).setFont("Vector",24);drawStr(g,snap.fuguWins+" - "+snap.humanWins+" - "+snap.draws,24,116,28);
        g.setColor(3).setFont("Vector",15);drawStr(g,"TOP CHALLENGERS",24,158,20);
        var tt=snap.topTtt||[];
        if(tt.length){
          for(var ti=0;ti<tt.length;ti++){
            var tr=tt[ti];
            g.setColor(ti===0?3:0);
            drawFitStr(g,(ti+1)+". "+tr.n+"  "+tr.w+"W "+tr.d+"D",24,186+ti*42,356,21,14,snap,"lbt"+ti);
          }
        }else{
          g.setColor(0).setFont("Vector",20);drawStr(g,"No guest matches yet!",24,194,24);
          g.setFont("Vector",17);drawStr(g,"Play Puffer Tac Toe on phone",24,230,22);
        }
        pill(g,408,48,380,36,2,0,"DON'T PUFF! PEARLS",24,16,snap,"lbp");
        box(g,408,84,380,252,1,0);
        g.setColor(3).setFont("Vector",15);drawStr(g,"REEF PEARL RECORD",420,94,20);
        g.setColor(0);
        drawFitStr(g,snap.bestPearls>0?(snap.bestPearls+" ("+snap.bestHolder+")"):"No pearls banked yet",420,116,356,22,14,snap,"lbpr");
        g.setColor(3).setFont("Vector",15);drawStr(g,"TOP PEARL DIVERS",420,158,20);
        var tp=snap.topPearls||[];
        if(tp.length){
          for(var pi=0;pi<tp.length;pi++){
            var pr=tp[pi];
            g.setColor(pi===0?3:0);
            drawFitStr(g,(pi+1)+". "+pr.n+"  "+pr.p+" Pearls",420,186+pi*42,356,21,14,snap,"lbp"+pi);
          }
        }else{
          g.setColor(0).setFont("Vector",20);drawStr(g,"No pearls banked yet!",420,194,24);
          g.setFont("Vector",17);drawStr(g,"Sweep the reef on your phone",420,230,22);
        }
        drawSpriteInt(g,sprites,2,16,344,1.5,sliceY,sliceH,1,lut,snap);
        box(g,164,352,508,112,2,0);
        g.setColor(0).setFont("Vector",24);drawStr(g,"CHALLENGE FUGU & PLAY!",182,364,28);
        g.setFont("Vector",20);drawStr(g,APP_URL,182,398,24);
        g.setFont("Vector",18);drawStr(g,"Hold BTN1 1s+ for scores",182,430,22);
        drawQR(g,688,358,3);
      }else if(sc==="sleep"){
        drawSpriteInt(g,sprites,0,32,64,4,sliceY,sliceH,undefined,lut,snap);
        g.setColor(0).setFont("Vector",30);drawStr(g,"FUGU REEF BADGE",416,44,36);
        g.setFont("Vector",20);drawStr(g,"Scan to open Web App:",416,98,26);
        drawQR(g,416,138,6);
        g.setColor(0).setFont("Vector",18);drawStr(g,APP_URL,416,358,24);
      }
    } finally {
      if (snap) snap._dstBuf = null;
      SY1 = 0;
      SY2 = H;
    }
  }

  var renderStartedAt = 0, renderTok = 0;

  function pumpRender() {
    if (mode === "stopped" || !pendingJob) return;
    if (renderBusy && renderStartedAt && (Date.now() - renderStartedAt > 60000)) {
      if (typeof Badge !== "undefined" && Badge._teardown) try { Badge._teardown(); } catch (e) {}
      renderTok += 1;
      renderBusy = false;
      renderStartedAt = 0;
      curRenderScreen = null;
      curSnap = null;
      if (typeof Badge !== "undefined") Badge.epaperBusy = false;
    }
    if (renderBusy) return;
    if (typeof Badge === "undefined" || typeof Badge.showRendering !== "function") return;
    if (Badge.epaperBusy) {
      if (!renderRetryTimer) {
        renderRetryTimer = setTimeout(function() {
          renderRetryTimer = null;
          pumpRender();
        }, 250);
      }
      return;
    }
    renderRetryTimer = clearT(renderRetryTimer);
    var job = pendingJob;
    pendingJob = null;
    var myTok = ++renderTok;
    renderBusy = true;
    renderStartedAt = Date.now();
    curRenderScreen = job.screen;
    ensureRenderLeds();
    var snap = null;
    curSnap = null;
    var snapMs = 0;
    var memMin = null;
    function sampleMemFree() {
      try {
        if (typeof process !== "undefined" && process.memory) {
          var m = process.memory();
          if (m && typeof m.free === "number") {
            if (memMin === null || m.free < memMin) memMin = m.free;
          }
        }
      } catch (me) {}
    }
    try {
      var tSnap0 = Date.now();
      snap = captureSnap(job);
      curSnap = snap;
      snapMs = Math.round(Date.now() - tSnap0);
    } catch (snapErr) {
      recordFault("snap_err", snapErr);
      lastRender = {
        screen: job.screen,
        totalMs: Math.round(Math.max(0, Date.now() - renderStartedAt)),
        snapMs: Math.round(Math.max(0, Date.now() - renderStartedAt)),
        initMs: 0, slicesMs: 0, maxSliceMs: 0, rdMs: 0, blMs: 0, spiMs: 0, updateMs: 0, sleepMs: 0,
        slices: 0, memMin: memMin, ok: false
      };
      renderBusy = false;
      renderStartedAt = 0;
      curRenderScreen = null;
      curSnap = null;
      if (!pendingJob && (ledKind === "render" || ledKind === "")) ledOff();
      return;
    }
    runGc();
    sampleMemFree();
    diagLog("render_start", job.screen);
    var bandIdx = 0;
    var faultShown = false;
    var renderFailed = false;
    var renderPreempted = false;
    function recordLastRender(rdMs,blMs){
      if(renderPreempted)return;
      var bt=(typeof Badge!=="undefined"&&Badge._timing)?Badge._timing:null,totalMs=Math.round(Math.max(0,Date.now()-renderStartedAt)),initMs=bt?Math.round(bt.initMs||0):0,slicesMs=bt?Math.round(bt.slicesMs||0):0,maxSliceMs=bt?Math.round(bt.maxSliceMs||0):0,spiMs=bt?Math.round(bt.spiMs||0):0,updateMs=bt?Math.round(bt.updateMs||0):0,sleepMs=bt?Math.round(bt.sleepMs||0):0;
      lastRender={screen:job.screen,totalMs:totalMs,snapMs:snapMs,initMs:initMs,slicesMs:slicesMs,maxSliceMs:maxSliceMs,rdMs:rdMs,blMs:blMs,spiMs:spiMs,updateMs:updateMs,sleepMs:sleepMs,slices:slicesDrawn,memMin:memMin,ok:!renderFailed};
      if(!renderFailed){var rInfo=job.screen+":"+totalMs+"m s"+slicesMs+" x"+maxSliceMs+" r"+rdMs+" b"+blMs+" u"+updateMs;if(rInfo.length>=48)rInfo=job.screen+":"+totalMs+"m s"+slicesMs+" x"+maxSliceMs+" u"+updateMs;diagLog("render_done",rInfo);}
    }
    function handleRenderFault(err){
      if(mode==="stopped")return Promise.resolve();
      if(err&&String(err.message||err).indexOf("render_preempted")>=0){renderPreempted=true;return Promise.resolve();}
      renderFailed=true;Badge.epaperBusy=false;recordFault("render_err",err);
      if(!pendingJob&&!faultShown&&typeof Badge.showError==="function"){faultShown=true;try{return Promise.resolve(Badge.showError(err)).catch(function(){Badge.epaperBusy=false;});}catch(e2){Badge.epaperBusy=false;}}
      return Promise.resolve();
    }
    function finishRender(doFlush){
      sampleMemFree();var rdMs=snap?Math.round(snap._rdMs||0):0,blMs=snap?Math.round(snap._blMs||0):0;snap=null;
      if(myTok!==renderTok)return;
      curSnap=null;
      recordLastRender(rdMs,blMs);renderBusy=false;renderStartedAt=0;curRenderScreen=null;
      if(!pendingJob&&(ledKind==="render"||ledKind===""))ledOff();
      if(doFlush)flushLogRing(false);
      if(mode==="stopped")return;
      if(typeof job.onDone==="function"){try{job.onDone();}catch(e){}}
      if(pendingJob)pumpRender();
    }
    try {
      renderCount += 1;
      slicesDrawn = 0;
      ensureRenderLeds();
      Promise.resolve(Badge.showRendering(function(g) {
        var sliceH = (g && typeof g.getHeight === "function") ? g.getHeight() : H;
        var sliceY = (sliceH > 0 && sliceH < H) ? (bandIdx * sliceH) : 0;
        bandIdx += 1;
        drawScene(g, job, snap, sliceY, sliceH);
        slicesDrawn += 1;
        if ((bandIdx & 7) === 1 || sliceY + sliceH >= H) sampleMemFree();
        if (sliceY + sliceH >= H && snap) snap = curSnap = { _rdMs: snap._rdMs || 0, _blMs: snap._blMs || 0 };
        runGc();
      })).catch(handleRenderFault).then(function(){finishRender(true);});
    } catch (e) {
      Promise.resolve(handleRenderFault(e)).then(function(){finishRender(false);});
    }
  }

  function enqueueRender(job, onDone) {
    if (mode === "stopped") return;
    var prevDone = pendingJob && pendingJob.onDone;
    var nextDone = onDone || job.onDone || null;
    if (prevDone && nextDone) {
      job.onDone = function() {
        try { prevDone(); } catch (e) {}
        nextDone();
      };
    } else if (prevDone) {
      job.onDone = prevDone;
    } else if (nextDone) {
      job.onDone = nextDone;
    }
    pendingJob = job;
    ensureRenderLeds();
    pumpRender();
  }

  function stopShakePoll() {
    if (shakeTimer) { clearInterval(shakeTimer); shakeTimer = null; }
  }

  function startShakePoll() {
    stopShakePoll();
    if (typeof Badge === "undefined" || typeof Badge.getAccel !== "function") return;
    shakeTimer = setInterval(function() {
      if (mode === "stopped" || mode === "sleep" || renderBusy || Badge.epaperBusy || up !== null) return;
      try {
        Badge.getAccel().then(function(a) {
          if (mode === "stopped" || !a || Badge.epaperBusy || renderBusy || up !== null) return;
          var mag = Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]);
          var now = Date.now();
          if (mag > SHAKE_G && now - lastShakeMs > 4000) {
            lastShakeMs = now;
            var st = loadState();
            var gb = loadGuestbook();
            st.shakeCount += 1;
            var featNum = drawNextSingle(st, gb);
            if (featNum === null) wJ("state.json", st);
            startLedAnim("puff", { duration: 4000 });
            ledHoldUntil = Date.now() + 3800;
            modeSeq += 1;
            var pJob = { screen: "puff", showLedProgress: 1, ledHue: "puff" };
            if (typeof featNum === "number") pJob.featuredNum = featNum;
            enqueueRender(pJob);
            if (mode === "ble") touchBleIdle();
            else enterAwakeWindow();
          }
        }, function() {});
      } catch (e) {}
    }, 250);
  }

  function bleSleep() {
    if (bleSleeping) return;
    bleSleeping = true;
    try { if (typeof NRF !== "undefined" && NRF.sleep) NRF.sleep(); } catch (e) {}
  }

  function scheduleUpTimer() {
    upTimer = clearT(upTimer);
    if (!up || mode === "stopped") return;
    upTimer = setTimeout(function() {
      upTimer = null;
      if (up && (Date.now() - up.lastAt >= UPLOAD_STALE_MS)) abortUpload();
      else if (up) scheduleUpTimer();
    }, UPLOAD_STALE_MS + 50);
  }

  function abortUpload() {
    upTimer = clearT(upTimer);
    delete G.__FUGU_UPLOADING__;
    if (!up) return false;
    var stale = up;
    up = null;
    if (stale.name && (!stale.reusedSlot || (stale.written > 0 && stale.written < stale.size) || !inspectPhotoFile(stale.name))) {
      try { S.erase(stale.name); } catch (e) {}
    }
    ledOff();
    diagLog("wr_abort", stale.name + ":" + stale.written);
    flushLogRing(false);
    return true;
  }

  function deepSleepFor(ms) {
    abortUpload();
    ledOff();
    stopShakePoll();
    idleTimer = clearT(idleTimer);
    btn1HoldTimer = clearT(btn1HoldTimer);
    btn1Down = false;
    btn1LongFired = false;
    if (mode !== "ble") bleSleep();
    diagLog("sleep", (supportsTimedSleep() && ms > 0) ? ("timed:" + ms) : "badge");
    flushLogRing(false);
    var pins = [];
    if (PIN_BTN1 !== undefined) pins.push(PIN_BTN1);
    if (PIN_BTN2 !== undefined) pins.push(PIN_BTN2);
    if (supportsTimedSleep() && ms > 0 && typeof ESP32 !== "undefined" && typeof ESP32.deepSleep === "function") {
      ESP32.deepSleep({ timeout: ms, ext1: pins, ext1Level: 0 });
    } else if (typeof Badge !== "undefined" && typeof Badge.sleep === "function") {
      Badge.sleep();
    } else if (typeof ESP32 !== "undefined" && typeof ESP32.deepSleepExt1 === "function") {
      ESP32.deepSleepExt1(pins, 0);
    } else if (typeof ESP32 !== "undefined" && typeof ESP32.deepSleep === "function") {
      ESP32.deepSleep(0);
    }
  }

  function triggerSleepQr() {
    if (mode === "stopped") return;
    var seq = ++modeSeq;
    mode = "sleep";
    enqueueRender({ screen: "sleep" }, function() {
      if (mode === "sleep" && modeSeq === seq) deepSleepFor(0);
    });
  }

  function stepAmbientSleep() {
    if (mode === "stopped") return;
    var st = loadState();
    var seq = ++modeSeq;
    mode = "ambient";
    if (st.ambientRemaining <= 0) {
      triggerSleepQr();
      return;
    }
    var gb = loadGuestbook();
    var total = gb.entries.length + (gb.archiveCount || 0);
    var poseIdx = st.ambientPose % 6;
    st.ambientPose = (poseIdx + 1) % 6;
    st.ambientRemaining -= 1;
    var ambJob;
    if (total >= 2 && poseIdx % 2 === 1) {
      ambJob = { screen: "pair", pairNums: drawNextPair(st, gb) };
    } else {
      var sNum = drawNextSingle(st, gb);
      if (sNum === null) wJ("state.json", st);
      ambJob = { screen: "idle", stage: poseIdx % 3, quipIdx: poseIdx };
      if (typeof sNum === "number") ambJob.featuredNum = sNum;
    }
    enqueueRender(
      ambJob,
      function() {
        if (mode !== "ambient" || modeSeq !== seq) return;
        if (supportsTimedSleep()) {
          deepSleepFor(AMBIENT_MS);
        } else {
          ledOff();
          stopShakePoll();
          bleSleep();
          idleTimer = clearT(idleTimer);
          idleTimer = setTimeout(function() {
            if (mode === "ambient" && modeSeq === seq) stepAmbientSleep();
          }, AMBIENT_MS);
        }
      }
    );
  }

  function enterAwakeWindow() {
    if (mode === "stopped") return;
    idleTimer = clearT(idleTimer);
    var seq = ++modeSeq;
    mode = "awake";
    startShakePoll();
    idleTimer = setTimeout(function() {
      if (mode === "awake" && modeSeq === seq) {
        stopShakePoll();
        bleSleep();
        stepAmbientSleep();
      }
    }, AWAKE_MS);
  }

  function samePin(a, b) {
    var na = (a === null || a === undefined) ? "" : String(a).trim().replace(/^[dD](?=\d+$)/, "");
    var nb = (b === null || b === undefined) ? "" : String(b).trim().replace(/^[dD](?=\d+$)/, "");
    return !!(na && nb && na === nb);
  }

  function enterBleMode() {
    if (mode === "stopped") return;
    modeSeq += 1;
    mode = "ble";
    if (bleSleeping) {
      bleSleeping = false;
      try { if (typeof NRF !== "undefined" && NRF.wake) NRF.wake(); } catch (e) {}
    }
    applyBleName();
    startLedAnim("ble", { duration: 5000 });
    ledHoldUntil = Date.now() + 4800;
    startShakePoll();
    touchBleIdle();
    enqueueRender({ screen: "idle", stage: 0, showLedProgress: 1, ledHue: "ocean" });
  }

  function touchBleIdle() {
    if (mode === "stopped" || mode !== "ble") return;
    idleTimer = clearT(idleTimer);
    idleTimer = setTimeout(function() {
      if (mode !== "ble") return;
      ledOff();
      stopShakePoll();
      try { if (bleConnected && typeof NRF !== "undefined" && NRF.disconnect) NRF.disconnect(); } catch (e) {}
      bleSleep();
      var st = loadState();
      st.ambientRemaining = ambCap();
      wJ("state.json", st);
      stepAmbientSleep();
    }, BLE_IDLE_MS);
  }

  function activateHostSession() {
    if (mode === "stopped") return;
    if (up && (Date.now() - up.lastAt > UPLOAD_STALE_MS)) abortUpload();
    if (mode !== "ble") {
      modeSeq += 1;
      mode = "ble";
      startShakePoll();
    }
    touchBleIdle();
  }

  function advancePose(withChase) {
    if (mode === "stopped") return;
    if (mode !== "ble") idleTimer = clearT(idleTimer);
    modeSeq += 1;
    if (mode !== "ble") mode = "awake";
    if (withChase) {
      startLedAnim("btn1", { duration: 1300 });
      ledHoldUntil = Date.now() + 1150;
    }
    var st = loadState();
    var gb = loadGuestbook();
    var total = gb.entries.length + (gb.archiveCount || 0);
    st.ambientRemaining = ambCap();
    var stage = (st.ambientPose + 1) % 3;
    st.ambientPose = stage;
    var job;
    if (total >= 2) {
      var pairNums = drawNextPair(st, gb);
      job = { screen: "pair", pairNums: pairNums, showLedProgress: withChase ? 1 : 0, ledHue: "ocean" };
    } else {
      var sNum = drawNextSingle(st, gb);
      if (sNum === null) wJ("state.json", st);
      job = { screen: "idle", stage: stage, quipIdx: stage, showLedProgress: withChase ? 1 : 0, ledHue: "ocean" };
      if (typeof sNum === "number") job.featuredNum = sNum;
    }
    enqueueRender(job);
    if (mode !== "ble") enterAwakeWindow();
    else touchBleIdle();
  }

  function onBtn1() { advancePose(true); }

  function onBtn1Long() {
    if (mode === "stopped") return;
    if (mode !== "ble") {
      idleTimer = clearT(idleTimer);
      mode = "awake";
    }
    modeSeq += 1;
    startLedAnim("btn1_long", { duration: 1600 });
    ledHoldUntil = Date.now() + 1450;
    enqueueRender({ screen: "leaderboard", showLedProgress: 1, ledHue: "btn1_long" });
    if (mode !== "ble") enterAwakeWindow();
    else touchBleIdle();
  }

  function onBtn2() { enterBleMode(); }

  function hwBtn1(e) {
    if (mode === "stopped") return;
    var hasState = !!(e && typeof e.state === "boolean");
    var pressed = hasState ? (e.state === btnPressedState) : true;
    if (pressed) {
      var now = Date.now();
      if (now - lastBtnMs < 250) return;
      lastBtnMs = now;
      btn1HoldTimer = clearT(btn1HoldTimer);
      if (!hasState) {
        btn1Down = false;
        btn1LongFired = false;
        diagLog("btn", "1");
        onBtn1();
        return;
      }
      btn1Down = true;
      btn1LongFired = false;
      btn1HoldTimer = setTimeout(function() {
        btn1HoldTimer = null;
        if (!btn1Down || mode === "stopped") return;
        btn1LongFired = true;
        diagLog("btn", "1L");
        onBtn1Long();
      }, 1000);
      return;
    }
    btn1HoldTimer = clearT(btn1HoldTimer);
    if (!btn1Down) {
      btn1LongFired = false;
      return;
    }
    var wasLong = btn1LongFired;
    btn1Down = false;
    btn1LongFired = false;
    if (!wasLong) {
      diagLog("btn", "1");
      onBtn1();
    }
  }

  function hwBtn2() {
    var now = Date.now();
    if (now - lastBtnMs < 250) return;
    lastBtnMs = now;
    diagLog("btn", "2");
    onBtn2();
  }

  function isNonNegInt(v) {
    return typeof v === "number" && isFinite(v) && Math.floor(v) === v && v >= 0;
  }

  function copyPairOpts(req, job) {
    if (req.qrTop !== undefined) job.qrTop = !!req.qrTop;
    if (isNonNegInt(req.fuguSlot)) job.fuguSlot = req.fuguSlot % 5;
    if (req.flipX !== undefined) job.flipX = !!req.flipX;
  }

  function rpc(req) {
    try {
      if (mode === "stopped") return;
      req = req || {};
      var id = req.id || 0;
      var op = req.op || "ping";
      if (op !== "led_fx") diagLog("rpc", op);
      activateHostSession();
      if (op === "ping" || op === "get_state") {
        var fresh = loadState();
        var freshGb = loadGuestbook();
        emit({
          ok: true, id: id,
          fw: (typeof process !== "undefined" && process.version) ? String(process.version) : "2v30",
          appVersion: "2.0.0",
          mode: mode,
          booted: booted,
          ledActive: ledActive,
          epaperBusy: !!(typeof Badge !== "undefined" && Badge.epaperBusy),
          renderCount: renderCount,
          pendingScreen: pendingJob ? pendingJob.screen : null,
          lastFault: lastFault,
          state: fresh,
          guestbookCount: freshGb.entries.length + (freshGb.archiveCount || 0),
          totalVisitors: freshGb.totalVisitors,
          guestbook: freshGb.entries.slice(0, RING_SIZE),
          hasSprites: S.read("fugu_sprites.bin", 0, 4) === "FGSP"
        });
        return;
      }
      if (op === "get_guestbook") {
        var gbPage = loadGuestbook();
        var off = isNonNegInt(req.offset) ? req.offset : 0;
        var lim = isNonNegInt(req.limit) ? Math.min(req.limit, 25) : 16;
        var hotLen = gbPage.entries.length;
        var totalCount = hotLen + (gbPage.archiveCount || 0);
        var out = off < hotLen ? gbPage.entries.slice(off, off + lim) : [];
        if (out.length < lim && (off + out.length) >= hotLen && gbPage.archiveCount > 0) {
          var arch = rJ("gb_archive.json");
          if (Array.isArray(arch)) {
            var archStart = Math.max(0, off - hotLen);
            var archSlice = arch.slice(archStart, archStart + (lim - out.length));
            for (var gi = 0; gi < archSlice.length; gi++) out.push(archSlice[gi]);
          }
        }
        emit({
          ok: true, id: id,
          entries: out,
          guestbookCount: totalCount,
          totalVisitors: gbPage.totalVisitors
        });
        return;
      }
      if (op === "set_pose") {
        var jobSpec = null;
        if (typeof req.screen === "string" && (req.screen === "idle" || req.screen === "pair" || req.screen === "puff" || req.screen === "sleep" || req.screen === "leaderboard")) {
          if (req.screen === "pair") {
            var stP = loadState(), gbP = loadGuestbook();
            jobSpec = { screen: "pair", pairNums: drawNextPair(stP, gbP), showLedProgress: 1, ledHue: "ocean" };
            copyPairOpts(req, jobSpec);
          } else if (req.screen === "leaderboard") {
            jobSpec = { screen: "leaderboard", showLedProgress: 1, ledHue: "btn1_long" };
          } else if (req.screen === "puff") {
            var stPf = loadState(), gbPf = loadGuestbook();
            var featPf = (isNonNegInt(req.featuredNum) && req.featuredNum >= 1) ? req.featuredNum : drawNextSingle(stPf, gbPf);
            jobSpec = { screen: "puff", showLedProgress: 1, ledHue: "puff" };
            if (typeof featPf === "number") jobSpec.featuredNum = featPf;
          } else {
            jobSpec = {
              screen: req.screen,
              stage: isNonNegInt(req.stage) ? (req.stage % 3) : 0,
              showLedProgress: req.screen !== "sleep" ? 1 : 0,
              ledHue: "ocean"
            };
            if (req.screen === "idle" && isNonNegInt(req.featuredNum) && req.featuredNum >= 1) {
              jobSpec.featuredNum = req.featuredNum;
            }
          }
        } else {
          var p = Number(req.pose || 0);
          if (p === 3) {
            var stP2 = loadState(), gbP2 = loadGuestbook();
            jobSpec = { screen: "pair", pairNums: drawNextPair(stP2, gbP2), showLedProgress: 1, ledHue: "ocean" };
            copyPairOpts(req, jobSpec);
          } else if (p === 4) {
            var stPf2 = loadState(), gbPf2 = loadGuestbook();
            var featPf2 = (isNonNegInt(req.featuredNum) && req.featuredNum >= 1) ? req.featuredNum : drawNextSingle(stPf2, gbPf2);
            jobSpec = { screen: "puff", showLedProgress: 1, ledHue: "puff" };
            if (typeof featPf2 === "number") jobSpec.featuredNum = featPf2;
          } else if (p === 5) {
            jobSpec = { screen: "sleep", showLedProgress: 0 };
          } else {
            jobSpec = { screen: "idle", stage: isNonNegInt(p) ? (p % 3) : 0, showLedProgress: 1, ledHue: "ocean" };
          }
        }
        modeSeq += 1;
        enqueueRender(jobSpec);
        emit({ ok: true, id: id, screen: jobSpec.screen, stage: jobSpec.stage || 0 });
        return;
      }
      if (op === "led_fx") {
        var fxKind = String(req.kind || req.fx || "ble");
        startLedAnim(fxKind, req);
        emit({ ok: true, id: id, kind: fxKind });
        return;
      }
      if (op === "record_score") {
        var stR = loadState();
        var promoted = lookupEntry(req.num, req.name, true);
        var entR = promoted.entry;
        if (req.game === "ttt") {
          var oc = req.outcome;
          if (oc === "fugu") { stR.fuguWins += 1; if (entR) entR.tttLosses = (entR.tttLosses || 0) + 1; }
          else if (oc === "human") { stR.humanWins += 1; if (entR) entR.tttWins = (entR.tttWins || 0) + 1; }
          else if (oc === "draw") { stR.draws += 1; if (entR) entR.tttDraws = (entR.tttDraws || 0) + 1; }
          if (isNonNegInt(req.fuguWins)) stR.fuguWins = req.fuguWins;
          if (isNonNegInt(req.humanWins)) stR.humanWins = req.humanWins;
          if (isNonNegInt(req.draws)) stR.draws = req.draws;
        } else if (req.game === "dont-puff") {
          var pr = Number(req.pearls || 0);
          if (isNonNegInt(pr) && pr <= 20) {
            if (entR) entR.bestPearls = Math.max(entR.bestPearls || 0, pr);
            if (pr >= stR.bestPearls) {
              stR.bestPearls = pr;
              var hn = entR ? entR.name : (typeof req.name === "string" ? req.name : req.bestHolder);
              if (typeof hn === "string" && hn) {
                stR.bestHolder = hn.replace(/[^\x20-\x7e]/g, "").slice(0, 14) || stR.bestHolder;
              }
            }
          }
        }
        wJ("state.json", stR);
        if (entR) wJ("guestbook.json", promoted.gb);
        emit({ ok: true, id: id, state: stR, entry: entR || null, promoted: promoted.promoted });
        return;
      }
      if (op === "show_guest") {
        var gbS = loadGuestbook();
        if (req.random) {
          var stS = loadState();
          var rPair = drawNextPair(stS, gbS);
          modeSeq += 1;
          var rJob = rPair.length >= 2
            ? { screen: "pair", pairNums: rPair, showLedProgress: 1, ledHue: "ocean" }
            : { screen: "idle", stage: 0, showLedProgress: 1, ledHue: "ocean" };
          if (rJob.screen === "pair") copyPairOpts(req, rJob);
          enqueueRender(rJob);
          emit({ ok: true, id: id, screen: rJob.screen, nums: rPair });
          return;
        }
        var gNum = isNonNegInt(req.num) ? req.num : 0;
        var promS = lookupEntry(gNum, req.name, true);
        if (!promS.entry) {
          emit({ ok: false, id: id, error: "guest not found" });
          return;
        }
        modeSeq += 1;
        if (req.screen === "pair" || isNonNegInt(req.num2)) {
          var numsP = [promS.entry.num];
          if (isNonNegInt(req.num2) && req.num2 !== promS.entry.num) numsP.push(req.num2);
          var sgJob = { screen: "pair", pairNums: numsP, showLedProgress: 1, ledHue: "ocean" };
          copyPairOpts(req, sgJob);
          enqueueRender(sgJob);
          emit({ ok: true, id: id, screen: "pair", nums: numsP });
        } else {
          enqueueRender({ screen: "idle", stage: isNonNegInt(req.stage) ? (req.stage % 3) : 0, featuredNum: promS.entry.num, showLedProgress: 1, ledHue: "ocean" });
          emit({ ok: true, id: id, screen: "idle", num: promS.entry.num });
        }
        return;
      }
      if (op === "del_guest") {
        var delNum = req.num;
        if (!isNonNegInt(delNum) || delNum < 1) {
          emit({ ok: false, id: id, error: "invalid guest num" });
          return;
        }
        var gbD = loadGuestbook();
        var archD = gbD.archiveCount > 0 ? rJ("gb_archive.json") : null;
        if (!Array.isArray(archD)) archD = [];
        var removed = null;
        var hIdx = findIdxByKey(gbD.entries, delNum, "");
        if (hIdx >= 0) {
          removed = gbD.entries.splice(hIdx, 1)[0];
          while (gbD.entries.length < RING_SIZE && archD.length > 0) {
            gbD.entries.push(archD.shift());
          }
        } else if (archD.length > 0) {
          var aIdx = findIdxByKey(archD, delNum, "");
          if (aIdx >= 0) removed = archD.splice(aIdx, 1)[0];
        }
        if (!removed) {
          emit({ ok: false, id: id, error: "guest not found" });
          return;
        }
        gbD.archiveCount = archD.length;
        if (archD.length) wJ("gb_archive.json", archD);
        else S.erase("gb_archive.json");
        if (req.restoreTotal && removed.num === gbD.totalVisitors) {
          gbD.totalVisitors = Math.max(0, gbD.totalVisitors - 1);
          if (typeof removed.slot === "number" && removed.slot >= 0 && ((removed.slot + 1) % PHOTO_POOL) === (gbD.head % PHOTO_POOL)) {
            gbD.head = removed.slot;
          }
        }
        var erasedSlot = false;
        if (typeof removed.slot === "number" && removed.slot >= 0) {
          var slotUsed = false;
          for (var si = 0; si < gbD.entries.length; si++) {
            if (gbD.entries[si] && gbD.entries[si].slot === removed.slot) { slotUsed = true; break; }
          }
          if (!slotUsed) {
            for (var sa = 0; sa < archD.length; sa++) {
              if (archD[sa] && archD[sa].slot === removed.slot) { slotUsed = true; break; }
            }
          }
          if (!slotUsed) { S.erase("p_" + removed.slot + ".img"); erasedSlot = true; }
        }
        var stD = loadState();
        stD.pairDeck = stD.pairDeck.filter(function(x) { return x !== delNum; });
        stD.lastPair = stD.lastPair.filter(function(x) { return x !== delNum; });
        stD.singleDeck = stD.singleDeck.filter(function(x) { return x !== delNum; });
        if (stD.lastSingle === delNum) stD.lastSingle = null;
        wJ("state.json", stD);
        wJ("guestbook.json", gbD);
        if (req.restoreTotal && erasedSlot && typeof S.compact === "function") {
          if (renderBusy || (typeof Badge !== "undefined" && Badge.epaperBusy)) {
            diagLog("compact_skip", "busy");
          } else {
            try { S.compact(); } catch (ce) { recordFault("compact_err", ce); }
          }
        }
        var gbCountD = gbD.entries.length + (gbD.archiveCount || 0);
        if (!req.skipRender) {
          modeSeq += 1;
          if (gbCountD >= 2) {
            enqueueRender({ screen: "pair", pairNums: drawNextPair(stD, gbD), showLedProgress: 1, ledHue: "ocean" });
          } else {
            enqueueRender({ screen: "idle", stage: stD.ambientPose % 3, showLedProgress: 1, ledHue: "ocean" });
          }
        }
        emit({
          ok: true,
          id: id,
          deletedNum: delNum,
          guestbookCount: gbCountD,
          totalVisitors: gbD.totalVisitors,
          guestbook: gbD.entries.slice(0, RING_SIZE)
        });
        return;
      }
      if (op === "wr_abort") {
        abortUpload();
        emit({ ok: true, id: id });
        return;
      }
      if (op === "wr_start") {
        var sz = Number(req.size || 0);
        if (!isNonNegInt(sz) || sz > MAX_UPLOAD) {
          emit({ ok: false, id: id, error: "invalid upload size" });
          return;
        }
        if (sz !== MAX_UPLOAD) {
          emit({ ok: false, id: id, error: "invalid porthole size" });
          return;
        }
        var isEphemeral = !!req.ephemeral;
        var gbDir = loadGuestbook();
        var dSlot = -1;
        var reusedSlot = false;
        var minFree = MAX_UPLOAD + 24576;
        if (isEphemeral) {
          if (gbDir.entries.length + (gbDir.archiveCount || 0) >= MAX_ENTRIES) {
            gbDir = null;
            emit({ ok: false, id: id, error: "no_free_ephemeral_slot" });
            return;
          }
          var eUsed = {};
          var eActive = 0;
          function markEphSlot(sl) {
            if (typeof sl === "number" && sl >= 0 && sl < PHOTO_POOL && !eUsed[sl]) {
              eUsed[sl] = true;
              eActive += 1;
            }
          }
          for (var ehi = 0; ehi < gbDir.entries.length; ehi++) markEphSlot(gbDir.entries[ehi] && gbDir.entries[ehi].slot);
          if (gbDir.archiveCount > 0) {
            var eArch = rJ("gb_archive.json");
            if (Array.isArray(eArch)) {
              for (var eai = 0; eai < eArch.length; eai++) markEphSlot(eArch[eai] && eArch[eai].slot);
            }
            eArch = null;
          }
          if (eActive >= RING_SIZE) {
            gbDir = null;
            emit({ ok: false, id: id, error: "no_free_ephemeral_slot" });
            return;
          }
          var eHead = ((gbDir.head || 0) % PHOTO_POOL + PHOTO_POOL) % PHOTO_POOL;
          for (var esi = 0; esi < PHOTO_POOL; esi++) {
            var eCand = (eHead + esi) % PHOTO_POOL;
            if (!eUsed[eCand] && S.read("p_" + eCand + ".img", 0, 1) === undefined) {
              dSlot = eCand;
              break;
            }
          }
          if (dSlot < 0) {
            for (var es2 = 0; es2 < PHOTO_POOL; es2++) {
              var eCand2 = (eHead + es2) % PHOTO_POOL;
              if (!eUsed[eCand2]) {
                dSlot = eCand2;
                break;
              }
            }
          }
          if (dSlot < 0) {
            gbDir = null;
            emit({ ok: false, id: id, error: "no_free_ephemeral_slot" });
            return;
          }
          if (typeof S.getFree === "function" && S.getFree() < minFree) {
            if (typeof S.compact === "function") try { S.compact(); } catch (ce0) {}
            if (S.getFree() < minFree) {
              gbDir = null;
              emit({ ok: false, id: id, error: "no_free_ephemeral_slot" });
              return;
            }
          }
        }
        abortUpload();
        if (renderBusy && typeof Badge !== "undefined" && typeof Badge._abortSlice === "function" && Badge._abortSlice()) {
          renderTok += 1;
          renderBusy = false;
          renderStartedAt = 0;
          curRenderScreen = null;
          curSnap = null;
          pendingJob = null;
          runGc();
        }
        if (!isEphemeral && isNonNegInt(req.editNum) && req.editNum >= 1) {
          var existingEdit = lookupEntry(req.editNum, null, false).entry;
          if (existingEdit && typeof existingEdit.slot === "number" && existingEdit.slot >= 0) {
            dSlot = existingEdit.slot;
            reusedSlot = true;
          }
        }
        var dirDirty = false;
        if (!reusedSlot && !isEphemeral) {
          var used = {};
          var activePhotos = 0;
          function markSlot(sl) {
            if (typeof sl === "number" && sl >= 0 && sl < PHOTO_POOL && !used[sl]) {
              used[sl] = true;
              activePhotos += 1;
            }
          }
          for (var hi = 0; hi < gbDir.entries.length; hi++) markSlot(gbDir.entries[hi] && gbDir.entries[hi].slot);
          if (gbDir.archiveCount > 0) {
            var archPre = rJ("gb_archive.json");
            if (Array.isArray(archPre)) {
              for (var ai = 0; ai < archPre.length; ai++) markSlot(archPre[ai] && archPre[ai].slot);
            }
            archPre = null;
          }
          for (var fs = 0; fs < PHOTO_POOL; fs++) {
            if (!used[fs] && S.read("p_" + fs + ".img", 0, 1) !== undefined) {
              try { S.erase("p_" + fs + ".img"); } catch (oe) {}
            }
          }
          while (activePhotos >= RING_SIZE) {
            var capEv = freeOldestPhoto(gbDir, -1);
            if (!capEv) break;
            if (capEv.kind === 1) dirDirty = true;
            activePhotos -= 1;
          }
          var usedNow = {};
          for (var ui = 0; ui < gbDir.entries.length; ui++) {
            if (gbDir.entries[ui] && typeof gbDir.entries[ui].slot === "number" && gbDir.entries[ui].slot >= 0) {
              usedNow[gbDir.entries[ui].slot] = true;
            }
          }
          if (gbDir.archiveCount > 0) {
            var archNow = rJ("gb_archive.json");
            if (Array.isArray(archNow)) {
              for (var ua = 0; ua < archNow.length; ua++) {
                if (archNow[ua] && typeof archNow[ua].slot === "number" && archNow[ua].slot >= 0) {
                  usedNow[archNow[ua].slot] = true;
                }
              }
            }
            archNow = null;
          }
          var headStart = ((gbDir.head || 0) % PHOTO_POOL + PHOTO_POOL) % PHOTO_POOL;
          for (var stIdx = 0; stIdx < PHOTO_POOL; stIdx++) {
            var cand = (headStart + stIdx) % PHOTO_POOL;
            if (!usedNow[cand] && S.read("p_" + cand + ".img", 0, 1) === undefined) {
              dSlot = cand;
              break;
            }
          }
          if (dSlot < 0) {
            dSlot = headStart;
            evictSlotOwners(gbDir, dSlot);
            dirDirty = true;
          }
          if (dirDirty) wJ("guestbook.json", gbDir);
        }
        var dName = "p_" + dSlot + ".img";
        if (!reusedSlot) S.erase(dName);
        if (!isEphemeral && typeof S.getFree === "function" && S.getFree() < minFree) {
          if (typeof S.compact === "function") try { S.compact(); } catch (ce) {}
          var freeAfter = S.getFree();
          if (freeAfter < minFree) {
            var needed = minFree - freeAfter;
            var freed = 0;
            var evDirty = false;
            while (freed < needed) {
              var ev = freeOldestPhoto(gbDir, reusedSlot ? dSlot : -1);
              if (!ev) break;
              if (ev.kind === 1) evDirty = true;
              freed += ev.bytes;
            }
            if (evDirty) wJ("guestbook.json", gbDir);
            if (typeof S.compact === "function") try { S.compact(); } catch (ce2) {}
          }
        }
        gbDir = null;
        up = { name: dName, slot: dSlot, reusedSlot: reusedSlot, ephemeral: isEphemeral, direct: 1, size: sz, written: 0, lastAt: Date.now() };
        G.__FUGU_UPLOADING__ = 1;
        scheduleUpTimer();
        setUploadLeds(0, sz);
        emit({ ok: true, id: id, ready: true, slot: dSlot });
        return;
      }
      if (op === "fin_porthole") {
        upTimer = clearT(upTimer);
        delete G.__FUGU_UPLOADING__;
        var sticker = null;
        if (req.sticker !== null && req.sticker !== undefined && req.sticker !== "") {
          if (typeof req.sticker !== "string" || !Object.prototype.hasOwnProperty.call(STICKER_IDX, req.sticker)) {
            emit({ ok: false, id: id, error: "invalid sticker" });
            return;
          }
          sticker = req.sticker;
        }
        var isEdit = isNonNegInt(req.editNum) && req.editNum >= 1;
        var editMatch = isEdit ? lookupEntry(req.editNum, null, true) : { gb: null, entry: null };
        var editEnt = editMatch.entry;
        var slot = null;
        var rawLen = 0;
        var reusedSlot = false;
        var upEphemeral = !!(up && up.ephemeral) || !!req.ephemeral;
        if (!sticker) {
          if (req.keepPhoto && editEnt && typeof editEnt.slot === "number" && editEnt.slot >= 0 && inspectPhotoFile("p_" + editEnt.slot + ".img")) {
            slot = editEnt.slot;
            reusedSlot = true;
            rawLen = 0;
            up = null;
            delete G.__FUGU_UPLOADING__;
            flushLogRing(false);
          } else {
            var hadUp = !!up;
            var wroteBytes = up ? up.written : 0;
            slot = (up && typeof up.slot === "number") ? up.slot : (((loadGuestbook().head || 0) % PHOTO_POOL + PHOTO_POOL) % PHOTO_POOL);
            reusedSlot = !!(up && up.reusedSlot);
            var pName = "p_" + slot + ".img";
            var pInfo = inspectPhotoFile(pName);
            var upOk = !!(up && up.written === MAX_UPLOAD && pInfo && pInfo.dim === 352);
            up = null;
            delete G.__FUGU_UPLOADING__;
            flushLogRing(false);
            if (!upOk) {
              if (hadUp && (!reusedSlot || wroteBytes > 0)) S.erase(pName);
              ledOff();
              emit({ ok: false, id: id, error: "invalid porthole payload" });
              return;
            }
            rawLen = MAX_UPLOAD;
          }
        } else {
          up = null;
          delete G.__FUGU_UPLOADING__;
          flushLogRing(false);
        }

        var cleanNote = (req.note === undefined || req.note === null) ? "Hello Reef!" : String(req.note).slice(0, 40);
        var cleanName = String(req.name || "Guest").slice(0, 14);
        var gb = editEnt ? editMatch.gb : loadGuestbook();

        if (!sticker && !reusedSlot) {
          evictSlotOwners(gb, slot);
          gb.head = (slot + 1) % PHOTO_POOL;
        }

        var resultNum = 0;
        if (editEnt) {
          if (sticker && typeof editEnt.slot === "number" && editEnt.slot >= 0) {
            S.erase("p_" + editEnt.slot + ".img");
          } else if (!sticker && !reusedSlot && typeof editEnt.slot === "number" && editEnt.slot >= 0 && editEnt.slot !== slot) {
            S.erase("p_" + editEnt.slot + ".img");
          }
          editEnt.name = cleanName;
          editEnt.note = cleanNote;
          editEnt.slot = sticker ? null : slot;
          if (sticker) {
            editEnt.sticker = sticker;
            delete editEnt.evicted;
          } else {
            delete editEnt.sticker;
            delete editEnt.evicted;
          }
          resultNum = editEnt.num;
        } else {
          gb.totalVisitors += 1;
          var entry = {
            num: gb.totalVisitors,
            name: cleanName,
            note: cleanNote,
            slot: sticker ? null : slot
          };
          if (sticker) entry.sticker = sticker;
          gb.entries.unshift(entry);
          if (gb.entries.length > RING_SIZE) {
            var overflow = gb.entries.splice(RING_SIZE);
            var arch = rJ("gb_archive.json");
            if (!Array.isArray(arch)) arch = [];
            for (var oi = overflow.length - 1; oi >= 0; oi--) {
              arch.unshift(overflow[oi]);
            }
            overflow = null;
            if (!upEphemeral) {
              while (arch.length > MAX_ENTRIES - RING_SIZE) {
                var dropped = arch.pop();
                if (dropped && typeof dropped.slot === "number" && dropped.slot >= 0) {
                  S.erase("p_" + dropped.slot + ".img");
                }
              }
            }
            gb.archiveCount = arch.length;
            if (arch.length) wJ("gb_archive.json", arch);
            else S.erase("gb_archive.json");
            arch = null;
          }
          resultNum = gb.totalVisitors;
        }
        wJ("guestbook.json", gb);
        var totalAfter = gb.entries.length + (gb.archiveCount || 0);
        modeSeq += 1;
        if (totalAfter >= 2) {
          var pNums = [resultNum];
          for (var pi = 0; pi < gb.entries.length; pi++) {
            if (gb.entries[pi] && gb.entries[pi].num !== resultNum) { pNums.push(gb.entries[pi].num); break; }
          }
          enqueueRender({ screen: "pair", pairNums: pNums, showLedProgress: 1, ledHue: "ocean" });
        } else {
          enqueueRender({ screen: "idle", stage: 0, featuredNum: resultNum, showLedProgress: 1, ledHue: "ocean" });
        }
        emit({
          ok: true, id: id,
          slot: sticker ? null : slot,
          sticker: sticker,
          num: resultNum,
          bytes: rawLen,
          guestbookCount: totalAfter,
          totalVisitors: gb.totalVisitors,
          guestbook: gb.entries.slice(0, RING_SIZE)
        });
        return;
      }
      emit({ ok: false, id: id, error: "unknown op " + op });
    } catch (err) {
      recordFault("rpc_err", err);
      emit({ ok: false, id: req && req.id ? req.id : 0, error: String(err) });
    }
  }

  function wr(offset, b64, expectedLen, expectedCrc) {
    try {
      if (mode === "stopped" || !up) {
        print("\nNAK:" + offset + ":no_up");
        diagLog("wr_nak", offset + ":no_up");
        return;
      }
      if (Date.now() - up.lastAt > UPLOAD_STALE_MS) {
        abortUpload();
        print("\nNAK:" + offset + ":stale");
        diagLog("wr_nak", offset + ":stale");
        return;
      }
      up.lastAt = Date.now();
      if (offset === 0 || (offset & 4095) === 0) activateHostSession();
      if (!isNonNegInt(offset)) {
        print("\nNAK:" + offset + ":bad_off");
        diagLog("wr_nak", offset + ":bad_off");
        return;
      }
      if (typeof expectedLen === "number" && offset + expectedLen === up.written) {
        print("\nACK:" + up.written);
        return;
      }
      if (offset !== up.written) {
        print("\nNAK:" + offset + ":seq");
        diagLog("wr_nak", offset + ":seq");
        return;
      }
      var d = E.toUint8Array(atob(String(b64 || "")));
      if (typeof expectedLen === "number" && d.length !== expectedLen) {
        print("\nNAK:" + offset + ":len_" + d.length);
        diagLog("wr_nak", offset + ":len_" + d.length);
        return;
      }
      if (typeof expectedCrc === "number" && typeof E.CRC32 === "function" && E.CRC32(d) !== expectedCrc) {
        print("\nNAK:" + offset + ":crc");
        diagLog("wr_nak", offset + ":crc");
        return;
      }
      var endOff = offset + d.length;
      var limit = Math.min(up.size, MAX_UPLOAD);
      if (endOff > limit) {
        print("\nNAK:" + offset + ":over");
        diagLog("wr_nak", offset + ":over");
        return;
      }
      var ok = offset === 0
        ? S.write(up.name, d, 0, up.size)
        : S.write(up.name, d, offset);
      if (!ok && offset === 0) {
        if (typeof S.compact === "function") try { S.compact(); } catch (ce) {}
        ok = S.write(up.name, d, 0, up.size);
      }
      if (!ok) {
        print("\nNAK:" + offset + ":write_false");
        diagLog("wr_nak", offset + ":write_false");
        return;
      }
      up.written = endOff;
      up.lastAt = Date.now();
      if (offset === 0 || endOff >= limit || (endOff % 768) < d.length) setUploadLeds(endOff, limit);
      print("\nACK:" + endOff);
    } catch (we) {
      recordFault("wr_err", we);
      print("\nNAK:" + offset + ":ex");
    }
  }

  function teardown() {
    var wasBle = bleConnected;
    mode = "stopped";
    modeSeq += 1;
    pendingJob = null;
    curSnap = null;
    upTimer = clearT(upTimer);
    if (up) abortUpload();
    delete G.__FUGU_UPLOADING__;
    flushLogRing(false);
    ledOff();
    idleTimer = clearT(idleTimer);
    renderRetryTimer = clearT(renderRetryTimer);
    btn1HoldTimer = clearT(btn1HoldTimer);
    btn1Down = false;
    btn1LongFired = false;
    stopShakePoll();
    G.__FUGU_RELOAD_SLEEP__ = bleSleeping;
    for (var i = 0; i < watchIds.length; i++) {
      try { if (typeof clearWatch === "function" && watchIds[i] !== undefined) clearWatch(watchIds[i]); } catch (e) {}
    }
    watchIds = [];
    try {
      if (typeof NRF !== "undefined" && NRF.removeListener) {
        if (onNrfConnect) NRF.removeListener("connect", onNrfConnect);
        if (onNrfDisconnect) NRF.removeListener("disconnect", onNrfDisconnect);
      }
    } catch (e) {}
    onNrfConnect = null;
    onNrfDisconnect = null;
    return wasBle;
  }

  function start() {
    var board = (typeof process !== "undefined" && process.env && process.env.BOARD) ? String(process.env.BOARD) : "";
    btnPressedState = (board === "EPAPER_BADGE");
    var btnEdge = btnPressedState ? "rising" : "falling";
    var bootBtn = G.__FUGU_BOOT_BTN__ || 0;
    delete G.__FUGU_BOOT_BTN__;
    applyBleName();
    try {
      if (board !== "EPAPER_BADGE" && typeof pinMode === "function") {
        try {
          if (PIN_BTN1 !== undefined) pinMode(PIN_BTN1, "input_pullup");
          if (PIN_BTN2 !== undefined) pinMode(PIN_BTN2, "input_pullup");
        } catch (e) {}
      }
      var btnDb = btnPressedState ? 20 : 5;
      if (PIN_BTN1 !== undefined && typeof setWatch === "function") {
        watchIds.push(setWatch(hwBtn1, PIN_BTN1, { repeat: true, edge: "both", debounce: btnDb }));
      }
      if (PIN_BTN2 !== undefined && typeof setWatch === "function") {
        watchIds.push(setWatch(hwBtn2, PIN_BTN2, { repeat: true, edge: btnEdge, debounce: btnDb }));
      }
      if (typeof NRF !== "undefined" && NRF.on) {
        onNrfConnect = function() { bleConnected = true; activateHostSession(); };
        onNrfDisconnect = function() { bleConnected = false; abortUpload(); };
        NRF.on("connect", onNrfConnect);
        NRF.on("disconnect", onNrfDisconnect);
      }
    } catch (e) {}

    if (wasReloaded || bleConnected) {
      diagLog("boot", "reload:" + board);
      enterBleMode();
    } else if (bootBtn === 1) {
      diagLog("boot", "btn1:" + board);
      bleSleep();
      advancePose(true);
    } else if (bootBtn === 2) {
      diagLog("boot", "btn2:" + board);
      enterBleMode();
    } else {
      var cause = "", pin = null;
      try {
        if (typeof ESP32 !== "undefined" && ESP32.getWakeupCause) cause = ESP32.getWakeupCause();
        if (typeof ESP32 !== "undefined" && ESP32.getWakeupPin) pin = ESP32.getWakeupPin();
      } catch (e) {}
      diagLog("boot", "c=" + cause + " p=" + pin + " b=" + board);

      if (cause === "ext1" || cause === 3 || cause === 7 || cause === "gpio") {
        if (PIN_BTN2 !== undefined && samePin(pin, PIN_BTN2)) {
          enterBleMode();
        } else {
          bleSleep();
          advancePose(true);
        }
      } else if (cause === "timer" || cause === 4) {
        bleSleep();
        stepAmbientSleep();
      } else {
        enterBleMode();
      }
    }
    booted = true;
  }

  function fx(kind, opts) {
    if (mode === "stopped") return;
    activateHostSession();
    startLedAnim(kind, opts);
  }

  G.FUGU = {
    rpc: rpc,
    wr: wr,
    fx: fx,
    start: start,
    onBtn1: onBtn1,
    onBtn1Long: onBtn1Long,
    onBtn2: onBtn2,
    lightCue: lightCue,
    ledOff: ledOff,
    stepAmbientSleep: stepAmbientSleep,
    enqueueRender: enqueueRender,
    verNum: verNum,
    supportsTimedSleep: supportsTimedSleep,
    samePin: samePin,
    _teardown: teardown,
    _touch: activateHostSession,
    d: function(id) { emit(G.FUGU._diag(id)); },
    s: function(id) { emit({ ok: true, id: id, hasFugu: true, status: G.FUGU._status(), errFlags: (typeof E !== "undefined" && E.getErrorFlags) ? E.getErrorFlags() : [] }); },
    _diag: function(id) {
      runGc();
      activateHostSession();
      flushLogRing(false);
      ensureFlog();
      var free = null, files = null, mem = null, cause = "", pin = null, errFlags = [];
      try { if (typeof E !== "undefined" && E.getErrorFlags) errFlags = E.getErrorFlags(); } catch (e) {}
      try {
        if (S.getFree) free = S.getFree();
        if (S.list) files = S.list();
      } catch (e) {}
      try { if (typeof process !== "undefined" && process.memory) mem = process.memory(); } catch (e) {}
      try {
        if (typeof ESP32 !== "undefined") {
          if (ESP32.getWakeupCause) cause = ESP32.getWakeupCause();
          if (ESP32.getWakeupPin) pin = ESP32.getWakeupPin();
        }
      } catch (e) {}
      return {
        ok: true,
        id: id,
        fw: (typeof process !== "undefined" && process.version) ? String(process.version) : "",
        board: (typeof process !== "undefined" && process.env && process.env.BOARD) ? String(process.env.BOARD) : "",
        mem: mem,
        free: free,
        files: files,
        cause: cause,
        pin: pin,
        hasBadge: typeof Badge !== "undefined",
        hasPolyfill: !!(typeof Badge !== "undefined" && Badge._fuguPolyfill),
        hasFugu: true,
        flogBank: flogBank,
        flogOff: flogOff,
        status: G.FUGU._status(),
        ring: Array.isArray(G.__FUGU_DIAG__) ? G.__FUGU_DIAG__.slice(-6) : null,
        errFlags: errFlags
      };
    },
    _status: function() {
      var bt = (typeof Badge !== "undefined" && Badge._timing) ? Badge._timing : null;
      return {
        mode: mode,
        booted: booted,
        ledActive: ledActive,
        epaperBusy: !!(typeof Badge !== "undefined" && Badge.epaperBusy),
        renderBusy: renderBusy,
        renderCount: renderCount,
        slicesDrawn: slicesDrawn,
        pendingScreen: pendingJob ? pendingJob.screen : null,
        lastFault: lastFault,
        bleConnected: bleConnected,
        idleTimerActive: !!idleTimer,
        fw: (typeof process !== "undefined" && process.version) ? String(process.version) : "",
        board: (typeof process !== "undefined" && process.env && process.env.BOARD) ? String(process.env.BOARD) : "",
        curRender: renderBusy ? {
          screen: curRenderScreen,
          elapsedMs: renderStartedAt ? Math.round(Math.max(0, Date.now() - renderStartedAt)) : 0,
          slicesDone: bt ? (bt.slicesDone || 0) : slicesDrawn,
          slicesTotal: bt ? (bt.slicesTotal || 40) : 10,
          phase: bt ? (bt.phase || "") : "",
          maxSliceMs: bt ? Math.round(bt.maxSliceMs || 0) : 0,
          curRdMs: curSnap ? Math.round(curSnap._rdMs || 0) : 0,
          curBlMs: curSnap ? Math.round(curSnap._blMs || 0) : 0
        } : null,
        lastRender: lastRender
      };
    }
  };

  if (!G.__FUGU_NO_AUTOSTART__) start();
})(global);
