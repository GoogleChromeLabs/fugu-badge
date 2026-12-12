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

/* Espruino EPAPER_BADGE driver shim (.boot0) for generic ESP32C3 boards */
(function(G) {
  if (G.Badge && G.Badge._fuguPolyfill && typeof G.Badge._teardown === "function") {
    try { G.Badge._teardown(); } catch (e) {}
  } else if (G.Badge && !G.Badge._fuguPolyfill) {
    return;
  }
  try { if (typeof clearWatch === "function") clearWatch(); } catch (e) {}
  try { if (typeof pinMode === "function" && typeof D0 !== "undefined") pinMode(D0, "input"); } catch (e) {}
  G.BTN1 = D3; G.BTN2 = D2; G.LED_EN = D4; G.LED_DATA = D20;
  var CS = D10, DC = D21, RST = D1, BUSY = D0, LED_EN = D4, LED_DATA = D20;
  try { LED_EN.write(0); } catch (e) {}
  var busyTimer = null, pollTimer = null, delayTimer = null, sliceWd = null, activeRej = null, gen = 0, inSlices = false, busyAt = 0;
  var i2c = null, kxReady = false;
  try {
    if (typeof I2C === "function" && typeof D5 !== "undefined" && typeof D6 !== "undefined") {
      i2c = new I2C();
      i2c.setup({ sda: D5, scl: D6 });
    }
  } catch (e) { i2c = null; }
  function i2cRead(addr, reg, len) {
    if (reg !== null) i2c.writeTo(addr, reg);
    if (typeof i2c.readFrom === "function") return i2c.readFrom(addr, len);
    if (typeof i2c.readReg === "function") return i2c.readReg(addr, reg === null ? 0x71 : reg, len);
    throw new Error("I2C read unavailable");
  }
  SPI1.setup({ baud: 4000000, sck: D7, mosi: D8 });
  try {
    if (typeof pinMode === "function") {
      pinMode(D3, "input_pullup");
      pinMode(D2, "input_pullup");
    }
  } catch (e) {}
  (function detectBootBtn() {
    if (G.__FUGU_BOOT_BTN__ === 1 || G.__FUGU_BOOT_BTN__ === 2) return;
    var btn = 0;
    try {
      var cause = (typeof ESP32 !== "undefined" && ESP32.getWakeupCause) ? ESP32.getWakeupCause() : 0;
      if (cause !== "timer" && cause !== 4) {
        if (typeof peek32 === "function") {
          try {
            var gpioSt = peek32(0x60008110) & 0x3F;
            if (gpioSt & 4) btn = 2;
            else if (gpioSt & 8) btn = 1;
          } catch (pe) {}
        }
        if (!btn && typeof ESP32 !== "undefined" && ESP32.getWakeupPin) {
          var wp = ESP32.getWakeupPin();
          if (wp === D2 || wp === 2 || wp === "D2" || wp === "2") btn = 2;
          else if (wp === D3 || wp === 3 || wp === "D3" || wp === "3") btn = 1;
        }
        if (!btn && typeof D2 !== "undefined" && D2.read && !D2.read()) btn = 2;
        else if (!btn && typeof D3 !== "undefined" && D3.read && !D3.read()) btn = 1;
      }
    } catch (e) {}
    G.__FUGU_BOOT_BTN__ = btn;
  })();
  CS.set(); DC.set(); RST.set(); BUSY.read();
  function eC(c) { CS.reset(); DC.reset(); SPI1.write(c); CS.set(); }
  function eD(d) {
    var ts = Date.now();
    CS.reset(); DC.set();
    if (d && d.byteLength > 2400) {
      var b = d.buffer || d, o0 = d.byteOffset || 0, n = d.byteLength;
      for (var o = 0; o < n; o += 2400) {
        SPI1.write(new Uint8Array(b, o0 + o, Math.min(2400, n - o)));
      }
    } else {
      SPI1.write(d);
    }
    CS.set();
    if (B && B._timing) B._timing.spiMs += Date.now() - ts;
  }
  function checkGen(gId) {
    if (gId !== gen) throw new Error("ePaper torn down");
  }
  function clearWaitTimers(abortErr) {
    if (busyTimer) { clearTimeout(busyTimer); busyTimer = null; }
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    if (delayTimer) { clearTimeout(delayTimer); delayTimer = null; }
    if (sliceWd) { clearTimeout(sliceWd); sliceWd = null; }
    if (abortErr && activeRej) {
      var r = activeRej; activeRej = null;
      r(abortErr);
    } else if (!abortErr) {
      activeRej = null;
    }
  }
  function delay(ms, gId) {
    if (gId !== gen) return Promise.reject(new Error("ePaper torn down"));
    if (delayTimer) { clearTimeout(delayTimer); delayTimer = null; }
    return new Promise(function(res, rej) {
      activeRej = rej;
      delayTimer = setTimeout(function() {
        delayTimer = null;
        if (activeRej === rej) activeRej = null;
        if (gId !== gen) { rej(new Error("ePaper torn down")); return; }
        res();
      }, ms);
    });
  }
  function epdWait(gId) {
    if (gId !== gen) return Promise.reject(new Error("ePaper torn down"));
    clearWaitTimers();
    return new Promise(function(res, rej) {
      var done = false;
      activeRej = function(err) {
        if (done) return;
        done = true;
        rej(err);
      };
      busyTimer = setTimeout(function() {
        if (done) return;
        done = true; clearWaitTimers();
        rej(new Error("ePaper BUSY timeout"));
      }, 25000);
      function poll() {
        if (done) return;
        if (gId !== gen) { done = true; clearWaitTimers(); rej(new Error("ePaper torn down")); return; }
        if (BUSY.read()) { done = true; clearWaitTimers(); res(); }
        else { pollTimer = setTimeout(poll, 25); }
      }
      poll();
    });
  }
  function epdInit(gId) {
    return delay(20, gId).then(function() { checkGen(gId); RST.reset(); return delay(10, gId); })
      .then(function() { checkGen(gId); RST.set(); return delay(10, gId); })
      .then(function() { return epdWait(gId); })
      .then(function() {
        checkGen(gId);
        eC(0x00); eD(new Uint8Array([0x2B, 0x29]));
        eC(0x06); eD(new Uint8Array([0x0F, 0x8B, 0x93, 0xC1]));
        eC(0x50); eD(0x37); eC(0x30); eD(0x08);
        eC(0x61); eD(new Uint8Array([3, 32, 2, 168]));
        eC(0x62); eD(new Uint8Array([0x76, 0x76, 0x76, 0x5A, 0x9D, 0x8A, 0x76, 0x62]));
        eC(0x65); eD(new Uint8Array([0, 0, 0, 0]));
        eC(0xE0); eD(0x10); eC(0xE7); eD(0xA4); eC(0xE9); eD(0x01);
        eC(0xEF); eD(0x01); eC(0xF6); eD(0x20); eC(0xEF); eD(0x00);
        eC(0xE0); eD(0x12); eC(0xE6); eD(92); eC(0xA5); eD(0x00);
        return epdWait(gId);
      }).then(function() { checkGen(gId); eC(0x04); return epdWait(gId); });
  }
  function epdUpdate(gId) { checkGen(gId); eC(0x12); eD(0x00); return epdWait(gId); }
  function epdSleep(gId) {
    checkGen(gId);
    eC(0x02); eD(0x00);
    return epdWait(gId).then(function() { checkGen(gId); eC(0x07); eD(0xA5); });
  }
  var B = G.Badge = {
    REV: 1.2, epaperBusy: false, led_rgb: new Uint8Array(30), _fuguPolyfill: true,
    _timing: { phase: "", initMs: 0, slicesMs: 0, maxSliceMs: 0, spiMs: 0, updateMs: 0, sleepMs: 0, slicesDone: 0, slicesTotal: 40 },
    setLEDs: function(r, g, b) {
      try {
        var col = (g !== undefined || b !== undefined)
          ? (((b || 0) << 16) | ((r || 0) << 8) | (g || 0))
          : (r ? 0xFFFFFF : 0);
        if (!col) {
          for (var z = 0; z < 30; z++) B.led_rgb[z] = 0;
          LED_EN.write(0);
          return;
        }
        LED_EN.write(1);
        for (var i = 0; i < 30; i += 3) { B.led_rgb[i] = col & 255; B.led_rgb[i + 1] = (col >> 8) & 255; B.led_rgb[i + 2] = (col >> 16) & 255; }
        require("neopixel").write(LED_DATA, B.led_rgb);
      } catch (e) {}
    },
    setLEDArray: function(arr) {
      try {
        if (arr !== undefined) B.led_rgb.set(arr);
        LED_EN.write(1);
        require("neopixel").write(LED_DATA, B.led_rgb);
      } catch (e) {}
    },
    showRendering: function(gfxCb) {
      if (B.epaperBusy) {
        if (busyAt && (Date.now() - busyAt > 60000)) {
          B._teardown();
        } else {
          return Promise.reject(new Error("ePaper is busy"));
        }
      }
      B.epaperBusy = true;
      busyAt = Date.now();
      inSlices = false;
      var gId = gen;
      var T = B._timing = { phase: "init", initMs: 0, slicesMs: 0, maxSliceMs: 0, spiMs: 0, updateMs: 0, sleepMs: 0, slicesDone: 0, slicesTotal: 40 };
      var tPhase = Date.now();
      return epdInit(gId).then(function() {
        checkGen(gId);
        T.initMs = Math.round(Date.now() - tPhase);
        T.phase = "slices";
        eC(0x10);
        if (typeof process !== "undefined" && process.memory) try { process.memory(true); } catch (ge) {}
        var g = Graphics.createArrayBuffer(800, 12, 2, { msb: true });
        g._u8 = new Uint8Array(g.buffer);
        if (typeof g.setOffset !== "function") {
          var ox = 0, oy = 0;
          var fR = g.fillRect, dR = g.drawRect, cR = g.clearRect, dL = g.drawLine;
          var fC = g.fillCircle, dC = g.drawCircle, dS = g.drawString, dI = g.drawImage;
          g.setOffset = function(x, y) { ox = x | 0; oy = y | 0; return g; };
          g.fillRect = function(x1, y1, x2, y2) { return fR.call(g, x1 + ox, y1 + oy, x2 + ox, y2 + oy); };
          g.drawRect = function(x1, y1, x2, y2) { return dR.call(g, x1 + ox, y1 + oy, x2 + ox, y2 + oy); };
          if (cR) g.clearRect = function(x1, y1, x2, y2) { return cR.call(g, x1 + ox, y1 + oy, x2 + ox, y2 + oy); };
          g.drawLine = function(x1, y1, x2, y2) { return dL.call(g, x1 + ox, y1 + oy, x2 + ox, y2 + oy); };
          g.fillCircle = function(x, y, r) { return fC.call(g, x + ox, y + oy, r); };
          g.drawCircle = function(x, y, r) { return dC.call(g, x + ox, y + oy, r); };
          g.drawString = function(s, x, y, b) { return dS.call(g, s, x + ox, y + oy, b); };
          g.drawImage = function(im, x, y, o) { return dI.call(g, im, x + ox, y + oy, o); };
        }
        var y = 0;
        inSlices = true;
        return new Promise(function(res, rej) {
          var finished = false;
          function clearSliceWd() {
            if (sliceWd) { clearTimeout(sliceWd); sliceWd = null; }
          }
          function fail(err) {
            if (finished) return;
            finished = true;
            inSlices = false;
            g = null;
            clearSliceWd();
            if (delayTimer) { clearTimeout(delayTimer); delayTimer = null; }
            if (activeRej === fail) activeRej = null;
            rej(err);
          }
          function armSliceWd() {
            clearSliceWd();
            sliceWd = setTimeout(function() {
              sliceWd = null;
              fail(new Error("slice interrupted"));
            }, 15000);
          }
          activeRej = fail;
          function step() {
            delayTimer = null;
            if (finished) return;
            if (gId !== gen) { fail(new Error("ePaper torn down")); return; }
            if (y >= 480) {
              finished = true;
              inSlices = false;
              g = null;
              clearSliceWd();
              if (activeRej === fail) activeRej = null;
              if (typeof process !== "undefined" && process.memory) try { process.memory(true); } catch (ge) {}
              T.phase = "update";
              tPhase = Date.now();
              res();
              return;
            }
            if (G.__FUGU_UPLOADING__) { armSliceWd(); delayTimer = setTimeout(step, 180); return; }
            try {
              var ts = Date.now();
              armSliceWd();
              g.clear(1).setBgColor(1).clear().setOffset(0, -y).setColor(0);
              gfxCb(g);
              if (finished || gId !== gen) { clearSliceWd(); return; }
              eD(g._u8);
              y += 12;
              var dt = Date.now() - ts;
              T.slicesMs += dt;
              if (dt > T.maxSliceMs) T.maxSliceMs = dt;
              T.slicesDone += 1;
              delayTimer = setTimeout(step, dt >= 6 ? 12 : 1);
            } catch (se) {
              fail(se);
            }
          }
          step();
        });
      }).then(function() {
        return epdUpdate(gId);
      }).then(function() {
        checkGen(gId);
        T.updateMs = Math.round(Date.now() - tPhase);
        T.phase = "sleep";
        tPhase = Date.now();
        return epdSleep(gId);
      }).then(function() {
        if (gId === gen) {
          T.sleepMs = Math.round(Date.now() - tPhase);
          T.slicesMs = Math.round(T.slicesMs);
          T.maxSliceMs = Math.round(T.maxSliceMs);
          T.spiMs = Math.round(T.spiMs);
          T.phase = "";
          B.epaperBusy = false;
          inSlices = false;
          busyAt = 0;
        }
      }, function(err) {
        if (gId === gen) {
          T.slicesMs = Math.round(T.slicesMs);
          T.maxSliceMs = Math.round(T.maxSliceMs);
          T.spiMs = Math.round(T.spiMs);
          T.phase = "";
          B.epaperBusy = false;
          inSlices = false;
          busyAt = 0;
          try { eC(0x02); eD(0x00); } catch (e) {}
        }
        throw err;
      });
    },
    showError: function(err) {
      var msg = (err && err.message) ? err.message : String(err);
      return B.showRendering(function(g) {
        g.setColor(3).fillRect(0, 0, 799, 479);
        g.setColor(1).fillRect(20, 20, 779, 459);
        g.setColor(3).setFont("Vector", 48).drawString("BADGE ERROR", 40, 48);
        g.setColor(0).setFont("6x8", 2).drawString(msg.slice(0, 120), 40, 140);
      });
    },
    getAccel: function() {
      if (!i2c) return Promise.reject(new Error("KX022 unavailable"));
      try {
        if (!kxReady) {
          i2c.writeTo(0x1E, [0x18, 0x80]);
          kxReady = true;
        }
        var d = i2cRead(0x1E, 0x06, 6);
        if (!d || d.length < 6) throw new Error("KX022 bad");
        var z = true, ff = true;
        for (var i = 0; i < 6; i++) { if (d[i]) z = false; if (d[i] !== 255) ff = false; }
        if (z || ff) throw new Error("KX022 NACK");
        function s16(lo, hi) { var v = lo | (hi << 8); return (v & 32768) ? v - 65536 : v; }
        return Promise.resolve([s16(d[0], d[1]) / 16384, s16(d[2], d[3]) / 16384, s16(d[4], d[5]) / 16384]);
      } catch (e) { return Promise.reject(e); }
    },
    sleep: function() {
      try { LED_EN.write(0); } catch (e) {}
      if (typeof ESP32 !== "undefined" && typeof ESP32.deepSleepExt1 === "function") ESP32.deepSleepExt1([D3, D2], 0);
      else if (typeof ESP32 !== "undefined" && typeof ESP32.deepSleep === "function") ESP32.deepSleep(0);
    },
    _abortSlice: function() {
      if (!B.epaperBusy || !inSlices) return false;
      gen += 1;
      inSlices = false;
      busyAt = 0;
      if (B._timing) B._timing.phase = "";
      clearWaitTimers(new Error("render_preempted"));
      B.epaperBusy = false;
      try { eC(0x02); eD(0x00); } catch (e) {}
      return true;
    },
    _teardown: function() { gen += 1; inSlices = false; busyAt = 0; if (B._timing) B._timing.phase = ""; delete G.__FUGU_BOOT_BTN__; clearWaitTimers(new Error("ePaper torn down")); B.epaperBusy = false; }
  };
  try { LED_EN.write(0); } catch (e) {}
})(global);
