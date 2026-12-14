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
 * Espruino UART RPC framing, chunked Storage upload/download with ACK retries,
 * WakeLock helper, and ASI-safe firmware compactor.
 */
import { PORTHOLE_BYTES, PORTHOLE_SIZE, encodePortraitPayload, unpackEspruinoImage2Bit } from "./epaper.js";
import { SERIAL_FALLBACK_THRESHOLD, createWebUartDriver } from "./web_uart.js";

export const MAX_CHUNK_RAW = 384; // 384 raw bytes -> 512 Base64 chars (< 2048B io_buffer_size)
export const SERIAL_CHUNK_RAW = 60; // 60 raw bytes -> 80 Base64 chars (<= 120B wire line inside 128B RX FIFO)
const SERIAL_STAGE_EXEC_LINE = '\x10var _q=global.__q.join("");delete global.__q;eval(_q)\n';

export const FATAL_CONSOLE_RE =
  /OUT OF MEMORY|LOW_MEMORY|Uncaught\s+|SyntaxError|Execution Interrupted|New interpreter error|Guru Meditation|rst:0x[0-9a-f]+|Stack canary|Backtrace:|3fc[0-9a-f]{5}:\s*0x[0-9a-f]{8}/i;

export function toAsciiJson(value) {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (c) =>
    "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")
  );
}

export function sanitizeAsciiText(value, maxLen = 40) {
  return String(value ?? "")
    .replace(/[^\x20-\x7e]/g, "")
    .trim()
    .slice(0, maxLen);
}

export function toBase64(bytes) {
  let bin = "";
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) {
    bin += String.fromCharCode(arr[i]);
  }
  return btoa(bin);
}

export function fromBase64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i) & 0xff;
  }
  return out;
}

export function strToUint8(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    out[i] = str.charCodeAt(i) & 0xff;
  }
  return out;
}

