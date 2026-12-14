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

/**
 * Shared in-memory Espruino EPAPER_BADGE runtime that executes the real
 * `badge/fugu_badge_app.js` (and optional `.boot0` polyfill) cleanly in both
 * browsers (`simulator.html`) and Node tests.
 */
import { crc32Bytes, fromBase64, strToUint8, toBase64, uint8ToStr } from "./ble_transport.js";

const PACKED_2BPP_FILL = [0x00, 0x55, 0xaa, 0xff];

export const SANDBOX_GLOBAL_KEYS = Object.freeze([
  "global",
  "require",
  "print",
  "atob",
  "btoa",
  "E",
  "Graphics",
  "SPI1",
  "I2C",
  "pinMode",
  "process",
  "Badge",
  "ESP32",
  "NRF",
  "D0",
  "D1",
  "D2",
  "D3",
  "D4",
  "D7",
  "D8",
  "D10",
  "D20",
  "D21",
  "BTN1",
  "BTN2",
  "LED_EN",
  "LED_DATA",
  "setWatch",
  "clearWatch",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "Date",
  "__FUGU_NO_AUTOSTART__",
]);

/**
 * Deterministic, zero-eval character-scanner for standard JSON and Espruino
 * `Storage.writeJSON` relaxed JS-object syntax (unquoted identifier keys,
 * single-quoted strings, escapes, numbers, booleans, null, arrays, objects).
 */