export function uint8ToStr(arr) {
  let s = "";
  for (let i = 0; i < arr.length; i++) {
    s += String.fromCharCode(arr[i] & 0xff);
  }
  return s;
}

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32Bytes(bytes) {
  const arr =
    bytes instanceof Uint8Array
      ? bytes
      : bytes instanceof ArrayBuffer
        ? new Uint8Array(bytes)
        : ArrayBuffer.isView(bytes)
          ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
          : strToUint8(String(bytes));
  let crc = 0xffffffff;
  for (let i = 0; i < arr.length; i++) {
    crc = CRC32_TABLE[(crc ^ arr[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "in",
  "instanceof",
  "new",
  "do",
  "else",
  "of",
  "yield",
  "await",
]);

const STMT_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);

const MULTI_CHAR_OPS = [
  ">>>=",
  "===",
  "!==",
  ">>>",
  "<<=",
  ">>=",
  "**=",
  "&&=",
  "||=",
  "??=",
  "&&",
  "||",
  "??",
  "<=",
  ">=",
  "==",
  "!=",
  "++",
  "--",
  "<<",
  ">>",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "|=",
  "^=",
  "=>",
  "**",
  "?.",
];

const SAFE_JOIN_AFTER = new Set([
  ";",
  "{",
  "(",
  "[",
  ",",
  ":",
  "?",
  "=",
  "==",
  "===",
  "!=",
  "!==",
  "<",
  ">",
  "<=",
  ">=",
  "&&",
  "||",
  "??",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "|=",
  "^=",
  "<<=",
  ">>=",
  ">>>=",
  "**=",
  "+",
  "-",
  "*",
  "/",
  "%",
  "&",
  "|",
  "^",
  "<<",
  ">>",
  ">>>",
  "**",
  "!",
  "~",
  ".",
  "?.",
  "=>",
]);

const SAFE_JOIN_AFTER_BRACE = new Set(["else", "catch", "finally", "while", ")", "]", "}", ",", ";"]);

const SAFE_JOIN_BEFORE = new Set([")", "]", ",", ";", ".", "?", ":", "&&", "||"]);

const RESTRICTED_LINE_KEYWORDS = new Set(["return", "throw", "break", "continue", "yield", "await"]);

const BLOCK_HEAD_KEYWORDS = new Set(["else", "try", "finally", "do"]);

const BLOCK_PAREN_KEYWORDS = new Set(["switch", "catch"]);

function isIdentStartCode(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

function isIdentPartCode(c) {
  return isIdentStartCode(c) || (c >= 48 && c <= 57);
}

function isDigitCode(c) {
  return c >= 48 && c <= 57;
}

/**
 * ASI-safe, string- and regex-literal-aware JS comment and whitespace compactor
 * for .bootcde and .boot0 firmware uploads.
 */
export function compactBootCode(src) {
  const s = String(src || "");
  const n = s.length;
  let i = 0;
  let out = "";
  let prev = null;
  let canStartRegex = true;
  let pendingNewline = false;
  let pendingSpace = false;
  let prevParenKind = null;
  let prevWasBlockClose = false;
  let prevSemiSafeToDrop = false;
  let fnHeaderState = null; // null | "decl" | "expr"
  const parenStack = [];
  const braceStack = []; // "block" | "fn_expr_body" | "obj"

  function emitToken(type, value) {
    if (prev !== null) {
      if (type === "punct" && value === "}" && prev.value === ";" && prevSemiSafeToDrop) {
        out = out.slice(0, -1);
        pendingNewline = false;
        pendingSpace = false;
      } else {
        let keepNewline = pendingNewline;
        if (keepNewline) {
          const prevRestricted = prev.type === "ident" && RESTRICTED_LINE_KEYWORDS.has(prev.value);
          const curIncDec = value === "++" || value === "--";
          if (!prevRestricted) {
            if (curIncDec) {
              if (
                prev.value === ";" ||
                prev.value === "{" ||
                prev.value === "," ||
                prev.value === "(" ||
                prev.value === "[" ||
                (prev.value === "}" && prevWasBlockClose)
              ) {
                keepNewline = false;
              }
            } else if (SAFE_JOIN_AFTER.has(prev.value)) {
              keepNewline = false;
            } else if (prev.value === "}" && (prevWasBlockClose || SAFE_JOIN_AFTER_BRACE.has(value))) {
              keepNewline = false;
            } else if (SAFE_JOIN_BEFORE.has(value) && prev.value !== "++" && prev.value !== "--") {
              keepNewline = false;
            }
          }
        }

        if (keepNewline) {
          out += "\n";
        } else {
          const prevWord = prev.type === "ident" || prev.type === "num";
          const curWord = type === "ident" || type === "num";
          let needSpace = false;
          if (prevWord && curWord) {
            needSpace = true;
          } else if (
            prev.type === "num" &&
            value === "." &&
            !prev.value.includes(".") &&
            !/[eExXbBoO]/.test(prev.value)
          ) {
            needSpace = true;
          } else if (prev.value.endsWith("+") && value.startsWith("+")) {
            needSpace = true;
          } else if (prev.value.endsWith("-") && value.startsWith("-")) {
            needSpace = true;
          } else if (prev.value === "--" && value === ">") {
            needSpace = true;
          } else if (prev.value === "/" && (type === "regex" || value.startsWith("/") || value.startsWith("*"))) {
            needSpace = true;
          } else if (prev.value === "<" && value === "!") {
            needSpace = true;
          } else if ((pendingSpace || pendingNewline) && prev.type === "ident" && type === "regex") {
            needSpace = true;
          }
          if (needSpace) out += " ";
        }
      }
    }
    out += value;
    pendingNewline = false;
    pendingSpace = false;

    const curBrace = braceStack.length > 0 ? braceStack[braceStack.length - 1] : "block";
    let nextParenKind = null;
    let nextWasBlockClose = false;
    let nextSemiSafeToDrop = false;

    if (type === "ident") {
      const isPropName = Boolean(prev && prev.value === ".");
      canStartRegex = !isPropName && REGEX_PREFIX_KEYWORDS.has(value);
      if (!isPropName && value === "function") {
        const isDeclCtx =
          prev === null ||
          prev.value === ";" ||
          (prev.value === "{" && curBrace !== "obj") ||
          (prev.value === "}" && prevWasBlockClose);
        fnHeaderState = isDeclCtx ? "decl" : "expr";
      } else if (fnHeaderState !== null && prev && prev.value === "function") {
        // Keep fnHeaderState across optional function name identifier.
      } else {
        fnHeaderState = null;
      }
    } else if (type === "num" || type === "str" || type === "regex") {
      canStartRegex = false;
      fnHeaderState = null;
    } else {
      if (value === ";") {
        nextSemiSafeToDrop = !(
          prev === null ||
          (prev.value === ")" && (prevParenKind === "stmt" || prevParenKind === "block_head")) ||
          (prev.type === "ident" && (prev.value === "else" || prev.value === "do")) ||
          prev.value === ":" ||
          prev.value === ";"
        );
      }
      if (value === "(") {
        let pKind = "expr";
        if (prev && prev.type === "ident" && STMT_PAREN_KEYWORDS.has(prev.value)) pKind = "stmt";
        else if (prev && prev.type === "ident" && BLOCK_PAREN_KEYWORDS.has(prev.value)) pKind = "block_head";
        else if (fnHeaderState === "decl") pKind = "fn_decl";
        else if (fnHeaderState === "expr") pKind = "fn_expr";
        parenStack.push(pKind);
        canStartRegex = true;
        fnHeaderState = null;
      } else if (value === ")") {
        nextParenKind = parenStack.length > 0 ? parenStack.pop() : "expr";
        canStartRegex = nextParenKind === "stmt";
        fnHeaderState = null;
      } else if (value === "{") {
        let bKind = "obj";
        if (prev === null || prev.value === ";") {
          bKind = "block";
        } else if (prev.value === "{" && curBrace !== "obj") {
          bKind = "block";
        } else if (prev.value === "}" && prevWasBlockClose) {
          bKind = "block";
        } else if (prev.type === "ident" && BLOCK_HEAD_KEYWORDS.has(prev.value)) {
          bKind = "block";
        } else if (prev.value === ")" && (prevParenKind === "stmt" || prevParenKind === "block_head" || prevParenKind === "fn_decl")) {
          bKind = "block";
        } else if (prev.value === ")" && prevParenKind === "fn_expr") {
          bKind = "fn_expr_body";
        }
        braceStack.push(bKind);
        canStartRegex = true;
        fnHeaderState = null;
      } else if (value === "}") {
        const closedKind = braceStack.length > 0 ? braceStack.pop() : "block";
        nextWasBlockClose = closedKind === "block";
        canStartRegex = true;
        fnHeaderState = null;
      } else if (value === "]" || value === "++" || value === "--") {
        canStartRegex = false;
        fnHeaderState = null;
      } else {
        canStartRegex = true;
        fnHeaderState = null;
      }
    }
    prevParenKind = nextParenKind;
    prevWasBlockClose = nextWasBlockClose;
    prevSemiSafeToDrop = nextSemiSafeToDrop;
    prev = { type, value };
  }

  while (i < n) {
    const ch = s[i];
    const code = s.charCodeAt(i);

    if (ch === " " || ch === "\t" || ch === "\f" || ch === "\v") {
      pendingSpace = true;
      i += 1;
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      pendingNewline = true;
      if (ch === "\r" && s[i + 1] === "\n") i += 2;
      else i += 1;
      continue;
    }

    if (ch === "/" && s[i + 1] === "/") {
      i += 2;
      while (i < n && s[i] !== "\n" && s[i] !== "\r") i += 1;
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      i += 2;
      let sawNl = false;
      while (i < n && !(s[i] === "*" && s[i + 1] === "/")) {
        if (s[i] === "\n" || s[i] === "\r") sawNl = true;
        i += 1;
      }
      if (i < n) i += 2;
      if (sawNl) pendingNewline = true;
      else pendingSpace = true;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === "`") {
      const start = i;
      const quote = ch;
      i += 1;
      while (i < n) {
        const c = s[i];
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      emitToken("str", s.slice(start, i));
      continue;
    }

    if (ch === "/" && canStartRegex) {
      const start = i;
      i += 1;
      let inClass = false;
      while (i < n) {
        const c = s[i];
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === "[") {
          inClass = true;
        } else if (c === "]") {
          inClass = false;
        } else if (c === "/" && !inClass) {
          i += 1;
          while (i < n && isIdentStartCode(s.charCodeAt(i))) i += 1;
          break;
        } else if (c === "\n" || c === "\r") {
          break;
        }
        i += 1;
      }
      emitToken("regex", s.slice(start, i));
      continue;
    }

    if (isIdentStartCode(code)) {
      const start = i;
      i += 1;
      while (i < n && isIdentPartCode(s.charCodeAt(i))) i += 1;
      emitToken("ident", s.slice(start, i));
      continue;
    }

    if (isDigitCode(code) || (ch === "." && i + 1 < n && isDigitCode(s.charCodeAt(i + 1)))) {
      const start = i;
      if (
        ch === "0" &&
        (s[i + 1] === "x" || s[i + 1] === "X" || s[i + 1] === "b" || s[i + 1] === "B" || s[i + 1] === "o" || s[i + 1] === "O")
      ) {
        i += 2;
        while (i < n && isIdentPartCode(s.charCodeAt(i))) i += 1;
      } else {
        while (i < n && isDigitCode(s.charCodeAt(i))) i += 1;
        if (i < n && s[i] === ".") {
          i += 1;
          while (i < n && isDigitCode(s.charCodeAt(i))) i += 1;
        }
        if (i < n && (s[i] === "e" || s[i] === "E")) {
          i += 1;
          if (i < n && (s[i] === "+" || s[i] === "-")) i += 1;
          while (i < n && isDigitCode(s.charCodeAt(i))) i += 1;
        }
      }
      emitToken("num", s.slice(start, i));
      continue;
    }

    let matched = "";
    for (let k = 0; k < MULTI_CHAR_OPS.length; k++) {
      const op = MULTI_CHAR_OPS[k];
      if (s.startsWith(op, i)) {
        matched = op;
        break;
      }
    }
    if (matched) {
      i += matched.length;
      emitToken("punct", matched);
    } else {
      i += 1;
      emitToken("punct", ch);
    }
  }

  return out;
}

export function parseEspruinoVersion(fw) {
  const m = String(fw ?? "").match(/(\d+)v(\d+)(?:\.(\d+))?/);
  if (!m) return { major: 0, minor: 0, patch: 0, known: false };
  return {
    major: parseInt(m[1], 10),
    minor: parseInt(m[2], 10),
    patch: m[3] ? parseInt(m[3], 10) : 0,
    known: true,
  };
}

export function supportsTimedDeepSleep(fw) {
  const v = parseEspruinoVersion(fw);
  if (!v.known) return false;
  if (v.major > 2) return true;
  if (v.major === 2 && v.minor >= 30) return true;
  return v.major === 2 && v.minor === 29 && v.patch >= 500;
}

export function isNativeBadgeBoard(board) {
  return String(board ?? "").trim() === "EPAPER_BADGE";
}

export function isSupportedPolyfillBoard(board) {
  return /^ESP32C3(?:$|_)/i.test(String(board ?? "").trim());
}

export const PRE_FIRMWARE_MUTABLE_RE = /^(state\.json|guestbook\.json|gb_archive\.json|p_\d+\.img|flog0|flog1)$/;

export function findPreFirmwareMutableFiles(files, { ignoreBoot0 = false } = {}) {
  const list = Array.isArray(files) ? files : [];
  const bIdx = list.indexOf(".bootcde");
  const b0Idx = ignoreBoot0 ? -1 : list.indexOf(".boot0");
  const fwIndices = [bIdx, b0Idx].filter((x) => x >= 0);
  const earliestFw = fwIndices.length ? Math.min(...fwIndices) : -1;
  return earliestFw > 0 ? list.slice(0, earliestFw).filter((f) => PRE_FIRMWARE_MUTABLE_RE.test(f)) : [];
}

/**
 * Stateful character scanner that separates `\x02<JSON>\x03` frames from
 * line-delimited console logs and `ACK:<offset>` lines across chunk boundaries.
 */
export class RpcStreamParser {
  constructor({ onFrame = () => {}, onAck = () => {}, onNak = () => {}, onConsole = () => {}, onMalformed = () => {} } = {}) {
    this.onFrame = onFrame;
    this.onAck = onAck;
    this.onNak = onNak;
    this.onConsole = onConsole;
    this.onMalformed = onMalformed;
    this._inFrame = false;
    this._frameBuf = "";
    this._lineBuf = "";
  }

  _flushLine(raw) {
    const clean = String(raw || "");
    if (!clean) return;
    const ackOnly = clean.match(/^[>\s]*ACK:(\d+)\s*$/);
    if (ackOnly) {
      this.onAck(parseInt(ackOnly[1], 10));
      return;
    }
    const nakMatch = clean.match(/^[>\s]*NAK:(\d+):([A-Za-z0-9_-]+)/);
    if (nakMatch) {
      this.onConsole(clean);
      this.onNak(parseInt(nakMatch[1], 10), nakMatch[2]);
      return;
    }
    const m = clean.match(/ACK:(\d+)/);
    if (m) {
      this.onAck(parseInt(m[1], 10));
    }
    this.onConsole(clean);
  }

  feed(chunk) {
    if (!chunk) return;
    const text = String(chunk);
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (this._inFrame) {
        if (ch === "\x03") {
          const payload = this._frameBuf;
          this._frameBuf = "";
          this._inFrame = false;
          try {
            const obj = JSON.parse(payload);
            this.onFrame(obj);
          } catch (err) {
            this.onMalformed(payload, err);
          }
        } else if (ch === "\x02") {
          if (this._frameBuf) {
            this.onMalformed(this._frameBuf, new Error("Truncated frame"));
          }
          this._frameBuf = "";
        } else {
          this._frameBuf += ch;
          if (this._frameBuf.length > 65536) {
            this._frameBuf = "";
            this._inFrame = false;
          }
        }
      } else if (ch === "\x02") {
        this._inFrame = true;
        this._frameBuf = "";
      } else if (ch === "\x03") {
        // Ignore stray ETX outside frame.
      } else if (ch === "\r" || ch === "\n") {
        if (this._lineBuf.length > 0) {
          const line = this._lineBuf;
          this._lineBuf = "";
          this._flushLine(line);
        }
      } else {
        this._lineBuf += ch;
        if (this._lineBuf.length > 4096) {
          const overflow = this._lineBuf;
          this._lineBuf = "";
          this._flushLine(overflow);
        }
      }
    }
  }
}

export async function withScreenWakeLock(fn, nav = typeof navigator !== "undefined" ? navigator : null) {
  let lock = null;
  try {
    if (nav && nav.wakeLock && typeof nav.wakeLock.request === "function") {
      lock = await nav.wakeLock.request("screen");
    }
  } catch {
    lock = null;
  }
  try {
    return await fn();
  } finally {
    if (lock && typeof lock.release === "function") {
      try {
        await lock.release();
      } catch {
        // Ignore release errors when tab hidden/unloaded.
      }
    }
  }
}

function configureUartFilters(uart) {
  if (!uart || !uart.optionsBluetooth) return;
  const filters = uart.optionsBluetooth.filters;
  if (Array.isArray(filters) && !filters.some((f) => f && f.namePrefix === "Badge")) {
    filters.unshift({ namePrefix: "Badge" });
  }
}

/**
 * Creates a badge transport over either Espruino UART (Web Bluetooth / Web Serial)
 * or a raw connection object `{ write(str, cb), on(ev, fn), close() }`.
 */
export function createBadgeTransport({
  uart = undefined,
  customConnection = null,
  chunkSizeRaw = MAX_CHUNK_RAW,
  ackTimeoutMs = 4500,
  rpcTimeoutMs = 9000,
  writeTimeoutMs = 20000,
  maxRetries = 5,
} = {}) {
  const activeUart = uart === undefined && !customConnection ? createWebUartDriver() : uart;
  let conn = customConnection || null;
  let nextRpcId = 1;
  let connectedMode = customConnection ? "custom" : "disconnected";
  const pendingRpc = new Map();
  const pendingWrites = new Set();
  let ackWaiter = null;
  let transferBusy = false;
  let transferIdlePromise = Promise.resolve();
  let resolveTransferIdle = null;
  let writeChain = Promise.resolve();
  let queuedLedFx = null;
  let ledFxInFlight = false;
  const stateListeners = new Set();

  function rejectPendingOnClose(reason = "Badge disconnected") {
    queuedLedFx = null;
    ledFxInFlight = false;
    for (const [id, entry] of pendingRpc) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pendingRpc.delete(id);
    }
    if (ackWaiter) {
      const w = ackWaiter;
      ackWaiter = null;
      clearTimeout(w.timer);
      w.reject(new Error(reason));
    }
    for (const rejectWrite of Array.from(pendingWrites)) {
      pendingWrites.delete(rejectWrite);
      rejectWrite(new Error(reason));
    }
    if (resolveTransferIdle) {
      const done = resolveTransferIdle;
      resolveTransferIdle = null;
      transferIdlePromise = Promise.resolve();
      done();
    }
    writeChain = Promise.resolve();
  }

  const parser = new RpcStreamParser({
    onFrame(obj) {
      if (obj && typeof obj.id === "number" && pendingRpc.has(obj.id)) {
        const entry = pendingRpc.get(obj.id);
        pendingRpc.delete(obj.id);
        clearTimeout(entry.timer);
        if (obj.ok === false && entry.reject) {
          const rawErr = obj.error || obj.err || "Badge RPC error";
          const msg = rawErr === "NO_FUGU"
            ? "Fugu app is not running on badge yet. Open Setup Badge and click Setup Badge."
            : rawErr;
          entry.reject(new Error(msg));
        } else {
          entry.resolve(obj);
        }
      }
      for (const fn of stateListeners) fn({ type: "frame", data: obj });
    },
    onAck(offset) {
      if (ackWaiter && offset === ackWaiter.expectedOffset) {
        const w = ackWaiter;
        ackWaiter = null;
        clearTimeout(w.timer);
        w.resolve(offset);
      }
    },
    onNak(offset, reason) {
      if (ackWaiter) {
        const w = ackWaiter;
        ackWaiter = null;
        clearTimeout(w.timer);
        w.reject(new Error(`Chunk NAK:${offset}:${reason}`));
      }
    },
    onConsole(line) {
      emitConsole(line);
    },
  });

  function emitConsole(line) {
    for (const fn of stateListeners) fn({ type: "console", line });
  }

  function attachConnection(c, label) {
    conn = c;
    connectedMode = label;
    writeChain = Promise.resolve();
    queuedLedFx = null;
    ledFxInFlight = false;
    let closed = false;
    if (conn && typeof conn.on === "function") {
      conn.on("data", (d) => {
        if (conn === c) parser.feed(d);
      });
      conn.on("close", () => {
        if (closed) return;
        closed = true;
        if (conn !== c) return;
        connectedMode = "disconnected";
        conn = null;
        rejectPendingOnClose("Badge disconnected");
        for (const fn of stateListeners) fn({ type: "close" });
      });
    }
    for (const fn of stateListeners) fn({ type: "connect", mode: label });
    return label;
  }

  if (customConnection) {
    attachConnection(customConnection, "mock");
  }

  function rawWrite(str, { timeoutMs = writeTimeoutMs } = {}) {
    if (!conn) return Promise.reject(new Error("Not connected to badge"));
    let settled = false;
    let timer = null;
    let abortCtrl = null;
    let resolveOuter;
    let rejectOuter;
    const outer = new Promise((resolve, reject) => {
      resolveOuter = resolve;
      rejectOuter = reject;
    });
    const finishResolve = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      pendingWrites.delete(finishReject);
      resolveOuter();
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (abortCtrl && !abortCtrl.signal.aborted) {
        try {
          abortCtrl.abort();
        } catch {
          // Ignore abort errors.
        }
      }
      pendingWrites.delete(finishReject);
      rejectOuter(err);
    };
    pendingWrites.add(finishReject);
    if (typeof timeoutMs === "number" && timeoutMs > 0) {
      timer = setTimeout(() => {
        finishReject(new Error(`Badge write timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }

    const runWrite = () => {
      if (settled) return Promise.resolve();
      if (!conn) {
        finishReject(new Error("Not connected to badge"));
        return Promise.resolve();
      }
      return new Promise((doneChain) => {
        let chainDone = false;
        const releaseChain = () => {
          if (chainDone) return;
          chainDone = true;
          doneChain();
        };
        const onOk = () => {
          finishResolve();
          releaseChain();
        };
        const onErr = (err) => {
          finishReject(err);
          releaseChain();
        };
        if (conn.supportsAbort && typeof AbortController === "function") {
          abortCtrl = new AbortController();
          try {
            Promise.resolve(conn.write(str, { signal: abortCtrl.signal })).then(onOk, onErr);
          } catch (err) {
            onErr(err);
          }
          // Ensure chain releases even if caller rejects via disconnect/timeout.
          outer.catch(() => releaseChain());
          return;
        }
        try {
          if (conn.write.length >= 2) {
            Promise.resolve(conn.write(str, onOk)).catch(onErr);
          } else {
            Promise.resolve(conn.write(str)).then(onOk, onErr);
          }
        } catch (err) {
          onErr(err);
        }
        // Legacy/mock connections without AbortSignal keep bounded timeout recovery.
        outer.catch(() => releaseChain());
      });
    };

    const next = writeChain.then(runWrite, runWrite);
    writeChain = next.catch(() => {});
    return outer;
  }

  async function connect(portMode = "ble", { beforeOpen, serialPort, signal } = {}) {
    if (customConnection) return attachConnection(customConnection, "mock");
    if (!activeUart) throw new Error("Web Bluetooth / Web Serial driver is unavailable");
    configureUartFilters(activeUart);
    try {
      activeUart.ports =
        portMode === "ble"
          ? ["Web Bluetooth"]
          : portMode === "serial"
            ? ["Web Serial"]
            : ["Web Bluetooth", "Web Serial"];
    } catch {
      // Ignore read-only ports property on custom drivers.
    }
    const connectOpts = { mode: portMode };
    if (beforeOpen) connectOpts.beforeOpen = beforeOpen;
    if (serialPort) connectOpts.serialPort = serialPort;
    if (signal) connectOpts.signal = signal;
    const c = await activeUart.connectAsync(connectOpts);
    return attachConnection(c, portMode);
  }

  async function disconnect({ timeoutMs = 1500 } = {}) {
    const activeConn = conn;
    const inflightWrites = writeChain;
    conn = null;
    connectedMode = "disconnected";
    rejectPendingOnClose("Badge disconnected");
    if (!activeConn) return;
    for (const fn of stateListeners) fn({ type: "close" });

    let closeEventPromise = Promise.resolve();
    if (typeof activeConn.on === "function") {
      let resolved = false;
      closeEventPromise = new Promise((resolve) => {
        activeConn.on("close", () => {
          if (!resolved) {
            resolved = true;
            resolve();
          }
        });
      });
    }

    let closeCallPromise = Promise.resolve();
    if (typeof activeConn.close === "function") {
      try {
        closeCallPromise = Promise.resolve(activeConn.close());
      } catch {
        closeCallPromise = Promise.resolve();
      }
    }

    const waitClose = Promise.allSettled([
      closeCallPromise,
      closeEventPromise,
      inflightWrites,
    ]);
    await Promise.race([
      waitClose,
      new Promise((resolve) => {
        const t = setTimeout(resolve, timeoutMs);
        if (t && typeof t.unref === "function") t.unref();
      }),
    ]);
  }

  async function rpc(op, params = {}, customTimeoutMs = rpcTimeoutMs, opts = {}) {
    const effectiveTimeoutMs =
      typeof customTimeoutMs === "number" && customTimeoutMs > 0 ? customTimeoutMs : rpcTimeoutMs;
    if (opts && opts.waitForTransfer) {
      while (transferBusy) {
        if (!conn || connectedMode === "disconnected") {
          throw new Error("Badge disconnected");
        }
        await transferIdlePromise;
      }
      if (!conn || connectedMode === "disconnected") {
        throw new Error("Badge disconnected");
      }
    }
    const id = nextRpcId++;
    const payload = toAsciiJson({ ...params, op, id });
    const body =
      opts && opts.compact
        ? `global.FUGU&&FUGU.rpc(${payload})`
        : `!global.FUGU?print("\\x02{\\"id\\":${id},\\"ok\\":false,\\"err\\":\\"NO_FUGU\\"}\\x03"):FUGU.rpc(${payload})`;
    const fullLine = `\x10${body}\n`;
    if (connectedMode === "serial" && fullLine.length > SERIAL_FALLBACK_THRESHOLD) {
      return withSerialStageLock(async () => {
        await stageSerialCommand(body, serialStageTimeout(effectiveTimeoutMs));
        try {
          return await sendPendingRpc(id, SERIAL_STAGE_EXEC_LINE, effectiveTimeoutMs, `RPC ${op} timed out after ${effectiveTimeoutMs}ms`);
        } catch (err) {
          await cleanupSerialStageQueue();
          throw err;
        }
      });
    }
    return sendPendingRpc(id, fullLine, effectiveTimeoutMs, `RPC ${op} timed out after ${effectiveTimeoutMs}ms`);
  }

  function sendPendingRpc(id, wireLine, timeoutMs, timeoutMsg, writeBudgetMs = null) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pendingRpc.has(id)) {
          pendingRpc.delete(id);
          reject(new Error(timeoutMsg));
        }
      }, timeoutMs);
      pendingRpc.set(id, { resolve, reject, timer });
      const wOpts = writeBudgetMs !== null ? { timeoutMs: writeBudgetMs } : undefined;
      rawWrite(wireLine, wOpts).catch((err) => {
        if (pendingRpc.has(id)) {
          clearTimeout(timer);
          pendingRpc.delete(id);
          reject(err);
        }
      });
    });
  }

  function formatLedFxCmd(fxKind, fxOpts) {
    const body = `global.FUGU&&FUGU.fx(${toAsciiJson(fxKind)},${toAsciiJson(fxOpts)})`;
    return { body, cmd: `\x10${body}\n` };
  }

  function writeLedFxCmd(body, cmd) {
    if (connectedMode === "serial" && cmd.length > SERIAL_FALLBACK_THRESHOLD) {
      return withSerialStageLock(async () => {
        await stageSerialCommand(body, serialStageTimeout(writeTimeoutMs));
        try {
          await rawWrite(SERIAL_STAGE_EXEC_LINE);
        } catch (err) {
          await cleanupSerialStageQueue();
          throw err;
        }
      });
    }
    return rawWrite(cmd);
  }

  function sendLedFx(kind, opts = {}, deliveryOpts = {}) {
    if (!conn || connectedMode === "disconnected" || transferBusy) {
      if (transferBusy) queuedLedFx = null;
      return Promise.resolve(false);
    }
    const cleanKind = String(kind || "ble");
    const cleanOpts = opts && typeof opts === "object" ? { ...opts } : {};
    if (deliveryOpts && deliveryOpts.coalesce === false) {
      queuedLedFx = null;
      const { body, cmd } = formatLedFxCmd(cleanKind, cleanOpts);
      return writeLedFxCmd(body, cmd).then(() => true);
    }
    queuedLedFx = {
      kind: cleanKind,
      opts: cleanOpts,
    };
    if (ledFxInFlight) {
      return Promise.resolve(true);
    }
    ledFxInFlight = true;
    function flushLedFx() {
      const nextFx = queuedLedFx;
      queuedLedFx = null;
      if (!nextFx || !conn || connectedMode === "disconnected" || transferBusy) {
        queuedLedFx = null;
        ledFxInFlight = false;
        return Promise.resolve(false);
      }
      const { body, cmd } = formatLedFxCmd(nextFx.kind, nextFx.opts);
      return writeLedFxCmd(body, cmd).then(
        () => {
          if (queuedLedFx && conn && connectedMode !== "disconnected" && !transferBusy) {
            return flushLedFx();
          }
          if (transferBusy) queuedLedFx = null;
          ledFxInFlight = false;
          return true;
        },
        () => {
          queuedLedFx = null;
          ledFxInFlight = false;
          return false;
        }
      );
    }
    return flushLedFx();
  }

  let serialStageChain = Promise.resolve();
  function withSerialStageLock(fn) {
    const run = serialStageChain.then(fn, fn);
    serialStageChain = run.catch(() => {});
    return run;
  }

  function serialStageTimeout(outerTimeoutMs) {
    return ackTimeoutMs >= 1000
      ? Math.max(ackTimeoutMs, 6000)
      : Math.min(outerTimeoutMs, Math.max(ackTimeoutMs, 1000));
  }

  async function cleanupSerialStageQueue() {
    if (conn && connectedMode !== "disconnected") {
      await rawWrite("\x10delete global.__q\n", { timeoutMs: Math.min(writeTimeoutMs, 1500) }).catch(() => {});
    }
  }

  async function stageSerialCommand(body, stageTimeoutMs = ackTimeoutMs) {
    const bytes = strToUint8(body);
    const step = 45; // 60 Base64 chars -> <= 106B wire line inside 128B RX FIFO
    let idx = 0;
    try {
      for (let off = 0; off < bytes.length; off += step) {
        const b64 = toBase64(bytes.subarray(off, Math.min(off + step, bytes.length)));
        const assign = idx === 0 ? `global.__q=[atob("${b64}")]` : `global.__q[${idx}]=atob("${b64}")`;
        idx += 1;
        await sendAckLine(`\x10${assign};print("\\nACK:${idx}")\n`, idx, stageTimeoutMs);
      }
    } catch (err) {
      await cleanupSerialStageQueue();
      throw err;
    }
  }

  async function sendAckLine(cmd, expectedOffset, customTimeoutMs = ackTimeoutMs, maxAttempts = maxRetries) {
    if (connectedMode === "serial" && cmd.length > SERIAL_FALLBACK_THRESHOLD) {
      const body = cmd.replace(/^\x10/, "").replace(/\n$/, "");
      return withSerialStageLock(async () => {
        let attempt = 0;
        const stTimeout = serialStageTimeout(customTimeoutMs);
        while (true) {
          let staged = false;
          try {
            await stageSerialCommand(body, stTimeout);
            staged = true;
            return await sendAckLine(SERIAL_STAGE_EXEC_LINE, expectedOffset, customTimeoutMs, 1);
          } catch (err) {
            attempt += 1;
            if (!conn || connectedMode === "disconnected" || attempt >= maxAttempts) {
              if (staged) await cleanupSerialStageQueue();
              throw err;
            }
            await rawWrite("\x03\x10\n", { timeoutMs: Math.min(writeTimeoutMs, 1500) }).catch(() => {});
          }
        }
      });
    }
    let attempt = 0;
    while (true) {
      try {
        return await new Promise((resolve, reject) => {
          let settled = false;
          const waiter = {
            expectedOffset,
            timer: null,
            resolve(val) {
              if (settled) return;
              settled = true;
              if (waiter.timer !== null) {
                clearTimeout(waiter.timer);
                waiter.timer = null;
              }
              if (ackWaiter === waiter) ackWaiter = null;
              resolve(val);
            },
            reject(err) {
              if (settled) return;
              settled = true;
              if (waiter.timer !== null) {
                clearTimeout(waiter.timer);
                waiter.timer = null;
              }
              if (ackWaiter === waiter) ackWaiter = null;
              reject(err);
            },
          };
          ackWaiter = waiter;
          rawWrite(cmd).then(
            () => {
              if (!settled && ackWaiter === waiter) {
                waiter.timer = setTimeout(() => {
                  waiter.reject(new Error(`Chunk ACK:${expectedOffset} timeout`));
                }, customTimeoutMs);
              }
            },
            (err) => {
              waiter.reject(err);
            }
          );
        });
      } catch (err) {
        attempt += 1;
        if (!conn || attempt >= maxAttempts) throw err;
      }
    }
  }

  async function withTransferLock(fn) {
    if (transferBusy) {
      throw new Error("Another badge transfer is already in progress.");
    }
    transferBusy = true;
    transferIdlePromise = new Promise((resolve) => {
      resolveTransferIdle = resolve;
    });
    try {
      return await fn();
    } finally {
      transferBusy = false;
      const done = resolveTransferIdle;
      resolveTransferIdle = null;
      transferIdlePromise = Promise.resolve();
      if (done) done();
    }
  }

  async function _writeChunkedViaFugu(bytes, { name = "porthole", direct = 1, editNum = undefined, ephemeral = false, onProgress = () => {} } = {}) {
    const arr = bytes instanceof Uint8Array ? bytes : strToUint8(String(bytes));
    const step = Math.min(chunkSizeRaw, connectedMode === "serial" ? SERIAL_CHUNK_RAW : MAX_CHUNK_RAW);
    const firstChunkTimeoutMs = ackTimeoutMs >= 1000 ? Math.max(ackTimeoutMs, 10000) : Math.max(ackTimeoutMs, ackTimeoutMs * 2);
    await withScreenWakeLock(async () => {
      const startReq = { name, size: arr.length };
      if (direct) startReq.direct = 1;
      if (Number.isInteger(editNum) && editNum >= 0) startReq.editNum = editNum;
      if (ephemeral) startReq.ephemeral = 1;
      await rpc("wr_start", startReq, Math.max(rpcTimeoutMs, 15000));
      onProgress(0, arr.length);
      try {
        for (let off = 0; off < arr.length; off += step) {
          const slice = arr.subarray(off, Math.min(off + step, arr.length));
          const b64 = toBase64(slice);
          const crc = crc32Bytes(slice);
          const endOff = off + slice.length;
          await sendAckLine(`\x10FUGU.wr(${off},"${b64}",${slice.length},${crc})\n`, endOff, off === 0 ? firstChunkTimeoutMs : ackTimeoutMs);
          onProgress(endOff, arr.length);
        }
      } catch (err) {
        if (conn && connectedMode !== "disconnected") {
          await rpc("wr_abort", {}, Math.min(rpcTimeoutMs, 2500)).catch(() => {});
        }
        throw err;
      }
    });
  }

  function writeChunkedViaFugu(bytes, opts = {}) {
    return withTransferLock(() => _writeChunkedViaFugu(bytes, opts));
  }

  async function _writeRawStorageFile(filename, data, { onProgress = () => {} } = {}) {
    const arr = data instanceof Uint8Array ? data : strToUint8(String(data));
    const step = Math.min(chunkSizeRaw, connectedMode === "serial" ? SERIAL_CHUNK_RAW : MAX_CHUNK_RAW);
    const firstChunkTimeoutMs = ackTimeoutMs >= 1000 ? Math.max(ackTimeoutMs, 10000) : Math.max(ackTimeoutMs, ackTimeoutMs * 2);
    const safeFilename = toAsciiJson(String(filename));
    await withScreenWakeLock(async () => {
      onProgress(0, arr.length);
      if (arr.length <= step) {
        if (arr.length === 0) return;
        const b64 = toBase64(arr);
        const crc = crc32Bytes(arr);
        const cmd = `\x10(function(){var d=E.toUint8Array(atob("${b64}"));if(d.length===${arr.length}&&E.CRC32(d)===${crc}&&require("Storage").write(${safeFilename},d,0,${arr.length}))print("\\nACK:"+(${arr.length}));})()\n`;
        await sendAckLine(cmd, arr.length, firstChunkTimeoutMs);
        onProgress(arr.length, arr.length);
        return;
      }
      const setupCmd = `\x10(function(){var s=require("Storage"),f=${safeFilename},sz=${arr.length};global.__fw=function(o,b,l,c){var d=E.toUint8Array(atob(b)),ok=0;if(d.length===l&&E.CRC32(d)===c){if(o===0){ok=s.write(f,d,0,sz);}else{try{ok=s.write(f,d,o);}catch(e){}if(!ok){var r=s.read(f,o,l);ok=!!(r&&r.length===l&&E.CRC32(E.toUint8Array(r))===c);}}}if(ok)print("\\nACK:"+(o+l));};print("\\nACK:0");})()\n`;
      await sendAckLine(setupCmd, 0, firstChunkTimeoutMs);
      let completed = false;
      try {
        for (let off = 0; off < arr.length; off += step) {
          const slice = arr.subarray(off, Math.min(off + step, arr.length));
          const b64 = toBase64(slice);
          const crc = crc32Bytes(slice);
          const endOff = off + slice.length;
          const cmd = `\x10__fw(${off},"${b64}",${slice.length},${crc})\n`;
          await sendAckLine(cmd, endOff, off === 0 ? firstChunkTimeoutMs : ackTimeoutMs);
          onProgress(endOff, arr.length);
        }
        completed = true;
      } finally {
        if (conn && connectedMode !== "disconnected") {
          if (completed && connectedMode === "serial") {
            await sendAckLine('\x10delete global.__fw;print("\\nACK:0")\n', 0, Math.min(writeTimeoutMs, 2500), 1).catch(() => {});
          } else {
            await rawWrite("\x10delete global.__fw\n", { timeoutMs: Math.min(writeTimeoutMs, 2000) }).catch(() => {});
          }
        }
      }
    });
  }

  function writeRawStorageFile(filename, data, opts = {}) {
    return withTransferLock(() => _writeRawStorageFile(filename, data, opts));
  }

  async function _readRawStorageFile(
    filename,
    {
      chunkBytes = 512,
      encoding = "text",
      maxBytes = Infinity,
      stopAt0xFF = false,
      deadline = Infinity,
      onProgress = () => {},
    } = {}
  ) {
    const isBase64 = encoding === "base64" || encoding === "bytes" || encoding === "binary";
    const maxChunk = isBase64 ? MAX_CHUNK_RAW : 512;
    const step = Math.max(16, Math.min(maxChunk, Number.isInteger(chunkBytes) ? chunkBytes : maxChunk));
    const qFn = toAsciiJson(String(filename));
    const limit = Number.isFinite(maxBytes) && maxBytes >= 0 ? maxBytes : Infinity;
    let off = 0;

    if (isBase64) {
      const chunks = [];
      while (off < limit) {
        const want = Number.isFinite(limit) ? Math.min(step, limit - off) : step;
        let decoded = null;
        let lastErr = null;
        for (let attempt = 0; attempt <= 2; attempt++) {
          if (Date.now() >= deadline) {
            throw new Error(`Read of ${filename} timed out`);
          }
          const remChunk = Number.isFinite(deadline)
            ? Math.max(200, Math.min(rpcTimeoutMs, deadline - Date.now()))
            : rpcTimeoutMs;
          try {
            const cid = nextRpcId++;
            const res = await sendCompactFramed(
              `\x10var d=require("Storage").read(${qFn},${off},${want});print("\\x02"+JSON.stringify({id:${cid},b:d?btoa(d):""})+"\\x03")\n`,
              cid,
              remChunk
            );
            if (!res || res.ok === false || typeof res.b !== "string") {
              throw new Error(`Failed reading ${filename} at ${off}`);
            }
            const raw = res.b ? fromBase64(res.b) : new Uint8Array(0);
            if (typeof res.n === "number" && raw.length !== res.n) {
              throw new Error(`Chunk length mismatch reading ${filename} at ${off}: ${raw.length} != ${res.n}`);
            }
            if (raw.length > want) {
              throw new Error(`Oversized chunk reading ${filename} at ${off}: ${raw.length} > ${want}`);
            }
            decoded = raw;
            if (raw.length === want || !Number.isFinite(limit) || attempt >= 2) {
              break;
            }
            lastErr = new Error(`Short chunk reading ${filename} at ${off}: ${raw.length} < ${want}`);
          } catch (err) {
            lastErr = err;
            if (!conn || connectedMode === "disconnected" || attempt >= 2) {
              throw err;
            }
            if (/timed out/i.test(String(err && err.message ? err.message : err))) {
              await rawWrite("\x03\x10\n", { timeoutMs: Math.min(2000, remChunk) }).catch(() => {});
            }
          }
        }
        if (!decoded || decoded.length === 0) {
          if (lastErr && off === 0 && Number.isFinite(limit) && limit > 0) throw lastErr;
          break;
        }
        chunks.push(decoded);
        off += decoded.length;
        onProgress(off, Number.isFinite(limit) ? limit : off);
        if (decoded.length < want) break;
      }
      const out = new Uint8Array(off);
      let cursor = 0;
      for (let i = 0; i < chunks.length; i++) {
        out.set(chunks[i], cursor);
        cursor += chunks[i].length;
      }
      return out;
    }

    let text = "";
    while (off < limit) {
      if (Date.now() >= deadline) {
        throw new Error(`Read of ${filename} timed out`);
      }
      const want = Number.isFinite(limit) ? Math.min(step, limit - off) : step;
      const remChunk = Number.isFinite(deadline)
        ? Math.max(200, Math.min(rpcTimeoutMs, deadline - Date.now()))
        : rpcTimeoutMs;
      const res = await sendFramedEval(
        stopAt0xFF
          ? (id) =>
              `(function(){var S=require("Storage"),c=S.read(${qFn},${off},${want});if(!c||!c.length)return{ok:true,id:${id},d:"",n:0,eof:true};var zi=c.indexOf("\\xff"),eof=zi>=0||c.length<${want},rawLen=c.length;if(zi>=0)c=c.slice(0,zi);return{ok:true,id:${id},d:c,n:rawLen,eof:eof};})()`
          : (id) =>
              `(function(){var S=require("Storage"),c=S.read(${qFn},${off},${want});if(!c||!c.length)return{ok:true,id:${id},d:"",n:0,eof:true};return{ok:true,id:${id},d:c,n:c.length,eof:c.length<${want}};})()`,
        remChunk
      );
      if (!res || res.ok === false || typeof res.d !== "string") {
        throw new Error(`Failed reading ${filename} at ${off}`);
      }
      text += res.d;
      const advance = typeof res.n === "number" ? res.n : res.d.length;
      off += advance;
      onProgress(off, Number.isFinite(limit) ? limit : off);
      if (res.eof || advance <= 0) break;
    }
    return text;
  }

  function readRawStorageFile(filename, opts = {}) {
    return withTransferLock(() => withScreenWakeLock(() => _readRawStorageFile(filename, opts)));
  }

  async function _readStorageJsonNormalized(fn) {
    const qn = toAsciiJson(fn);
    const meta = await sendFramedEval(
      (id) =>
        `(function(){var s=require("Storage"),h=s.read(${qn},0,1);if(h===undefined)return{ok:true,id:${id},exists:false};var d=s.readJSON(${qn},true);if(d===undefined)return{ok:true,id:${id},exists:true,valid:false};global.__FUGU_J__=JSON.stringify(d);return{ok:true,id:${id},exists:true,valid:true,len:global.__FUGU_J__.length};})()`
    );
    if (!meta || !meta.exists) {
      return { exists: false, valid: false, data: null, rawJson: null };
    }
    if (!meta.valid) {
      return { exists: true, valid: false, data: null, rawJson: null };
    }
    let out = "";
    try {
      const len = typeof meta.len === "number" ? meta.len : 0;
      for (let off = 0; off < len; off += 512) {
        const r = await sendFramedEval(
          (id) => `(function(){var j=global.__FUGU_J__||"";return{ok:true,id:${id},d:j.slice(${off},${off + 512})};})()`
        );
        out += r && typeof r.d === "string" ? r.d : "";
      }
    } finally {
      await sendFramedEval(
        (id) => `(function(){delete global.__FUGU_J__;return{ok:true,id:${id}};})()`
      ).catch(() => {});
    }
    try {
      const parsed = JSON.parse(out);
      return { exists: true, valid: true, data: parsed, rawJson: out };
    } catch {
      return { exists: true, valid: false, data: null, rawJson: null };
    }
  }

  async function sendFramedEval(buildExpr, timeoutMs = rpcTimeoutMs) {
    const id = nextRpcId++;
    const body = `print("\\x02"+JSON.stringify(${buildExpr(id)})+"\\x03")`;
    const fullLine = `\x10${body}\n`;
    const wBudget = Math.min(writeTimeoutMs, timeoutMs);
    if (connectedMode === "serial" && fullLine.length > SERIAL_FALLBACK_THRESHOLD) {
      return withSerialStageLock(async () => {
        await stageSerialCommand(body, serialStageTimeout(timeoutMs));
        try {
          return await sendPendingRpc(id, SERIAL_STAGE_EXEC_LINE, timeoutMs, "Badge probe timed out", wBudget);
        } catch (err) {
          await cleanupSerialStageQueue();
          throw err;
        }
      });
    }
    return sendPendingRpc(id, fullLine, timeoutMs, "Badge probe timed out", wBudget);
  }

  function rollingFileDigest(arr) {
    let acc = 0;
    for (let off = 0; off < arr.length; off += 512) {
      const slice = arr.subarray(off, Math.min(off + 512, arr.length));
      const partCrc = crc32Bytes(slice);
      acc = ((((acc << 5) - acc) >>> 0) ^ (partCrc >>> 0)) >>> 0;
    }
    return acc >>> 0;
  }

  async function readFlashRollingDigest(filename, { gc = false } = {}) {
    const safeName = toAsciiJson(String(filename));
    const gcExpr = gc ? 'if(typeof process!="undefined"&&process.memory)process.memory(true);' : "";
    const digestTimeoutMs = rpcTimeoutMs >= 1000 ? Math.max(rpcTimeoutMs, 10000) : Math.max(rpcTimeoutMs, rpcTimeoutMs * 2);
    const runOnce = () =>
      sendFramedEval(
        (id) =>
          `(function(){var S=require("Storage"),o=0,a=0,c;while((c=S.read(${safeName},o,512))&&c.length){a=((((a<<5)-a)>>>0)^(typeof E.CRC32==="function"?E.CRC32(E.toUint8Array(c)):0))>>>0;o+=c.length;if(c.length<512)break;}${gcExpr}return{ok:true,id:${id},len:o,acc:a};})()`,
        digestTimeoutMs
      );
    try {
      return await runOnce();
    } catch (err) {
      if (!err || !/timed out/i.test(String(err.message || err)) || connectedMode === "disconnected" || !conn) {
        throw err;
      }
      await rawWrite("\x03\x10\n", { timeoutMs: Math.min(2000, digestTimeoutMs) }).catch(() => {});
      return runOnce();
    }
  }

  async function verifyFlashFileCrc(filename, expectedBytes) {
    const arr = expectedBytes instanceof Uint8Array ? expectedBytes : strToUint8(String(expectedBytes));
    const expectedLen = arr.length;
    const expectedAcc = rollingFileDigest(arr);
    const res = await readFlashRollingDigest(filename, { gc: true });
    if (!res || res.len !== expectedLen || (expectedLen > 0 && res.acc !== expectedAcc)) {
      throw new Error(`Flash CRC mismatch on ${filename} after upload; please retry Install.`);
    }
  }

  function sendCompactFramed(cmdStr, id, timeoutMs = rpcTimeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pendingRpc.has(id)) {
          pendingRpc.delete(id);
          reject(new Error("Badge probe timed out"));
        }
      }, timeoutMs);
      pendingRpc.set(id, { resolve, reject, timer });
      rawWrite(cmdStr, {
        timeoutMs: Math.min(writeTimeoutMs, timeoutMs),
      }).catch((err) => {
        if (pendingRpc.has(id)) {
          clearTimeout(timer);
          pendingRpc.delete(id);
          reject(err);
        }
      });
    });
  }

  async function sendCompactFramedWithRecovery(buildCmd, timeoutMs = rpcTimeoutMs) {
    const runOnce = () => {
      const id = nextRpcId++;
      return sendCompactFramed(buildCmd(id), id, timeoutMs);
    };
    try {
      return await runOnce();
    } catch (err) {
      if (!err || !/timed out/i.test(String(err.message || err)) || connectedMode === "disconnected" || !conn) {
        throw err;
      }
      await rawWrite("\x03\x10\n", { timeoutMs: Math.min(2000, timeoutMs) }).catch(() => {});
      return runOnce();
    }
  }

  async function probeBadgeStatus(timeoutMs = rpcTimeoutMs) {
    const runProbe = async () => {
      const fast = await sendRawProbe(nextRpcId++, timeoutMs);
      if (fast && !fast._fb) {
        return {
          ok: true,
          id: fast.id,
          fw: fast.fw || "",
          board: fast.board || "",
          hasBadge: Boolean(fast.hasBadge),
          hasPolyfill: Boolean(fast.hasPolyfill),
          hasFugu: Boolean(fast.hasFugu),
        };
      }
      return sendFramedEval(
        (id) =>
          `{ok:true,id:${id},fw:typeof process!="undefined"?process.version||"":"",board:(typeof process!="undefined"&&process.env&&process.env.BOARD)||"",hasBadge:typeof Badge!="undefined",hasPolyfill:!!(typeof Badge!="undefined"&&Badge._fuguPolyfill),hasFugu:typeof FUGU!="undefined"}`,
        timeoutMs
      );
    };
    try {
      return await runProbe();
    } catch (err) {
      if (!err || !/timed out/i.test(String(err.message || err)) || connectedMode === "disconnected" || !conn) {
        throw err;
      }
      await rawWrite("\x03\x10\n", { timeoutMs: Math.min(2000, timeoutMs) }).catch(() => {});
      return runProbe();
    }
  }

  function sendRawProbe(id, timeoutMs = rpcTimeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pendingRpc.has(id)) {
          pendingRpc.delete(id);
          reject(new Error("Badge probe timed out"));
        }
      }, timeoutMs);
      pendingRpc.set(id, { resolve, reject, timer });
      rawWrite(
        `\x10global.FUGU&&FUGU.d?FUGU.d(${id}):print("\\x02{\\"ok\\":true,\\"id\\":${id},\\"_fb\\":1}\\x03")\n`,
        { timeoutMs: Math.min(writeTimeoutMs, timeoutMs) }
      ).catch((err) => {
        if (pendingRpc.has(id)) {
          clearTimeout(timer);
          pendingRpc.delete(id);
          reject(err);
        }
      });
    });
  }

  async function probeDeviceDiagnostics(timeoutMs = Math.max(rpcTimeoutMs, 8000)) {
    const buildExpr = (id) =>
      `(function(){var S=require("Storage"),p=process,n=p.env||{},b=global.Badge,f=global.FUGU,d="";try{if(f&&f._diag)return f._diag(${id})}catch(e){d=""+e}return{ok:true,id:${id},fw:p.version||"",board:n.BOARD||"",mem:p.memory(),free:S.getFree(),files:S.list(),hasBadge:!!b,hasPolyfill:!!(b&&b._fuguPolyfill),hasFugu:!!f,diagErr:d,errFlags:E.getErrorFlags()}})()`;
    const runProbe = async () => {
      const fast = await sendRawProbe(nextRpcId++, timeoutMs);
      if (fast && !fast._fb) return fast;
      return sendFramedEval(buildExpr, timeoutMs);
    };
    try {
      return await runProbe();
    } catch (err) {
      if (!err || !/timed out/i.test(String(err.message || err)) || connectedMode === "disconnected" || !conn) {
        throw err;
      }
      await rawWrite("\x03\x10\n", { timeoutMs: Math.min(2000, timeoutMs) }).catch(() => {});
      return runProbe();
    }
  }

  async function probeRenderStatus(timeoutMs = 2500) {
    const fastId = nextRpcId++;
    const fast = await sendCompactFramed(
      `\x10global.FUGU&&FUGU.s?FUGU.s(${fastId}):print("\\x02{\\"ok\\":true,\\"id\\":${fastId},\\"_fb\\":1}\\x03")\n`,
      fastId,
      timeoutMs
    );
    if (fast && !fast._fb) return fast;
    return sendFramedEval(
      (id) =>
        `{ok:true,id:${id},hasFugu:!!global.FUGU,status:global.FUGU?FUGU._status():null,errFlags:global.E?E.getErrorFlags():[]}`,
      timeoutMs
    );
  }

  async function uploadGuestbookEntry({
    name,
    note,
    sticker = null,
    indices = null,
    editNum = undefined,
    keepPhoto = false,
    ephemeral = false,
    onProgress = () => {},
  }) {
    const cleanName = sanitizeAsciiText(name, 14) || "Guest";
    const cleanNote = note === undefined || note === null ? "Hello Reef!" : sanitizeAsciiText(note, 40);
    const hasEdit = Number.isInteger(editNum) && editNum >= 0;
    const editFields = hasEdit ? { editNum } : {};
    if (sticker) {
      onProgress(1, 1);
      return rpc("fin_porthole", { name: cleanName, note: cleanNote, sticker, compressed: false, ...editFields });
    }
    if (keepPhoto && hasEdit) {
      onProgress(1, 1);
      return rpc("fin_porthole", {
        name: cleanName,
        note: cleanNote,
        direct: 1,
        keepPhoto: 1,
        compressed: false,
        sticker: null,
        editNum,
      });
    }
    return withTransferLock(async () => {
      const { rawBytes } = encodePortraitPayload(indices);
      await _writeChunkedViaFugu(rawBytes, {
        name: "porthole",
        direct: 1,
        editNum: hasEdit ? editNum : undefined,
        ephemeral,
        onProgress,
      });
      return rpc("fin_porthole", {
        name: cleanName,
        note: cleanNote,
        direct: 1,
        compressed: false,
        sticker: null,
        ...editFields,
      });
    });
  }

  async function readBadgePhoto(slot, { onProgress = () => {}, chunkSize = MAX_CHUNK_RAW, timeoutMs = 60000 } = {}) {
    if (!Number.isInteger(slot) || slot < 0 || slot >= 32) {
      throw new RangeError(`Invalid badge photo slot ${slot}; expected integer 0..31`);
    }
    return withTransferLock(() =>
      withScreenWakeLock(async () => {
        const fn = `p_${slot}.img`;
        const qFn = toAsciiJson(fn);
        const step = Math.max(16, Math.min(MAX_CHUNK_RAW, Number.isInteger(chunkSize) ? chunkSize : MAX_CHUNK_RAW));
        const deadline = typeof timeoutMs === "number" && timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
        const remHdr = Number.isFinite(deadline)
          ? Math.max(200, Math.min(rpcTimeoutMs, deadline - Date.now()))
          : rpcTimeoutMs;
        const hdr = await sendCompactFramedWithRecovery(
          (id) =>
            `\x10var d=require("Storage").read(${qFn},0,4);print("\\x02"+JSON.stringify({id:${id},b:d?btoa(d):""})+"\\x03")\n`,
          remHdr
        );
        const hdrBytes = hdr && typeof hdr.b === "string" && hdr.b ? fromBase64(hdr.b) : new Uint8Array(0);
        if (hdrBytes.length === 0) {
          throw new Error(`Badge photo ${fn} does not exist`);
        }
        if (
          hdrBytes.length < 4 ||
          hdrBytes[0] !== 70 ||
          hdrBytes[1] !== 86 ||
          (hdrBytes[2] | (hdrBytes[3] << 8)) !== PORTHOLE_SIZE
        ) {
          throw new Error(`Badge photo ${fn} is not a valid 352x352 FV portrait`);
        }
        const remTail = Number.isFinite(deadline)
          ? Math.max(200, Math.min(rpcTimeoutMs, deadline - Date.now()))
          : rpcTimeoutMs;
        const tail = await sendCompactFramedWithRecovery(
          (id) =>
            `\x10var d=require("Storage").read(${qFn},${PORTHOLE_BYTES - 1},1);print("\\x02"+JSON.stringify({id:${id},n:d?d.length:0})+"\\x03")\n`,
          remTail
        );
        if (!tail || tail.n !== 1) {
          throw new Error(`Badge photo ${fn} is not a valid 352x352 FV portrait`);
        }
        onProgress(0, PORTHOLE_BYTES);
        const bytes = await _readRawStorageFile(fn, {
          chunkBytes: step,
          encoding: "base64",
          maxBytes: PORTHOLE_BYTES,
          deadline,
          onProgress,
        });
        if (bytes.length !== PORTHOLE_BYTES) {
          throw new Error(`Truncated badge photo ${fn}: received ${bytes.length} of ${PORTHOLE_BYTES} bytes`);
        }
        const unpacked = unpackEspruinoImage2Bit(bytes);
        return {
          slot,
          bytes,
          width: unpacked.width,
          height: unpacked.height,
          framed: true,
          indices: unpacked.indices,
        };
      })
    );
  }

  async function snapshotBadgeScores() {
    return withTransferLock(() => _readStorageJsonNormalized("state.json"));
  }

  async function restoreBadgeScores(snapshot) {
    return withTransferLock(async () => {
      if (!snapshot || !snapshot.exists) {
        await sendAckLine(`\x10require("Storage").erase("state.json");print("ACK:0");\n`, 0);
      } else if (typeof snapshot.rawJson === "string" && snapshot.rawJson.length > 0) {
        await _writeRawStorageFile("state.json", snapshot.rawJson);
      } else if (snapshot.data && typeof snapshot.data === "object") {
        await _writeRawStorageFile("state.json", toAsciiJson(snapshot.data));
      }
      const waitDeadline = Date.now() + 5000;
      while (Date.now() < waitDeadline) {
        const rChk = await probeRenderStatus(Math.min(2500, Math.max(250, waitDeadline - Date.now()))).catch(() => null);
        const st = rChk && rChk.status ? rChk.status : null;
        if (!st || (!st.renderBusy && !st.epaperBusy)) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      await sendAckLine(
        `\x10(function(){var s=require("Storage");if(s.compact)try{s.compact();}catch(e){}print("ACK:0");})()\n`,
        0,
        15000
      );
      return {
        restored: Boolean(snapshot && snapshot.exists),
        erased: Boolean(!snapshot || !snapshot.exists),
      };
    });
  }

  async function fetchDeviceLog({ timeoutMs = 12000 } = {}) {
    let deadlineTimer = null;
    try {
      const deadline = typeof timeoutMs === "number" && timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
      const runFetch = async () => {
        const remMeta = Number.isFinite(deadline) ? Math.max(200, Math.min(rpcTimeoutMs, deadline - Date.now())) : rpcTimeoutMs;
        const meta = await sendFramedEval(
          (id) =>
            `(function(){var S=require("Storage"),h0=S.read("flog0",0,32),h1=S.read("flog1",0,32),has0=h0!==undefined,has1=h1!==undefined,ab=0;var m0=typeof h0==="string"?h0.match(/^#seq=(\\d+)/):null,m1=typeof h1==="string"?h1.match(/^#seq=(\\d+)/):null;if(m1&&(!m0||parseInt(m1[1],10)>=parseInt(m0[1],10)))ab=1;else if(!has0&&has1)ab=1;return{ok:true,id:${id},has0:has0,has1:has1,activeBank:ab};})()`,
          remMeta
        );
        if (!meta || meta.ok === false) {
          return {
            activeBank: 0,
            seq0: null,
            seq1: null,
            text0: "",
            text1: "",
            text: "",
            lines: [],
            entries: [],
            logStatus: "error",
          };
        }
        if (!meta.has0 && !meta.has1) {
          return {
            activeBank: 0,
            seq0: null,
            seq1: null,
            text0: "",
            text1: "",
            text: "",
            lines: [],
            entries: [],
            logStatus: "empty",
          };
        }
        const activeBank = meta.activeBank === 1 ? 1 : 0;
        async function readBank(bank) {
          let text = await _readRawStorageFile(`flog${bank}`, {
            chunkBytes: 512,
            encoding: "text",
            maxBytes: 4096,
            stopAt0xFF: true,
            deadline,
          });
          let seq = null;
          const m = text.match(/^#seq=(\d+)\r?\n?/);
          if (m) {
            seq = parseInt(m[1], 10);
            text = text.slice(m[0].length);
          }
          return { text, seq };
        }
        const bank0 = meta.has0 ? await readBank(0) : { text: "", seq: null };
        const bank1 = meta.has1 ? await readBank(1) : { text: "", seq: null };
        const text0 = bank0.text;
        const text1 = bank1.text;
        const orderedText = activeBank === 1 ? (text0 + text1) : (text1 + text0);
        const lines = orderedText
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean);
        const entries = lines.map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return { raw: line };
          }
        });
        return {
          activeBank,
          seq0: bank0.seq,
          seq1: bank1.seq,
          text0,
          text1,
          text: orderedText,
          lines,
          entries,
          logStatus: lines.length > 0 ? "ok" : "empty",
        };
      };
      if (typeof timeoutMs === "number" && timeoutMs > 0) {
        const timeoutPromise = new Promise((_, reject) => {
          deadlineTimer = setTimeout(() => {
            reject(new Error("Flash log read timed out"));
          }, timeoutMs);
        });
        return await Promise.race([runFetch(), timeoutPromise]);
      }
      return await runFetch();
    } catch (err) {
      return {
        activeBank: 0,
        seq0: null,
        seq1: null,
        text0: "",
        text1: "",
        text: "",
        lines: [],
        entries: [],
        logStatus: "error",
        error: err && err.message ? err.message : String(err),
      };
    } finally {
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
    }
  }

  async function installBadgeApp({
    bootCode,
    polyfillCode = "",
    spritesPackBytes,
    preserveGuestbook = true,
    onProgress = () => {},
  }) {
    return withTransferLock(async () => {
      const probe = await probeBadgeStatus();
      const boardName = String(probe.board || "").trim();
      const isNativeBoard = isNativeBadgeBoard(boardName);
      const isEsp32c3Board = isSupportedPolyfillBoard(boardName);
      if (!isNativeBoard && !isEsp32c3Board) {
        throw new Error(
          `Unsupported board "${boardName || "unknown"}". Refusing to flash Fugu Badge firmware (requires EPAPER_BADGE or ESP32C3).`
        );
      }
      const compactCode = compactBootCode(bootCode);
      const needPolyfill = isEsp32c3Board && (!probe.hasBadge || probe.hasPolyfill);
      const compactPolyfill = needPolyfill && polyfillCode ? compactBootCode(polyfillCode) : "";
      if (needPolyfill && !compactPolyfill) {
        throw new Error("Generic ESP32C3 board requires epaper_badge_polyfill.js (.boot0)");
      }
      const spritesArr = spritesPackBytes instanceof Uint8Array
        ? spritesPackBytes
        : strToUint8(String(spritesPackBytes));
      let skipSprites = false;
      if (preserveGuestbook) {
        const spExpectedAcc = rollingFileDigest(spritesArr);
        const spChk = await readFlashRollingDigest("fugu_sprites.bin").catch(() => null);
        skipSprites = Boolean(spChk && spChk.len === spritesArr.length && spChk.acc === spExpectedAcc);
      }

      const totalBytes = compactPolyfill.length + compactCode.length + (skipSprites ? 0 : spritesArr.length);
      let baseDone = 0;

      emitConsole(
        `[install] Target: ${boardName || "?"} fw=${probe.fw || "?"} (.bootcde ${compactCode.length} B${compactPolyfill ? `, .boot0 ${compactPolyfill.length} B` : ""}, sprites ${skipSprites ? "cached" : `${spritesArr.length} B`})`
      );

      async function streamInstallFile(filename, data) {
        const len = data.length;
        emitConsole(`[install] Writing ${filename} (${len} B)...`);
        let nextPct = 25;
        await _writeRawStorageFile(filename, data, {
          onProgress(done) {
            const pct = len > 0 ? Math.floor((done / len) * 100) : 100;
            while (nextPct <= 100 && pct >= nextPct) {
              emitConsole(`[install] ${filename}: ${nextPct}% (${done}/${len} B)`);
              nextPct += 25;
            }
            onProgress(baseDone + done, totalBytes, `Writing ${filename} (${Math.min(100, Math.max(0, pct))}%)...`);
          },
        });
        baseDone += len;
      }

      if (probe.hasFugu || probe.hasPolyfill) {
        await sendAckLine(
          `\x10(function(){function ok(f){return typeof f==="function"&&(""+f).indexOf("function")===0;}if(global.FUGU){var b=false;if(ok(global.FUGU._teardown)){try{b=!!global.FUGU._teardown();}catch(e){}}else{try{clearInterval();}catch(e){}try{clearTimeout();}catch(e){}try{clearWatch();}catch(e){}}global.__FUGU_RELOAD__={ble:b};delete global.FUGU;}if(global.Badge&&global.Badge._fuguPolyfill){if(ok(global.Badge._teardown)){try{global.Badge._teardown();}catch(e){}}else{try{clearInterval();}catch(e){}try{clearTimeout();}catch(e){}}}print("ACK:"+(0));})()\n`,
          0
        );
      }

      const prepPhase = "Preparing & compacting flash...";
      emitConsole(`[install] ${prepPhase}`);
      onProgress(0, totalBytes, prepPhase);

      const eraseBoot0 = !preserveGuestbook || needPolyfill || (isNativeBoard && probe.hasPolyfill) || probe.hasPolyfill;
      if (!preserveGuestbook) {
        await sendAckLine(
          `\x10(function(){var s=require("Storage"),ls=s.list?s.list():[];for(var i=0;i<ls.length;i++)if(/^p_\\d+\\.img$/.test(ls[i]))s.erase(ls[i]);for(var j=0;j<32;j++)s.erase("p_"+j+".img");var ks=["guestbook.json","gb_archive.json","state.json","diag.json","flog0","flog1","upload.tmp","p_mv.tmp","reloc.tmp",".boot0",".bootcde","fugu_sprites.bin"];for(var k=0;k<ks.length;k++)s.erase(ks[k]);if(s.compact)try{s.compact();}catch(e){}print("ACK:0");})()\n`,
          0,
          15000
        );
      } else {
        const ks = ["diag.json", "flog0", "flog1", "upload.tmp", "p_mv.tmp", "reloc.tmp", ".bootcde"];
        if (eraseBoot0) ks.push(".boot0");
        if (!skipSprites) ks.push("fugu_sprites.bin");
        await sendAckLine(
          `\x10(function(){var s=require("Storage"),ks=${toAsciiJson(ks)};for(var i=0;i<ks.length;i++)s.erase(ks[i]);if(s.compact)try{s.compact();}catch(e){}print("ACK:0");})()\n`,
          0,
          15000
        );
      }

      if (compactPolyfill) {
        await streamInstallFile(".boot0", compactPolyfill);
      }

      await streamInstallFile(".bootcde", compactCode);

      if (!skipSprites) {
        await streamInstallFile("fugu_sprites.bin", spritesArr);
      } else {
        emitConsole("[install] fugu_sprites.bin: CRC match, skipped upload.");
      }

      const crcPhase = "Verifying flash CRC32 checksums...";
      emitConsole(`[install] ${crcPhase}`);
      onProgress(totalBytes, totalBytes, crcPhase);
      if (needPolyfill && compactPolyfill) {
        await verifyFlashFileCrc(".boot0", compactPolyfill);
      }
      await verifyFlashFileCrc(".bootcde", compactCode);
      if (!skipSprites) {
        await verifyFlashFileCrc("fugu_sprites.bin", spritesArr);
      }

      if (preserveGuestbook) {
        const listFiles = async () => {
          const res = await sendFramedEval(
            (id) => `(function(){var s=require("Storage");return{ok:true,id:${id},files:s.list?s.list():[]};})()`
          );
          return Array.isArray(res && res.files) ? res.files : [];
        };
        const preCodeOpts = { ignoreBoot0: !compactPolyfill };
        let ls = await listFiles();
        let preCode = findPreFirmwareMutableFiles(ls, preCodeOpts);
        if (preCode.length > 0) {
          const relocPhase = `Relocating ${preCode.length} pre-firmware data file(s)...`;
          emitConsole(`[install] ${relocPhase}`);
          onProgress(totalBytes, totalBytes, relocPhase);

          const preFlogs = preCode.filter((fn) => fn === "flog0" || fn === "flog1");
          if (preFlogs.length > 0) {
            await sendAckLine(
              `\x10(function(){var s=require("Storage"),ks=${toAsciiJson(preFlogs)};for(var i=0;i<ks.length;i++)s.erase(ks[i]);print("ACK:0");})()\n`,
              0
            );
          }

          const stateRes = await _readStorageJsonNormalized("state.json");
          const gbRes = await _readStorageJsonNormalized("guestbook.json");
          const archRes = await _readStorageJsonNormalized("gb_archive.json");
          if (gbRes.exists && !gbRes.valid) {
            throw new Error("Refusing flash relocation: corrupt guestbook.json");
          }
          if (archRes.exists && !archRes.valid) {
            throw new Error("Refusing flash relocation: corrupt gb_archive.json");
          }
          const stateRaw = stateRes.valid ? stateRes.rawJson : null;
          if (stateRes.exists && !stateRes.valid) {
            emitConsole("[install] Erasing invalid pre-firmware state.json.");
            await sendAckLine(`\x10require("Storage").erase("state.json");print("ACK:0");\n`, 0);
          }
          const gbJson = gbRes.valid ? gbRes.data : null;
          const archJson = archRes.valid ? archRes.data : null;
          const gbRaw = gbRes.valid ? gbRes.rawJson : null;
          const archRaw = archRes.valid ? archRes.rawJson : null;

          let gbDirty = false;
          let archDirty = false;
          const usedSlots = new Set();
          for (const fn of ls) {
            const m = fn.match(/^p_(\d+)\.img$/);
            if (m) usedSlots.add(Number(m[1]));
          }
          if (gbJson && Array.isArray(gbJson.entries)) {
            for (const e of gbJson.entries) {
              if (e && Number.isInteger(e.slot) && e.slot >= 0) usedSlots.add(e.slot);
            }
          }
          if (Array.isArray(archJson)) {
            for (const e of archJson) {
              if (e && Number.isInteger(e.slot) && e.slot >= 0) usedSlots.add(e.slot);
            }
          }

          const relocateJsonAfterFirmware = async (fn, jsonStr) => {
            // Try atomic Storage.write first so metadata stays present on flash if bytes/length differ.
            await _writeRawStorageFile(fn, jsonStr);
            if (!findPreFirmwareMutableFiles(await listFiles(), preCodeOpts).includes(fn)) return;
            // Identical-byte writes overwrite in-place on NOR flash; stage to reloc.tmp before erasing.
            const qFn = toAsciiJson(fn);
            const expectedLen = strToUint8(jsonStr).length;
            await _writeRawStorageFile("reloc.tmp", jsonStr);
            await sendAckLine(
              `\x10(function(){var s=require("Storage"),o=0,sz=${expectedLen},h=s.read("reloc.tmp",0,1);if(!h||h.length!==1)throw new Error("reloc.tmp missing");s.erase(${qFn});while(o<sz){var ch=E.toUint8Array(s.read("reloc.tmp",o,Math.min(512,sz-o)));if(!ch.length||!s.write(${qFn},ch,o,o===0?sz:undefined))throw new Error("reloc commit fail");o+=ch.length;}var v=s.read(${qFn},0,1);if(!v||v.length!==1)throw new Error("reloc verify fail");s.erase("reloc.tmp");print("ACK:0");})()\n`,
              0,
              15000
            );
          };

          const prePhotos = preCode.filter((fn) => /^p_\d+\.img$/.test(fn));
          for (const oldFn of prePhotos) {
            const oldSlot = Number(oldFn.match(/^p_(\d+)\.img$/)[1]);
            const qOld = toAsciiJson(oldFn);
            const hdr = await sendFramedEval(
              (id) =>
                `(function(){var s=require("Storage"),h=s.read(${qOld},0,4),sz=0;if(h&&h.length>=4&&h.charCodeAt(0)===70&&h.charCodeAt(1)===86&&(h.charCodeAt(2)|(h.charCodeAt(3)<<8))===352)sz=${PORTHOLE_BYTES};if(sz>0){var t=s.read(${qOld},sz-1,1);if(!t||t.length!==1)sz=0;}return{ok:true,id:${id},sz:sz};})()`
            );
            const sz = hdr && typeof hdr.sz === "number" ? hdr.sz : 0;
            if (!sz) {
              await sendAckLine(`\x10require("Storage").erase(${qOld});print("ACK:0")\n`, 0);
              continue;
            }
            let newSlot = -1;
            for (let c = 0; c < 32; c++) {
              if (!usedSlots.has(c)) {
                newSlot = c;
                break;
              }
            }
            if (newSlot < 0) {
              throw new Error(`No unused target slot in 0..31 to relocate ${oldFn}`);
            }
            usedSlots.add(newSlot);
            const newFn = `p_${newSlot}.img`;
            const qNew = toAsciiJson(newFn);
            await sendAckLine(
              `\x10(function(){var s=require("Storage"),o=0,sz=${sz};if(s.getFree&&s.getFree()<73728&&s.compact)try{s.compact();}catch(e){}while(o<sz){var ch=E.toUint8Array(s.read(${qOld},o,Math.min(1024,sz-o)));if(!ch.length||!s.write(${qNew},ch,o,o===0?sz:undefined))throw new Error("reloc write fail");o+=ch.length;}var h2=s.read(${qNew},0,4),t2=s.read(${qNew},sz-1,1);if(!h2||h2.length<4||!t2||t2.length!==1)throw new Error("reloc verify fail");print("ACK:0");})()\n`,
              0,
              20000
            );

            let thisGbChanged = false;
            let thisArchChanged = false;
            if (gbJson && Array.isArray(gbJson.entries)) {
              for (const e of gbJson.entries) {
                if (e && e.slot === oldSlot) {
                  e.slot = newSlot;
                  thisGbChanged = true;
                  gbDirty = true;
                }
              }
              if (gbJson.head === oldSlot) {
                gbJson.head = (newSlot + 1) % 32;
                thisGbChanged = true;
                gbDirty = true;
              }
            }
            if (Array.isArray(archJson)) {
              for (const e of archJson) {
                if (e && e.slot === oldSlot) {
                  e.slot = newSlot;
                  thisArchChanged = true;
                  archDirty = true;
                }
              }
            }

            if (thisGbChanged) {
              await relocateJsonAfterFirmware("guestbook.json", JSON.stringify(gbJson));
            }
            if (thisArchChanged) {
              await relocateJsonAfterFirmware("gb_archive.json", JSON.stringify(archJson));
            }
            await sendAckLine(`\x10require("Storage").erase(${qOld});print("ACK:0")\n`, 0);
          }

          ls = await listFiles();
          const stillPre = new Set(findPreFirmwareMutableFiles(ls, preCodeOpts));
          if (stillPre.has("flog0") || stillPre.has("flog1")) {
            await sendAckLine(
              `\x10(function(){var s=require("Storage");s.erase("flog0");s.erase("flog1");print("ACK:0");})()\n`,
              0
            );
          }
          if (stillPre.has("state.json")) {
            if (stateRaw) {
              await relocateJsonAfterFirmware("state.json", stateRaw);
            } else {
              await sendAckLine(`\x10require("Storage").erase("state.json");print("ACK:0");\n`, 0);
            }
          }
          if (stillPre.has("guestbook.json") && (gbDirty || gbRaw)) {
            await relocateJsonAfterFirmware("guestbook.json", gbDirty ? JSON.stringify(gbJson) : gbRaw);
          }
          if (stillPre.has("gb_archive.json") && (archDirty || archRaw)) {
            await relocateJsonAfterFirmware("gb_archive.json", archDirty ? JSON.stringify(archJson) : archRaw);
          }

          await sendAckLine(`\x10(function(){var s=require("Storage");if(s.compact)try{s.compact();}catch(e){}print("ACK:0");})()\n`, 0, 15000);
          const finalLs = await listFiles();
          const remainingPre = findPreFirmwareMutableFiles(finalLs, preCodeOpts);
          if (remainingPre.length) {
            throw new Error(`Mutable files still precede firmware in flash: ${remainingPre.join(", ")}`);
          }
        }
      }

      const bootPhase = "Booting & verifying FUGU firmware...";
      emitConsole(`[install] ${bootPhase}`);
      onProgress(totalBytes, totalBytes, bootPhase);

      const bootConsoleLines = [];
      const onBootEvent = (ev) => {
        if (ev.type === "console" && ev.line) {
          bootConsoleLines.push(ev.line);
        }
      };
      stateListeners.add(onBootEvent);
      let state = null;
      const bootErrFlags = [];
      try {
        const bootEvalTimeoutMs = Math.max(rpcTimeoutMs, 10000);
        // Drain sticky error flags & run GC in a direct <=110B line (no nested eval / global.__q overhead).
        await sendAckLine(
          `\x10if(global.E&&E.getErrorFlags)E.getErrorFlags();if(process.memory)process.memory(true);print("\\nACK:0")\n`,
          0,
          rpcTimeoutMs,
          2
        );
        bootConsoleLines.length = 0;

        if (needPolyfill && compactPolyfill) {
          await sendAckLine(
            `\x10global.__pe=null;try{eval(require("Storage").read(".boot0"));}catch(x){global.__pe=""+x;}print("\\nACK:1")\n`,
            1,
            bootEvalTimeoutMs,
            1
          );
          const b0Id = nextRpcId++;
          const b0 = await sendCompactFramed(
            `\x10print("\\x02"+JSON.stringify({id:${b0Id},e:global.__pe,f:global.E?E.getErrorFlags():[]})+"\\x03")\n`,
            b0Id,
            rpcTimeoutMs
          );
          if (b0 && Array.isArray(b0.f)) bootErrFlags.push(...b0.f);
          if (b0 && b0.e) {
            throw new Error(`Post-install verification failed: .boot0 eval error: ${b0.e}`);
          }
          if (bootErrFlags.length) {
            throw new Error(`Post-install verification failed: .boot0 errorFlags: ${bootErrFlags.join(",")}`);
          }
        }

        // Run GC & set NO_AUTOSTART, then eval .bootcde directly at top level with maximum free JsVars.
        await sendAckLine(
          `\x10if(process.memory)process.memory(true);global.__FUGU_NO_AUTOSTART__=1;print("\\nACK:0")\n`,
          0,
          rpcTimeoutMs,
          2
        );
        try {
          await sendAckLine(
            `\x10global.__pe=null;try{eval(require("Storage").read(".bootcde"));}catch(x){global.__pe=""+x;}print("\\nACK:1")\n`,
            1,
            bootEvalTimeoutMs,
            1
          );
        } finally {
          if (conn && connectedMode !== "disconnected") {
            await sendAckLine(`\x10delete global.__FUGU_NO_AUTOSTART__;print("\\nACK:2")\n`, 2, Math.min(rpcTimeoutMs, 2500), 1).catch(() => {});
          }
        }
        const p1Id = nextRpcId++;
        const phase1 = await sendCompactFramed(
          `\x10print("\\x02"+JSON.stringify({id:${p1Id},e:global.__pe,f:global.E?E.getErrorFlags():[],h:!!global.FUGU})+"\\x03")\n`,
          p1Id,
          rpcTimeoutMs
        );
        if (phase1 && Array.isArray(phase1.f)) bootErrFlags.push(...phase1.f);
        if (phase1 && phase1.e) {
          throw new Error(`Post-install verification failed: .bootcde eval error: ${phase1.e}`);
        }
        if (!phase1 || !phase1.h) {
          throw new Error("Post-install verification failed: FUGU global missing after .bootcde eval");
        }
        if (bootErrFlags.length) {
          throw new Error(`Post-install verification failed: errorFlags: ${bootErrFlags.join(",")}`);
        }

        await sendAckLine(
          `\x10delete global.__pe;if(process.memory)process.memory(true);print("\\nACK:0")\n`,
          0,
          rpcTimeoutMs,
          2
        );
        await sendAckLine(
          `\x10global.__pe=null;try{if(global.FUGU&&FUGU.start)FUGU.start();}catch(x){global.__pe=""+x;}print("\\nACK:3")\n`,
          3,
          bootEvalTimeoutMs,
          1
        );
        const p2ErrId = nextRpcId++;
        const p2Err = await sendCompactFramed(
          `\x10var e=global.__pe;delete global.__pe;print("\\x02"+JSON.stringify({id:${p2ErrId},e:e})+"\\x03")\n`,
          p2ErrId,
          rpcTimeoutMs
        );
        const phase2 = await probeDeviceDiagnostics(rpcTimeoutMs);
        if (phase2 && Array.isArray(phase2.errFlags)) bootErrFlags.push(...phase2.errFlags);
        const fatalLines = bootConsoleLines.filter((l) => FATAL_CONSOLE_RE.test(l));
        const st = phase2 && phase2.status ? phase2.status : null;
        const issues = [];
        if (fatalLines.length) issues.push(`console: ${fatalLines.join(" | ")}`);
        if (bootErrFlags.length) issues.push(`errorFlags: ${bootErrFlags.join(",")}`);
        if (p2Err && p2Err.e) issues.push(`startErr: ${p2Err.e}`);
        if (!phase2 || !phase2.hasBadge) issues.push("Badge driver missing");
        if (!phase2 || !phase2.hasFugu) issues.push("FUGU global missing");
        if (!st || st.booted !== true) issues.push("FUGU firmware did not finish booting");
        if (st && st.lastFault) issues.push(`fault: ${st.lastFault}`);
        if (issues.length) {
          const memInfo =
            phase2 && phase2.mem && typeof phase2.mem.free === "number"
              ? ` (mem free=${phase2.mem.free}/${phase2.mem.total})`
              : "";
          throw new Error(`Post-install verification failed: ${issues.join("; ")}${memInfo}`);
        }

        let renderFault = null;
        let prevSlicesDrawn = -1;
        for (let poll = 0; poll < 6 && !renderFault; poll++) {
          const rChk = await probeRenderStatus(rpcTimeoutMs).catch(() => null);
          if (rChk && Array.isArray(rChk.errFlags) && rChk.errFlags.length) {
            bootErrFlags.push(...rChk.errFlags);
          }
          const rs = rChk && rChk.status ? rChk.status : null;
          if (rs && rs.lastFault) {
            renderFault = rs.lastFault;
            break;
          }
          const curRender = rs && rs.curRender && typeof rs.curRender === "object" ? rs.curRender : null;
          const expectedSlices =
            curRender && typeof curRender.slicesTotal === "number" && curRender.slicesTotal > 0
              ? curRender.slicesTotal
              : null;
          const slicesDrawnNow =
            curRender && typeof curRender.slicesDone === "number"
              ? curRender.slicesDone
              : (rs && typeof rs.slicesDrawn === "number" ? rs.slicesDrawn : null);
          if (
            !rs ||
            !rs.renderBusy ||
            (expectedSlices !== null && slicesDrawnNow !== null && slicesDrawnNow >= expectedSlices) ||
            bootErrFlags.length ||
            (poll >= 1 && slicesDrawnNow === prevSlicesDrawn)
          ) {
            break;
          }
          prevSlicesDrawn = slicesDrawnNow;
          await new Promise((r) => setTimeout(r, 220));
        }
        if (!renderFault && !bootErrFlags.length) {
          state = await rpc("get_state");
          if (state && state.lastFault) {
            renderFault = state.lastFault;
          }
          const postFlags = await sendFramedEval(
            (id) =>
              `(function(){var f=[];try{if(typeof E!="undefined"&&E.getErrorFlags)f=E.getErrorFlags();}catch(x){}return{ok:true,id:${id},errFlags:f};})()`
          ).catch(() => null);
          if (postFlags && Array.isArray(postFlags.errFlags) && postFlags.errFlags.length) {
            bootErrFlags.push(...postFlags.errFlags);
          }
        }
        const postFatal = bootConsoleLines.filter((l) => FATAL_CONSOLE_RE.test(l));
        if (postFatal.length || bootErrFlags.length || renderFault) {
          const postIssues = [];
          if (postFatal.length) postIssues.push(`console: ${postFatal.join(" | ")}`);
          if (bootErrFlags.length) postIssues.push(`errorFlags: ${bootErrFlags.join(",")}`);
          if (renderFault) postIssues.push(`fault: ${renderFault}`);
          throw new Error(`Post-install verification failed: ${postIssues.join("; ")}`);
        }
      } catch (bootErr) {
        const extraConsole = bootConsoleLines.filter((l) => FATAL_CONSOLE_RE.test(l));
        let msg = bootErr && bootErr.message ? bootErr.message : String(bootErr);
        if (extraConsole.length && !msg.includes("console:")) {
          msg += `; console: ${extraConsole.join(" | ")}`;
        }
        if (bootErrFlags.length && !msg.includes("errorFlags:")) {
          msg += `; errorFlags: ${bootErrFlags.join(",")}`;
        }
        throw new Error(msg);
      } finally {
        stateListeners.delete(onBootEvent);
      }

      emitConsole("[install] Update verified cleanly!");
      onProgress(totalBytes, totalBytes, "Update verified cleanly!");

      return {
        probe,
        state,
        bootBytes: compactCode.length,
        polyfillBytes: compactPolyfill.length,
        spritesBytes: skipSprites ? 0 : spritesArr.length,
        spritesSkipped: skipSprites,
        installedPolyfill: Boolean(compactPolyfill),
      };
    });
  }

  async function checkBadgeFirmwareUpToDate({
    bootCode,
    polyfillCode = "",
    spritesPackBytes = null,
    diag = null,
  } = {}) {
    if (!conn || connectedMode === "disconnected") {
      throw new Error("Not connected");
    }
    const d = diag || (await probeDeviceDiagnostics(4000));
    const reasons = [];
    if (!d || d.hasFugu !== true) {
      reasons.push("fugu_not_loaded");
    }
    const files = Array.isArray(d?.files) ? d.files : [];
    if (!files.includes(".bootcde")) {
      reasons.push("missing_bootcde");
    }
    const isPolyfillTarget = Boolean(
      d?.hasPolyfill || !d?.hasBadge || (d?.board && d.board !== "EPAPER_BADGE")
    );
    if (findPreFirmwareMutableFiles(files, { ignoreBoot0: !isPolyfillTarget }).length > 0) {
      reasons.push("flash_layout_dirty");
    }
    const needsPolyfill = Boolean(polyfillCode && isPolyfillTarget);
    if (needsPolyfill && !files.includes(".boot0")) {
      reasons.push("missing_boot0");
    }
    if (spritesPackBytes && !files.includes("fugu_sprites.bin")) {
      reasons.push("missing_sprites");
    }

    if (reasons.length === 0) {
      async function isFlashFileOutdated(filename, bytes) {
        const expectedAcc = rollingFileDigest(bytes);
        const chk = await readFlashRollingDigest(filename).catch(() => null);
        return !chk || chk.len !== bytes.length || (bytes.length > 0 && chk.acc !== expectedAcc);
      }

      const compactBoot = strToUint8(compactBootCode(bootCode));
      if (await isFlashFileOutdated(".bootcde", compactBoot)) {
        reasons.push("bootcde_outdated");
      }

      if (needsPolyfill) {
        const compactPoly = strToUint8(compactBootCode(polyfillCode));
        if (await isFlashFileOutdated(".boot0", compactPoly)) {
          reasons.push("boot0_outdated");
        }
      }

      if (spritesPackBytes) {
        const spritesArr =
          spritesPackBytes instanceof Uint8Array
            ? spritesPackBytes
            : strToUint8(String(spritesPackBytes));
        if (await isFlashFileOutdated("fugu_sprites.bin", spritesArr)) {
          reasons.push("sprites_outdated");
        }
      }
    }

    return {
      upToDate: reasons.length === 0,
      reasons,
      diag: d,
      board: d?.board || "",
      fw: d?.fw || "",
    };
  }

  async function runFactoryHelloWorld() {
    const res = await sendFramedEval(
      (id) =>
        `(function(){if(typeof Badge==="undefined")return{ok:false,id:${id},error:"Stock Badge driver is missing on this board."};if(Badge.epaperBusy)return{ok:false,id:${id},error:"ePaper is busy; wait for current refresh to finish."};if(typeof FUGU!="undefined"&&FUGU._touch)FUGU._touch();var b=Badge;try{Promise.resolve(b.showRendering(function(g){g.setColor(1).fillRect(0,0,799,479);g.setColor(0).drawRect(12,12,787,467);for(var i=0;i<4;i++){g.setColor(i).fillRect(160+i*120,56,264+i*120,104);g.setColor(0).drawRect(160+i*120,56,264+i*120,104);}g.setColor(0).setFont("Vector",40).drawString("Badge Display Test",175,165);g.setColor(3).setFont("Vector",24).drawString("Espruino Hardware Ready",215,235);var e=(typeof process!="undefined"&&process.env)||{};g.setColor(0).setFont("Vector",18).drawString("Board: "+(e.BOARD||"?")+"  *  FW: "+(e.VERSION||"?"),205,305);})).catch(function(){b.epaperBusy=false;});}catch(e){b.epaperBusy=false;return{ok:false,id:${id},error:String(e)};}return{ok:true,id:${id}};})()`
    );
    if (!res || res.ok === false) {
      throw new Error((res && res.error) || "Display test render failed");
    }
    return res;
  }

  return {
    connect,
    disconnect,
    rawWrite,
    rpc,
    sendLedFx,
    writeChunkedViaFugu,
    writeRawStorageFile,
    readRawStorageFile,
    probeBadgeStatus,
    probeDeviceDiagnostics,
    probeRenderStatus,
    fetchDeviceLog,
    readBadgePhoto,
    snapshotBadgeScores,
    restoreBadgeScores,
    uploadGuestbookEntry,
    installBadgeApp,
    checkBadgeFirmwareUpToDate,
    runFactoryHelloWorld,
    isConnected: () => connectedMode !== "disconnected",
    isTransferBusy: () => transferBusy,
    getMode: () => connectedMode,
    onEvent: (fn) => {
      stateListeners.add(fn);
      return () => stateListeners.delete(fn);
    },
    _parser: parser,
  };
}