export function parseEspruinoJson(raw) {
  const s = String(raw === undefined || raw === null ? "" : raw).replace(/^\xff+|\xff+$/g, "");
  const len = s.length;
  let i = 0;

  function skipWs() {
    while (i < len) {
      const c = s.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13) i += 1;
      else break;
    }
  }

  function isIdentStart(c) {
    return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
  }

  function isIdentPart(c) {
    return isIdentStart(c) || (c >= 48 && c <= 57);
  }

  function readHex(digits) {
    if (i + digits > len) {
      throw new SyntaxError("Incomplete hex escape in Espruino JSON");
    }
    const hex = s.slice(i, i + digits);
    for (let k = 0; k < digits; k++) {
      const h = hex.charCodeAt(k);
      const ok = (h >= 48 && h <= 57) || (h >= 65 && h <= 70) || (h >= 97 && h <= 102);
      if (!ok) {
        throw new SyntaxError("Invalid hex escape in Espruino JSON");
      }
    }
    i += digits;
    return String.fromCharCode(parseInt(hex, 16));
  }

  function parseString() {
    const quote = s[i++];
    let out = "";
    while (i < len) {
      const ch = s[i++];
      if (ch === quote) return out;
      if (ch === "\\") {
        if (i >= len) throw new SyntaxError("Unterminated escape in Espruino JSON string");
        const esc = s[i++];
        if (esc === '"') out += '"';
        else if (esc === "'") out += "'";
        else if (esc === "\\") out += "\\";
        else if (esc === "/") out += "/";
        else if (esc === "b") out += "\b";
        else if (esc === "f") out += "\f";
        else if (esc === "n") out += "\n";
        else if (esc === "r") out += "\r";
        else if (esc === "t") out += "\t";
        else if (esc === "v") out += "\v";
        else if (esc === "0") {
          if (i < len && s.charCodeAt(i) >= 48 && s.charCodeAt(i) <= 57) {
            throw new SyntaxError("Unsupported octal escape in Espruino JSON");
          }
          out += "\0";
        } else if (esc === "x") out += readHex(2);
        else if (esc === "u") out += readHex(4);
        else out += esc;
      } else if (ch === "\n" || ch === "\r") {
        throw new SyntaxError("Unterminated string literal in Espruino JSON");
      } else {
        out += ch;
      }
    }
    throw new SyntaxError("Unterminated string literal in Espruino JSON");
  }

  function parseNumber() {
    const start = i;
    if (s[i] === "-") i += 1;
    if (i >= len || s.charCodeAt(i) < 48 || s.charCodeAt(i) > 57) {
      throw new SyntaxError("Invalid number in Espruino JSON");
    }
    while (i < len && s.charCodeAt(i) >= 48 && s.charCodeAt(i) <= 57) i += 1;
    if (i < len && s[i] === ".") {
      i += 1;
      if (i >= len || s.charCodeAt(i) < 48 || s.charCodeAt(i) > 57) {
        throw new SyntaxError("Invalid decimal fraction in Espruino JSON");
      }
      while (i < len && s.charCodeAt(i) >= 48 && s.charCodeAt(i) <= 57) i += 1;
    }
    if (i < len && (s[i] === "e" || s[i] === "E")) {
      i += 1;
      if (i < len && (s[i] === "+" || s[i] === "-")) i += 1;
      if (i >= len || s.charCodeAt(i) < 48 || s.charCodeAt(i) > 57) {
        throw new SyntaxError("Invalid exponent in Espruino JSON");
      }
      while (i < len && s.charCodeAt(i) >= 48 && s.charCodeAt(i) <= 57) i += 1;
    }
    const num = Number(s.slice(start, i));
    if (!Number.isFinite(num)) {
      throw new SyntaxError("Non-finite number in Espruino JSON");
    }
    return num;
  }

  function parseIdent() {
    const start = i;
    i += 1;
    while (i < len && isIdentPart(s.charCodeAt(i))) i += 1;
    return s.slice(start, i);
  }

  function parseArray() {
    i += 1; // '['
    skipWs();
    const arr = [];
    if (i < len && s[i] === "]") {
      i += 1;
      return arr;
    }
    while (i < len) {
      arr.push(parseValue());
      skipWs();
      if (i < len && s[i] === ",") {
        i += 1;
        skipWs();
        continue;
      }
      if (i < len && s[i] === "]") {
        i += 1;
        return arr;
      }
      throw new SyntaxError("Expected ',' or ']' in Espruino JSON array");
    }
    throw new SyntaxError("Unterminated array in Espruino JSON");
  }

  function parseObject() {
    i += 1; // '{'
    skipWs();
    const obj = {};
    if (i < len && s[i] === "}") {
      i += 1;
      return obj;
    }
    while (i < len) {
      skipWs();
      let key;
      if (i < len && (s[i] === '"' || s[i] === "'")) {
        key = parseString();
      } else if (i < len && isIdentStart(s.charCodeAt(i))) {
        key = parseIdent();
      } else {
        throw new SyntaxError("Expected object key in Espruino JSON");
      }
      skipWs();
      if (i >= len || s[i] !== ":") {
        throw new SyntaxError("Expected ':' after object key in Espruino JSON");
      }
      i += 1;
      const val = parseValue();
      if (key === "__proto__") {
        Object.defineProperty(obj, key, {
          value: val,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        obj[key] = val;
      }
      skipWs();
      if (i < len && s[i] === ",") {
        i += 1;
        skipWs();
        continue;
      }
      if (i < len && s[i] === "}") {
        i += 1;
        return obj;
      }
      throw new SyntaxError("Expected ',' or '}' in Espruino JSON object");
    }
    throw new SyntaxError("Unterminated object in Espruino JSON");
  }

  function parseValue() {
    skipWs();
    if (i >= len) throw new SyntaxError("Unexpected end of Espruino JSON");
    const ch = s[i];
    if (ch === "{") return parseObject();
    if (ch === "[") return parseArray();
    if (ch === '"' || ch === "'") return parseString();
    if (ch === "-" || (s.charCodeAt(i) >= 48 && s.charCodeAt(i) <= 57)) return parseNumber();
    if (isIdentStart(s.charCodeAt(i))) {
      const ident = parseIdent();
      if (ident === "true") return true;
      if (ident === "false") return false;
      if (ident === "null") return null;
      throw new SyntaxError("Unexpected identifier in Espruino JSON: " + ident);
    }
    throw new SyntaxError("Unexpected token in Espruino JSON: " + ch);
  }

  const result = parseValue();
  skipWs();
  if (i !== len) {
    throw new SyntaxError("Unexpected trailing character in Espruino JSON");
  }
  return result;
}

export function toEspruinoStorageJson(val) {
  if (val === null || val === undefined) return "null";
  if (typeof val === "number") return Number.isFinite(val) ? String(val) : "null";
  if (typeof val === "boolean" || typeof val === "string") return JSON.stringify(val);
  if (Array.isArray(val)) return "[" + val.map((v) => toEspruinoStorageJson(v)).join(",") + "]";
  if (typeof val === "object") {
    const parts = [];
    for (const [k, v] of Object.entries(val)) {
      if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
      const key = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
      parts.push(`${key}:${toEspruinoStorageJson(v)}`);
    }
    return `{${parts.join(",")}}`;
  }
  return "null";
}

/**
 * Creates an in-memory Espruino EPAPER_BADGE runtime that executes the real
 * `badge/fugu_badge_app.js` source code cleanly in both browsers and Node tests.
 */
export function createMockBadgeRuntime({
  bootCode,
  boot0Code = null,
  bootFactory = null,
  boot0Factory = null,
  firmwareVersion = "2v30",
  hardwareRev = 1.2,
  maxFlashBytes = 896 * 1024,
  useFakeTimers = false,
  autoStart = true,
  noEchoNoise = false,
  initialCause = "",
  initialPin = null,
  omitNativeBadge = false,
  boardName = omitNativeBadge ? "ESP32C3" : "EPAPER_BADGE",
  slicedRendering = false,
  nrfWakeStrict2v29 = false,
  omitGraphicsSetOffset = false,
  spiMaxTransferBytes = Infinity,
  vectorFontRenderer = null,
  enableDirect2bpp = Boolean(vectorFontRenderer),
  epdUpdateDelayMs: initialEpdUpdateDelayMs = 0,
  onLedWrite = null,
  onRender = null,
} = {}) {
  const files = new Map();
  let trashBytes = 0;
  const listeners = { data: new Set(), close: new Set() };
  const nrfHandlers = { connect: new Set(), disconnect: new Set() };
  let nextWatchId = 1;
  const watches = new Map();
  const pinModes = new Map();
  let nrfConnected = false;
  let nrfAsleep = false;
  let nrfWakeStrict = Boolean(nrfWakeStrict2v29);
  let errorFlags = [];
  let bootFault = null;
  let lastFramebuffer = null;
  const log = {
    deepSleeps: [],
    badgeSleeps: 0,
    renders: [],
    nrfSleeps: 0,
    nrfWakes: 0,
    nrfWakeErrors: 0,
    nrfDisconnects: 0,
    compacts: 0,
    storageCompacts: 0,
    ledWrites: [],
    pinOps: [],
    tempCalls: 0,
    accelCalls: 0,
    nrfAdvertising: [],
  };

  let fakeNow = 0;
  let nextTimerId = 1;
  const fakeTimers = new Map();
  const realTimeouts = new Set();
  const realIntervals = new Set();

  function setT(fn, ms) {
    if (!useFakeTimers) {
      const id = setTimeout(() => {
        realTimeouts.delete(id);
        fn();
      }, ms);
      realTimeouts.add(id);
      return id;
    }
    const id = nextTimerId++;
    fakeTimers.set(id, { at: fakeNow + Math.max(0, ms || 0), interval: null, fn });
    return id;
  }
  function clearT(id) {
    if (!useFakeTimers) {
      realTimeouts.delete(id);
      return clearTimeout(id);
    }
    fakeTimers.delete(id);
  }
  function setI(fn, ms) {
    if (!useFakeTimers) {
      const id = setInterval(fn, ms);
      realIntervals.add(id);
      return id;
    }
    const step = Math.max(1, ms || 1);
    const id = nextTimerId++;
    fakeTimers.set(id, { at: fakeNow + step, interval: step, fn });
    return id;
  }
  function clearI(id) {
    if (!useFakeTimers) {
      realIntervals.delete(id);
      return clearInterval(id);
    }
    fakeTimers.delete(id);
  }
  async function flushMicrotasks(rounds = 24) {
    for (let r = 0; r < rounds; r++) {
      await Promise.resolve();
    }
  }
  function destroy() {
    for (const id of realTimeouts) clearTimeout(id);
    for (const id of realIntervals) clearInterval(id);
    realTimeouts.clear();
    realIntervals.clear();
    fakeTimers.clear();
    D0._val = 1;
  }
  function advanceTime(ms) {
    if (!useFakeTimers) throw new Error("advanceTime requires useFakeTimers: true");
    const target = fakeNow + ms;
    let safety = 0;
    while (safety++ < 50000) {
      let bestId = null;
      let bestAt = Infinity;
      for (const [id, entry] of fakeTimers) {
        if (entry.at <= target && entry.at < bestAt) {
          bestAt = entry.at;
          bestId = id;
        }
      }
      if (bestId === null) break;
      const entry = fakeTimers.get(bestId);
      fakeNow = entry.at;
      if (entry.interval !== null) {
        entry.at += entry.interval;
      } else {
        fakeTimers.delete(bestId);
      }
      entry.fn();
    }
    fakeNow = target;
  }
  async function advanceTimeAsync(ms) {
    if (!useFakeTimers) throw new Error("advanceTimeAsync requires useFakeTimers: true");
    await flushMicrotasks();
    const target = fakeNow + ms;
    let safety = 0;
    while (safety++ < 50000) {
      let bestId = null;
      let bestAt = Infinity;
      for (const [id, entry] of fakeTimers) {
        if (entry.at <= target && entry.at < bestAt) {
          bestAt = entry.at;
          bestId = id;
        }
      }
      if (bestId === null) break;
      const entry = fakeTimers.get(bestId);
      fakeNow = entry.at;
      if (entry.interval !== null) {
        entry.at += entry.interval;
      } else {
        fakeTimers.delete(bestId);
      }
      entry.fn();
      await flushMicrotasks();
    }
    fakeNow = target;
    await flushMicrotasks();
  }

  function storageUsed() {
    let total = 0;
    for (const v of files.values()) total += v.length;
    return total;
  }

  const MockStorage = {
    read(name, off = 0, len) {
      const f = files.get(name);
      if (f === undefined) return undefined;
      if (off === 0 && len === undefined) return f;
      return len === undefined ? f.slice(off) : f.slice(off, off + len);
    },
    readArrayBuffer(name) {
      const f = files.get(name);
      if (f === undefined) return undefined;
      const bytes = strToUint8(f);
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
    getFree() {
      return Math.max(0, maxFlashBytes - storageUsed() - trashBytes);
    },
    write(name, data, off = 0, totalSize) {
      const str =
        data instanceof Uint8Array
          ? uint8ToStr(data)
          : data instanceof ArrayBuffer
            ? uint8ToStr(new Uint8Array(data))
            : ArrayBuffer.isView(data)
              ? uint8ToStr(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
              : String(data);
      const prev = files.get(name);
      const prevLen = prev ? prev.length : 0;
      const targetLen =
        totalSize !== undefined ? totalSize : (off === 0 ? str.length : Math.max(prevLen, off + str.length));
      let canWriteInPlace = false;
      if (off === 0 && prev !== undefined && targetLen === prevLen && str.length <= prevLen) {
        canWriteInPlace = true;
        for (let i = 0; i < str.length; i++) {
          if ((prev.charCodeAt(i) & str.charCodeAt(i)) !== str.charCodeAt(i)) {
            canWriteInPlace = false;
            break;
          }
        }
      }
      let existing = prev || "";
      if (off === 0 && !canWriteInPlace) {
        existing = totalSize ? "\xff".repeat(totalSize) : "";
      }
      const padded = off > existing.length ? existing + "\xff".repeat(off - existing.length) : existing;
      let writtenChunk = str;
      if (canWriteInPlace) {
        let masked = "";
        for (let i = 0; i < str.length; i++) {
          masked += String.fromCharCode(padded.charCodeAt(off + i) & str.charCodeAt(i));
        }
        writtenChunk = masked;
      }
      const updated = padded.slice(0, off) + writtenChunk + padded.slice(off + writtenChunk.length);
      const relocate = off === 0 && prev !== undefined && !canWriteInPlace;
      const nextUsed = storageUsed() + (relocate ? updated.length : updated.length - prevLen);
      const nextTrash = trashBytes + (relocate ? prevLen : 0);
      if (nextUsed + nextTrash > maxFlashBytes) {
        throw new Error("Storage full");
      }
      if (relocate) {
        trashBytes += prevLen;
        files.delete(name);
      }
      files.set(name, updated);
      return true;
    },
    readJSON(name, noThrow) {
      const raw = MockStorage.read(name);
      if (!raw) return undefined;
      try {
        return JSON.parse(raw);
      } catch (e) {
        try {
          const trimmed = String(raw).replace(/^\xff+|\xff+$/g, "").trim();
          if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) {
            throw e;
          }
          return parseEspruinoJson(trimmed);
        } catch (e2) {
          if (noThrow) return undefined;
          throw e2;
        }
      }
    },
    writeJSON(name, obj) {
      return MockStorage.write(name, toEspruinoStorageJson(obj));
    },
    erase(name) {
      const old = files.get(name);
      if (old !== undefined) {
        trashBytes += old.length;
        files.delete(name);
      }
    },
    compact() {
      trashBytes = 0;
      log.compacts += 1;
      log.storageCompacts = (log.storageCompacts || 0) + 1;
      return true;
    },
    list(pat) {
      const all = Array.from(files.keys());
      if (!pat) return all;
      const re = pat instanceof RegExp ? pat : new RegExp(pat);
      return all.filter((k) => re.test(k));
    },
  };

  let tempMode = "normal"; // "normal" | "hang"
  let tempReading = { temperature: 23.8, humidity: 46 };
  let accelReading = [0, 0, 1];
  let showRenderRejectNext = false;
  let showRenderDelayMs = 0;
  let epdUpdateDelayMs = Math.max(0, Number(initialEpdUpdateDelayMs) || 0);

  let activeSpiRender = null;
  let lastSliceGfx = null;

  function notifyLedWrite(arr, on) {
    if (typeof onLedWrite === "function") {
      onLedWrite(new Uint8Array(arr), Boolean(on));
    }
  }

  function notifyRender(payload) {
    lastFramebuffer = payload.framebuffer;
    if (typeof onRender === "function") {
      onRender({
        framebuffer: payload.framebuffer,
        width: 800,
        height: 480,
        ops: payload.ops,
        textEntries: payload.textEntries,
        imageEntries: payload.imageEntries,
      });
    }
  }

  function makePin(name, initVal = 0) {
    const pinObj = {
      pin: name,
      _val: initVal,
      read() { return pinObj._val; },
      set() { pinObj._val = 1; },
      reset() { pinObj._val = 0; },
      write(v) {
        pinObj._val = v ? 1 : 0;
        if (name === "D4") {
          MockLEDEn.write(pinObj._val);
          if (sandbox.Badge) {
            sandbox.Badge.ledOn = Boolean(pinObj._val);
            if (!pinObj._val && sandbox.Badge._fuguPolyfill) {
              notifyLedWrite(new Uint8Array(30), false);
            }
          }
        }
      },
      toString: () => name,
    };
    return pinObj;
  }

  const D0 = makePin("D0", 1); // BUSY idle HIGH
  const D1 = makePin("D1", 1);
  const D2 = makePin("D2", 1);
  const D3 = makePin("D3", 1);
  const D4 = makePin("D4", 0);
  const D7 = makePin("D7", 0);
  const D8 = makePin("D8", 0);
  const D10 = makePin("D10", 1);
  const D20 = makePin("D20", 0);
  const D21 = makePin("D21", 1);
  const BTN1 = D3;
  const BTN2 = D2;

  const pinByName = { D0, D1, D2, D3, D4, D7, D8, D10, D20, D21 };

  function validateDrawImageDescriptor(img) {
    if (
      !img ||
      typeof img !== "object" ||
      typeof img === "string" ||
      img instanceof ArrayBuffer ||
      ArrayBuffer.isView(img)
    ) {
      throw new TypeError("drawImage requires Espruino descriptor {width,height,bpp:2,buffer}, not raw buffer/string");
    }
    if (
      !Number.isInteger(img.width) ||
      img.width <= 0 ||
      !Number.isInteger(img.height) ||
      img.height <= 0 ||
      img.bpp !== 2 ||
      !(img.buffer instanceof Uint8Array || typeof img.buffer === "string")
    ) {
      throw new TypeError("Invalid Espruino drawImage descriptor");
    }
    const need = Math.floor((img.width * img.height * 2 + 7) / 8);
    if (img.buffer.length < need) {
      throw new RangeError(`Truncated 2bpp descriptor buffer: expected ${need}, got ${img.buffer.length}`);
    }
  }

  function makeMockGraphics(gw = 800, gh = 480, bpp = 2) {
    if (gw === 1 && gh === 1 && bpp === 24) {
      return {
        toColor(r, g, b) {
          if (typeof r === "string") return 0x00acc1;
          return (((b || 0) & 255) << 16) | (((r || 0) & 255) << 8) | ((g || 0) & 255);
        },
      };
    }
    const ops = [];
    const textEntries = [];
    const imageEntries = [];
    let curColor = 0;
    let curBgColor = 0;
    let curFontName = "6x8";
    let curFontSize = 16;
    let alignX = -1;
    let alignY = -1;
    let offsetX = 0;
    let offsetY = 0;
    const ab = new ArrayBuffer(Math.ceil((gw * gh * bpp) / 8));
    const u8 = new Uint8Array(ab);

    function setPx(px, py, col) {
      const ix = Math.floor(px);
      const iy = Math.floor(py);
      if (ix < 0 || ix >= gw || iy < 0 || iy >= gh) return;
      const pixIdx = iy * gw + ix;
      const byteIdx = pixIdx >> 2;
      const shift = (3 - (pixIdx & 3)) * 2;
      u8[byteIdx] = (u8[byteIdx] & ~(3 << shift)) | ((col & 3) << shift);
    }

    function checkRect(kind, x1, y1, x2, y2) {
      const minY = omitGraphicsSetOffset ? -480 : 0;
      if (
        typeof x1 !== "number" ||
        typeof y1 !== "number" ||
        typeof x2 !== "number" ||
        typeof y2 !== "number" ||
        x2 < x1 ||
        y2 < y1 ||
        x1 < 0 ||
        y1 < minY ||
        x2 > 800 ||
        y2 > 480
      ) {
        throw new RangeError(`Invalid Espruino ${kind}(${x1}, ${y1}, ${x2}, ${y2})`);
      }
    }

    const g = {
      ops,
      buffer: ab,
      ...(bpp === 2 ? { _u8: u8 } : {}),
      _snapshotSlice() {
        const pixelCount = gw * gh;
        const pixels = new Uint8Array(pixelCount);
        for (let i = 0; i < pixelCount; i++) {
          pixels[i] = (u8[i >> 2] >> ((3 - (i & 3)) * 2)) & 3;
        }
        return {
          ops: ops.slice(),
          textEntries: textEntries.slice(),
          imageEntries: imageEntries.slice(),
          pixels,
          sliceY: -offsetY,
        };
      },
      _resetForNextBand() {
        ops.length = 0;
        textEntries.length = 0;
        imageEntries.length = 0;
      },
      getWidth: () => gw,
      getHeight: () => gh,
      clear: (reset) => {
        if (reset) {
          curBgColor = 0;
          alignX = -1;
          alignY = -1;
        }
        u8.fill(PACKED_2BPP_FILL[curBgColor & 3]);
        ops.push(["clear", reset]);
        return g;
      },
      setColor: (c) => {
        curColor = c;
        ops.push(["color", c]);
        return g;
      },
      setBgColor: (c) => {
        curBgColor = c;
        ops.push(["bgColor", c]);
        return g;
      },
      setOffset: (ox, oy) => {
        offsetX = ox;
        offsetY = oy;
        ops.push(["setOffset", ox, oy]);
        return g;
      },
      setFont: (f, s) => {
        curFontName = String(f || "6x8");
        curFontSize = typeof s === "number" && s > 0 ? s : (curFontName === "6x8" ? 1 : 16);
        ops.push(["font", f, s]);
        return g;
      },
      setFontVector: (s) => {
        curFontName = "Vector";
        curFontSize = typeof s === "number" && s > 0 ? s : 16;
        ops.push(["font", "Vector", s]);
        return g;
      },
      setFontAlign: (x, y) => {
        alignX = typeof x === "number" ? x : -1;
        alignY = typeof y === "number" ? y : -1;
        ops.push(["align", x, y]);
        return g;
      },
      stringWidth: (s) => {
        const text = String(s || "");
        if (curFontName === "6x8") return text.length * 6 * curFontSize;
        if (curFontName === "Vector" && vectorFontRenderer && typeof vectorFontRenderer.measure === "function") {
          return vectorFontRenderer.measure(text, curFontSize);
        }
        return Math.round(text.length * curFontSize * 0.56);
      },
      fillRect: (x1, y1, x2, y2) => {
        checkRect("fillRect", x1, y1, x2, y2);
        const bx0 = Math.max(0, Math.floor(x1 + offsetX));
        const bx1 = Math.min(gw - 1, Math.floor(x2 + offsetX));
        const by0 = Math.max(0, Math.floor(y1 + offsetY));
        const by1 = Math.min(gh - 1, Math.floor(y2 + offsetY));
        const col = curColor & 3;
        for (let py = by0; py <= by1; py++) {
          for (let px = bx0; px <= bx1; px++) {
            setPx(px, py, col);
          }
        }
        ops.push(["fillRect", x1, y1, x2, y2]);
        return g;
      },
      clearRect: (x1, y1, x2, y2) => {
        checkRect("clearRect", x1, y1, x2, y2);
        const bx0 = Math.max(0, Math.floor(x1 + offsetX));
        const bx1 = Math.min(gw - 1, Math.floor(x2 + offsetX));
        const by0 = Math.max(0, Math.floor(y1 + offsetY));
        const by1 = Math.min(gh - 1, Math.floor(y2 + offsetY));
        const col = curBgColor & 3;
        for (let py = by0; py <= by1; py++) {
          for (let px = bx0; px <= bx1; px++) {
            setPx(px, py, col);
          }
        }
        ops.push(["clearRect", x1, y1, x2, y2]);
        return g;
      },
      drawRect: (x1, y1, x2, y2) => {
        checkRect("drawRect", x1, y1, x2, y2);
        const ax1 = Math.floor(x1 + offsetX);
        const ay1 = Math.floor(y1 + offsetY);
        const ax2 = Math.floor(x2 + offsetX);
        const ay2 = Math.floor(y2 + offsetY);
        const col = curColor & 3;
        for (let px = ax1; px <= ax2; px++) {
          setPx(px, ay1, col);
          setPx(px, ay2, col);
        }
        for (let py = ay1; py <= ay2; py++) {
          setPx(ax1, py, col);
          setPx(ax2, py, col);
        }
        ops.push(["drawRect", x1, y1, x2, y2]);
        return g;
      },
      fillCircle: (x, y, r) => {
        if (r >= 0) {
          const cx = Math.round(x + offsetX);
          const cy = Math.round(y + offsetY);
          const rr = Math.floor(r);
          const r2 = r * r;
          const col = curColor & 3;
          for (let dy = -rr; dy <= rr; dy++) {
            const py = cy + dy;
            if (py < 0 || py >= gh) continue;
            for (let dx = -rr; dx <= rr; dx++) {
              if (dx * dx + dy * dy <= r2) {
                setPx(cx + dx, py, col);
              }
            }
          }
        }
        ops.push(["fillCircle", x, y, r]);
        return g;
      },
      drawCircle: (x, y, r) => {
        if (r >= 0) {
          const cx = Math.round(x + offsetX);
          const cy = Math.round(y + offsetY);
          const col = curColor & 3;
          let px = Math.round(r);
          let py = 0;
          let err = 1 - px;
          while (px >= py) {
            setPx(cx + px, cy + py, col); setPx(cx + py, cy + px, col);
            setPx(cx - py, cy + px, col); setPx(cx - px, cy + py, col);
            setPx(cx - px, cy - py, col); setPx(cx - py, cy - px, col);
            setPx(cx + py, cy - px, col); setPx(cx + px, cy - py, col);
            py += 1;
            if (err < 0) err += 2 * py + 1;
            else { px -= 1; err += 2 * (py - px) + 1; }
          }
        }
        ops.push(["drawCircle", x, y, r]);
        return g;
      },
      drawLine: (x1, y1, x2, y2) => {
        let ax = Math.round(x1 + offsetX);
        let ay = Math.round(y1 + offsetY);
        const bx = Math.round(x2 + offsetX);
        const by = Math.round(y2 + offsetY);
        const dx = Math.abs(bx - ax);
        const dy = Math.abs(by - ay);
        const sx = ax < bx ? 1 : -1;
        const sy = ay < by ? 1 : -1;
        let err = dx - dy;
        const col = curColor & 3;
        while (true) {
          setPx(ax, ay, col);
          if (ax === bx && ay === by) break;
          const e2 = err * 2;
          if (e2 > -dy) {
            err -= dy;
            ax += sx;
          }
          if (e2 < dx) {
            err += dx;
            ay += sy;
          }
        }
        ops.push(["drawLine", x1, y1, x2, y2]);
        return g;
      },
      drawString: (s, x, y) => {
        const text = String(s);
        ops.push(["drawString", text, x, y]);
        const sy = y + offsetY;
        if (gh === 480 || (sy > -28 && sy < gh + 4)) {
          textEntries.push({
            text,
            x,
            y,
            color: curColor,
            fontSize: curFontSize,
            sliceY: -offsetY,
            sliceH: gh,
          });
        }
        if (vectorFontRenderer && typeof vectorFontRenderer.draw === "function") {
          const strW = g.stringWidth(text);
          const drawX = alignX === 0 ? Math.round(x - strW / 2) : (alignX > 0 ? Math.round(x - strW) : x);
          const drawY = alignY === 0 ? Math.round(y - curFontSize / 2) : (alignY > 0 ? Math.round(y - curFontSize) : y);
          vectorFontRenderer.draw(
            (px, py, col) => setPx(px + offsetX, py + offsetY, col !== undefined ? col : curColor),
            text,
            drawX,
            drawY,
            curFontSize,
            curColor
          );
        }
        return g;
      },
      drawImage: (img, x, y, opts) => {
        validateDrawImageDescriptor(img);
        const scaled = Boolean(opts && opts.scale);
        const scale = scaled && typeof opts.scale === "number" && opts.scale > 0 ? opts.scale : 1;
        // Model real Espruino jswrap_graphics_drawImage: scaled blits double-apply offsetY.
        const effY = scaled ? (y + 2 * offsetY) : (y + offsetY);
        const effX = x + offsetX;
        imageEntries.push({
          x,
          y,
          sliceY: -offsetY,
          effY,
          width: img.width,
          height: img.height,
          scaled,
          transparent: img.transparent,
          offsetYAtCall: offsetY,
        });
        const isStrBuf = typeof img.buffer === "string";
        const drawW = Math.max(1, Math.round(img.width * scale));
        const drawH = Math.max(1, Math.round(img.height * scale));
        const bx0 = Math.max(0, Math.floor(effX));
        const bx1 = Math.min(gw - 1, Math.floor(effX + drawW - 1));
        const by0 = Math.max(0, Math.floor(effY));
        const by1 = Math.min(gh - 1, Math.floor(effY + drawH - 1));
        for (let py = by0; py <= by1; py++) {
          const sy = Math.min(img.height - 1, Math.max(0, Math.floor((py - effY) / scale)));
          for (let px = bx0; px <= bx1; px++) {
            const sx = Math.min(img.width - 1, Math.max(0, Math.floor((px - effX) / scale)));
            const pixIdx = sy * img.width + sx;
            const byteVal = isStrBuf ? (img.buffer.charCodeAt(pixIdx >> 2) & 0xff) : img.buffer[pixIdx >> 2];
            const col = (byteVal >> ((3 - (pixIdx & 3)) * 2)) & 3;
            if (img.transparent !== undefined && col === img.transparent) continue;
            setPx(px, py, col);
          }
        }
        ops.push(["drawImage", img.buffer.length, x, y, opts || null]);
        return g;
      },
    };
    if (enableDirect2bpp) {
      g.setPixel = (x, y, c) => {
        setPx(x + offsetX, y + offsetY, c !== undefined ? c : curColor);
        return g;
      };
    }
    return g;
  }

  const MockLEDEn = {
    value: 0,
    write(v) {
      MockLEDEn.value = v ? 1 : 0;
      log.ledWrites.push(MockLEDEn.value);
    },
  };

  const MockBadge = {
    REV: hardwareRev,
    epaperBusy: false,
    ledOn: false,
    ledArray: new Uint8Array(30),
    setLEDs(r, g, b) {
      if (g !== undefined || b !== undefined) {
        const rr = r || 0;
        const gg = g || 0;
        const bb = b || 0;
        for (let i = 0; i < 30; i += 3) {
          MockBadge.ledArray[i] = gg;
          MockBadge.ledArray[i + 1] = rr;
          MockBadge.ledArray[i + 2] = bb;
        }
        const on = Boolean(rr || gg || bb);
        MockBadge.ledOn = on;
        MockLEDEn.write(on ? 1 : 0);
        notifyLedWrite(MockBadge.ledArray, MockBadge.ledOn);
        return;
      }
      if (r) {
        MockBadge.ledArray.fill(0xff);
        MockBadge.ledOn = true;
        MockLEDEn.write(1);
      } else {
        MockBadge.ledArray.fill(0);
        MockBadge.ledOn = false;
        MockLEDEn.write(0);
      }
      notifyLedWrite(MockBadge.ledArray, MockBadge.ledOn);
    },
    setLEDArray(arr) {
      MockBadge.ledArray = new Uint8Array(arr);
      MockBadge.ledOn = true;
      MockLEDEn.write(1);
      notifyLedWrite(MockBadge.ledArray, MockBadge.ledOn);
    },
    getTemperature() {
      log.tempCalls += 1;
      if (tempMode === "hang") {
        return new Promise(() => {}); // Simulate AHT20 thrown inside setTimeout leaving promise pending!
      }
      return Promise.resolve({ ...tempReading });
    },
    getAccel() {
      log.accelCalls += 1;
      return Promise.resolve([...accelReading]);
    },
    showRendering(cb) {
      MockBadge.epaperBusy = true;
      const run = () => {
        if (showRenderRejectNext) {
          showRenderRejectNext = false;
          // Mirror real epaper_badge.js gotcha: throws without resetting epaperBusy itself!
          return Promise.reject(new Error("Simulated SPI/showRendering failure"));
        }
        let rec;
        if (slicedRendering) {
          const allOps = [];
          const sliceOps = [];
          const texts = [];
          const textEntries = [];
          const imageEntries = [];
          const framebuffer = new Uint8Array(800 * 480);
          for (let bandY = 0; bandY < 480; bandY += 48) {
            const g = makeMockGraphics(800, 48, 2);
            g.clear(1).setOffset(0, -bandY).setColor(1);
            cb(g);
            const snap = g._snapshotSlice();
            sliceOps.push(snap.ops);
            allOps.push(...snap.ops);
            for (const op of snap.ops) {
              if (op[0] === "drawString" && !texts.includes(op[1])) texts.push(op[1]);
            }
            textEntries.push(...snap.textEntries);
            imageEntries.push(...snap.imageEntries);
            if (snap.pixels) {
              framebuffer.set(snap.pixels, bandY * 800);
            }
          }
          rec = {
            at: fakeNow,
            opsCount: allOps.length,
            ops: allOps,
            sliceOps,
            texts,
            textEntries,
            imageEntries,
            framebuffer,
          };
        } else {
          const g = makeMockGraphics(800, 480, 2);
          cb(g);
          const snap = g._snapshotSlice();
          rec = {
            at: fakeNow,
            opsCount: g.ops.length,
            ops: g.ops,
            texts: g.ops.filter((o) => o[0] === "drawString").map((o) => o[1]),
            textEntries: snap.textEntries,
            imageEntries: snap.imageEntries,
            framebuffer: snap.pixels,
          };
        }
        const finishNative = () => {
          log.renders.push(rec);
          notifyRender(rec);
          MockBadge.epaperBusy = false;
        };
        if (epdUpdateDelayMs > 0) {
          return new Promise((resolve) => {
            setT(() => {
              finishNative();
              resolve();
            }, epdUpdateDelayMs);
          });
        }
        finishNative();
        return Promise.resolve();
      };
      if (showRenderDelayMs > 0) {
        return new Promise((resolve, reject) => {
          setT(() => run().then(resolve, reject), showRenderDelayMs);
        });
      }
      return run();
    },
    sleep() {
      MockBadge.setLEDs(0);
      log.badgeSleeps += 1;
    },
  };

  let wakeCause = initialCause;
  let wakePin = initialPin;

  const MockESP32 = {
    getWakeupCause: () => wakeCause,
    getWakeupPin: () => wakePin,
    deepSleep(opts) {
      log.deepSleeps.push(
        typeof opts === "number" ? { timeout: opts, ext1: [], ext1Level: 0, at: fakeNow } : { ...opts, at: fakeNow }
      );
    },
    deepSleepExt1(pins, level) {
      log.badgeSleeps += 1;
      log.deepSleeps.push({ timeout: 0, ext1: pins, ext1Level: level, at: fakeNow, ext1Only: true });
    },
  };

  const MockNRF = {
    on(ev, fn) {
      if (nrfHandlers[ev]) nrfHandlers[ev].add(fn);
    },
    removeListener(ev, fn) {
      if (nrfHandlers[ev]) nrfHandlers[ev].delete(fn);
    },
    getSecurityStatus() {
      return { connected: nrfConnected };
    },
    wake() {
      if (nrfWakeStrict && !nrfAsleep) {
        log.nrfWakeErrors += 1;
        throw new Error("BLE: ERROR 0x1 (:774)");
      }
      nrfAsleep = false;
      log.nrfWakes += 1;
    },
    sleep() {
      nrfAsleep = true;
      log.nrfSleeps += 1;
    },
    setAdvertising(data, opts) {
      log.nrfAdvertising.push({ data: data || {}, opts: opts || null });
    },
    disconnect() {
      nrfConnected = false;
      log.nrfDisconnects += 1;
      for (const fn of nrfHandlers.disconnect) fn();
    },
  };

  function emitSerial(str) {
    for (const fn of listeners.data) fn(str);
  }

  const MockSPI1 = {
    setup(opts) {
      log.pinOps.push({ op: "SPI1.setup", opts: opts || null });
      // Model ESP32C3_IDF4 default SPI1_MISO=D2 clobbering GPIO[2] InputEn unless miso is explicit.
      if (boardName !== "EPAPER_BADGE" && (!opts || opts.miso === undefined)) {
        pinModes.set("D2", "SPI1_MISO_output");
      }
    },
    write(data) {
      if (data && typeof data.byteLength === "number" && data.byteLength > spiMaxTransferBytes) {
        throw new Error("SPI Send Error 258");
      }
      const lastAb =
        lastSliceGfx && lastSliceGfx.buffer
          ? (lastSliceGfx.buffer instanceof ArrayBuffer ? lastSliceGfx.buffer : lastSliceGfx.buffer.buffer)
          : null;
      if (D21._val === 0 && data === 0x10) {
        activeSpiRender = {
          allOps: [],
          sliceOps: [],
          texts: [],
          textEntries: [],
          imageEntries: [],
          framebuffer: new Uint8Array(800 * 480),
          bandIdx: 0,
          bandY: 0,
          bandBytes: 0,
        };
      } else if (
        D21._val === 1 &&
        activeSpiRender &&
        lastSliceGfx &&
        data &&
        (data === lastAb || data === lastSliceGfx.buffer || data === lastSliceGfx._u8 || (lastAb && data.buffer === lastAb))
      ) {
        activeSpiRender.bandBytes = (activeSpiRender.bandBytes || 0) + data.byteLength;
        if (activeSpiRender.bandBytes >= lastSliceGfx.buffer.byteLength) {
          const snap = lastSliceGfx._snapshotSlice();
          const bandRows = Math.round(activeSpiRender.bandBytes / 200);
          const bandY = activeSpiRender.bandY;
          activeSpiRender.bandY += bandRows;
          activeSpiRender.bandIdx += 1;
          activeSpiRender.bandBytes = 0;
          activeSpiRender.sliceOps.push(snap.ops);
          activeSpiRender.allOps.push(...snap.ops);
          for (const op of snap.ops) {
            if (op[0] === "drawString" && !activeSpiRender.texts.includes(op[1])) {
              activeSpiRender.texts.push(op[1]);
            }
          }
          activeSpiRender.textEntries.push(...snap.textEntries);
          activeSpiRender.imageEntries.push(...snap.imageEntries);
          if (snap.pixels && bandY < 480) {
            activeSpiRender.framebuffer.set(snap.pixels, bandY * 800);
          }
          lastSliceGfx._resetForNextBand();
        }
      } else if (D21._val === 0 && data === 0x12 && activeSpiRender) {
        const rec = {
          at: fakeNow,
          opsCount: activeSpiRender.allOps.length,
          ops: activeSpiRender.allOps,
          sliceOps: activeSpiRender.sliceOps,
          texts: activeSpiRender.texts,
          textEntries: activeSpiRender.textEntries,
          imageEntries: activeSpiRender.imageEntries,
          framebuffer: activeSpiRender.framebuffer,
        };
        activeSpiRender = null;
        if (epdUpdateDelayMs > 0) {
          D0._val = 0;
          setT(() => {
            D0._val = 1;
            log.renders.push(rec);
            notifyRender(rec);
          }, epdUpdateDelayMs);
        } else {
          log.renders.push(rec);
          notifyRender(rec);
        }
      }
    },
  };

  const sandbox = {
    global: null,
    require(mod) {
      if (mod === "Storage") return MockStorage;
      if (mod === "neopixel") {
        return {
          write(_pin, arr) {
            const b = sandbox.Badge || (sandbox.global && sandbox.global.Badge);
            if (b) {
              b.ledArray = new Uint8Array(arr);
              b.ledOn = Boolean(MockLEDEn.value);
              notifyLedWrite(b.ledArray, b.ledOn);
            }
          },
        };
      }
      throw new Error(`Unknown Espruino module: ${mod}`);
    },
    print(s) { emitSerial(String(s) + "\r\n"); },
    atob: (s) => {
      const bytes = fromBase64(s);
      return uint8ToStr(bytes);
    },
    btoa: (s) => toBase64(strToUint8(s)),
    E: {
      toArrayBuffer: (s) => strToUint8(String(s)).buffer,
      toUint8Array: (s) =>
        s instanceof Uint8Array
          ? s
          : s instanceof ArrayBuffer
            ? new Uint8Array(s)
            : ArrayBuffer.isView(s)
              ? new Uint8Array(s.buffer, s.byteOffset, s.byteLength)
              : strToUint8(String(s)),
      toString: (a) => (typeof a === "string" ? a : uint8ToStr(a)),
      mapInPlace: (src, dst, map) => {
        if (!src || !dst || !map) throw new TypeError("E.mapInPlace requires (src, dst, map)");
        const n = Math.min(src.length | 0, dst.length | 0);
        for (let i = 0; i < n; i++) {
          dst[i] = map[src[i]];
        }
        return dst;
      },
      CRC32: (arr) => {
        if (!(arr instanceof Uint8Array)) {
          throw new Error("E.CRC32 expects Uint8Array for byte accuracy");
        }
        return crc32Bytes(arr);
      },
      getErrorFlags: () => {
        const out = errorFlags.slice();
        errorFlags = [];
        return out;
      },
    },
    Graphics: {
      createArrayBuffer(w, h, bpp) {
        const g = makeMockGraphics(w, h, bpp);
        if (omitGraphicsSetOffset) delete g.setOffset;
        if (w === 800 && (h === 48 || h === 24 || h === 12) && bpp === 2) lastSliceGfx = g;
        return g;
      },
    },
    SPI1: MockSPI1,
    I2C: function() {
      return { setup() {}, writeTo() {}, readFrom: () => new Uint8Array(6), readReg: () => new Uint8Array(6) };
    },
    pinMode(pin, mode) {
      const p = String(pin);
      pinModes.set(p, String(mode));
      log.pinOps.push({ op: "pinMode", pin: p, mode: String(mode) });
    },
    process: {
      version: firmwareVersion,
      env: { BOARD: boardName, VERSION: firmwareVersion },
      memory: () => ({ free: 3200, total: 4095, usage: 895 }),
    },
    Badge: omitNativeBadge ? undefined : MockBadge,
    ESP32: MockESP32,
    NRF: MockNRF,
    D0, D1, D2, D3, D4, D7, D8, D10, D20, D21,
    BTN1: omitNativeBadge ? D0 : BTN1,
    BTN2: omitNativeBadge ? undefined : BTN2,
    LED_EN: omitNativeBadge ? undefined : MockLEDEn,
    LED_DATA: omitNativeBadge ? undefined : D20,
    setWatch(fn, pin, opts) {
      const id = nextWatchId++;
      watches.set(id, { fn, pin, opts });
      return id;
    },
    clearWatch(id) {
      if (id === undefined) watches.clear();
      else watches.delete(id);
    },
    setTimeout: setT,
    clearTimeout: clearT,
    setInterval: setI,
    clearInterval: clearI,
    Date: useFakeTimers ? { now: () => fakeNow } : Date,
    __FUGU_NO_AUTOSTART__: !autoStart,
  };
  sandbox.global = sandbox;

  function emitWatchEdge(pin, state) {
    const boolState = Boolean(state);
    const pinObj = typeof pin === "string" ? pinByName[pin] : pin;
    if (pinObj && typeof pinObj === "object" && "_val" in pinObj) {
      pinObj._val = boolState ? 1 : 0;
    }
    const pinKey = String(pin);
    const nowSec = (useFakeTimers ? fakeNow : Date.now()) / 1000;
    let fired = 0;
    for (const [id, entry] of Array.from(watches.entries())) {
      if (entry.pin !== pin && String(entry.pin) !== pinKey) continue;
      const edge = (entry.opts && entry.opts.edge) || "both";
      const matches =
        edge === "both" ||
        (edge === "rising" && boolState === true) ||
        (edge === "falling" && boolState === false);
      if (!matches) continue;
      if (!entry.opts || !entry.opts.repeat) {
        watches.delete(id);
      }
      fired += 1;
      entry.fn({ state: boolState, time: nowSec, lastTime: nowSec });
    }
    return fired;
  }

  function pressBtn1(holdMs = 50) {
    const curBoard = String((sandbox.process && sandbox.process.env && sandbox.process.env.BOARD) || boardName || "");
    const pressState = curBoard === "EPAPER_BADGE";
    const releaseState = !pressState;
    const pin = sandbox.D3 !== undefined ? sandbox.D3 : sandbox.BTN1;
    emitWatchEdge(pin, pressState);
    return new Promise((resolve) => {
      setT(() => {
        emitWatchEdge(pin, releaseState);
        resolve();
      }, Math.max(0, holdMs || 0));
    });
  }

  function evalInSandbox(code) {
    const extraKeys = Object.keys(sandbox).filter((k) => !SANDBOX_GLOBAL_KEYS.includes(k));
    const keys = extraKeys.length ? [...SANDBOX_GLOBAL_KEYS, ...extraKeys] : SANDBOX_GLOBAL_KEYS;
    const fn = new Function(...keys, code);
    fn(...keys.map((k) => sandbox[k]));
  }

  if (boot0Code) {
    MockStorage.write(".boot0", boot0Code);
  }
  if (bootCode) {
    MockStorage.write(".bootcde", bootCode);
  }
  const deferInitialBoot = bootCode === null && !boot0Code;
  if (!deferInitialBoot) {
    if (typeof boot0Factory === "function") {
      boot0Factory(sandbox);
    } else if (boot0Code) {
      evalInSandbox(boot0Code);
    }
    if (typeof bootFactory === "function") {
      bootFactory(sandbox);
    } else if (bootCode) {
      evalInSandbox(bootCode);
    }
  }

  function coldBoot({ cause = "", pin = null } = {}) {
    destroy();
    watches.clear();
    nrfHandlers.connect.clear();
    nrfHandlers.disconnect.clear();
    nrfConnected = false;
    nrfAsleep = false;
    errorFlags = [];
    activeSpiRender = null;
    lastSliceGfx = null;
    lastFramebuffer = null;
    D0._val = 1;
    wakeCause = cause;
    wakePin = pin;
    delete sandbox.FUGU;
    delete sandbox.__FUGU_RELOAD__;
    delete sandbox.__FUGU_RELOAD_SLEEP__;
    delete sandbox.__FUGU_DIAG__;
    sandbox.__FUGU_NO_AUTOSTART__ = !autoStart;
    if (omitNativeBadge) {
      sandbox.Badge = undefined;
      sandbox.BTN1 = D0;
      sandbox.BTN2 = undefined;
      sandbox.LED_EN = undefined;
      sandbox.LED_DATA = undefined;
    } else {
      MockBadge.epaperBusy = false;
      MockBadge.ledOn = false;
      sandbox.Badge = MockBadge;
      sandbox.BTN1 = BTN1;
      sandbox.BTN2 = BTN2;
      sandbox.LED_EN = MockLEDEn;
      sandbox.LED_DATA = D20;
    }
    const storedBoot0 = MockStorage.read(".boot0");
    if (typeof boot0Factory === "function") {
      boot0Factory(sandbox);
    } else if (storedBoot0) {
      evalInSandbox(storedBoot0);
    }
    const storedBootCde = MockStorage.read(".bootcde");
    if (typeof bootFactory === "function") {
      bootFactory(sandbox);
    } else if (storedBootCde) {
      evalInSandbox(storedBootCde);
    }
  }

  function runReplCommand(line) {
    const clean = line.replace(/^[\x03\x10]+/, "").trim();
    if (!clean) return;
    if (!noEchoNoise) {
      // Simulate real Espruino REPL echo + prompt noise around framed output.
      emitSerial(`\r\n> ${clean.slice(0, 40)}\r\n`);
    }
    let cmd = clean;
    if (bootFault && cmd.includes('Storage").read(".bootcde")')) {
      const f = bootFault;
      bootFault = null;
      if (Array.isArray(f.errorFlags) && f.errorFlags.length) errorFlags.push(...f.errorFlags);
      if (f.consoleError) emitSerial(String(f.consoleError) + "\r\n");
      if (f.skipBootExec) {
        cmd = cmd.replace('eval(require("Storage").read(".bootcde"))', "void 0");
      } else if (f.throwMessage) {
        cmd = cmd.replace(
          'eval(require("Storage").read(".bootcde"))',
          `(()=>{throw new Error(${JSON.stringify(String(f.throwMessage))});})()`
        );
      }
    }
    try {
      evalInSandbox(cmd);
    } catch (err) {
      emitSerial(`Uncaught Error: ${err.message}\r\n>`);
    }
  }

  const connection = {
    isOpen: true,
    on(ev, fn) {
      if (listeners[ev]) listeners[ev].add(fn);
    },
    off(ev, fn) {
      if (listeners[ev]) listeners[ev].delete(fn);
    },
    write(data, cb) {
      const lines = String(data).split("\n");
      for (const line of lines) {
        if (line.trim()) runReplCommand(line);
      }
      if (cb) cb();
      return Promise.resolve();
    },
    close() {
      connection.isOpen = false;
      destroy();
      for (const fn of listeners.close) fn();
    },
  };

  return {
    connection,
    sandbox,
    storage: MockStorage,
    files,
    log,
    BTN1,
    BTN2,
    D2,
    D3,
    advanceTime,
    advanceTimeAsync,
    flushMicrotasks,
    destroy,
    coldBoot,
    emitWatchEdge,
    pressBtn1,
    getLastFramebuffer: () => lastFramebuffer,
    setWakeup: (cause, pin) => { wakeCause = cause; wakePin = pin; },
    setFirmwareVersion: (v) => {
      sandbox.process.version = v;
      if (sandbox.process.env) sandbox.process.env.VERSION = v;
    },
    setTempMode: (m, reading) => {
      tempMode = m;
      if (reading) tempReading = reading;
    },
    setAccel: (vec) => { accelReading = vec; },
    setRenderFailureNext: (flag = true) => { showRenderRejectNext = flag; },
    setRenderDelayMs: (ms) => { showRenderDelayMs = ms; },
    setEpdUpdateDelayMs: (ms) => { epdUpdateDelayMs = Math.max(0, Number(ms) || 0); },
    injectErrorFlags: (flags) => { if (Array.isArray(flags)) errorFlags.push(...flags); },
    injectBootFault: (fault) => { bootFault = fault || null; },
    setNrfWakeStrict2v29: (flag = true) => { nrfWakeStrict = Boolean(flag); },
    triggerBleConnect: () => { nrfConnected = true; for (const fn of nrfHandlers.connect) fn(); },
    triggerBtn1: () => sandbox.FUGU && sandbox.FUGU.onBtn1(),
    triggerBtn2: () => sandbox.FUGU && sandbox.FUGU.onBtn2(),
    getGuestbook: () => MockStorage.readJSON("guestbook.json", true) || { entries: [], totalVisitors: 0 },
    getState: () => MockStorage.readJSON("state.json", true) || {},
    storageUsed,
    getPinMode: (pin) => pinModes.get(String(pin)),
    activeWatches: () => Array.from(watches.values()),
    activeWatchCount: () => watches.size,
    nrfListenerCount: () => nrfHandlers.connect.size + nrfHandlers.disconnect.size,
    activeTimerCount: () => (useFakeTimers ? fakeTimers.size : realTimeouts.size + realIntervals.size),
  };
}
