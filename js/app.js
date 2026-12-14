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

import {
  DEFAULT_EINK_PREVIEW_PALETTE,
  PORTHOLE_SIZE,
  REEF_STICKERS,
  applyAtkinsonEPAPER4,
  applyPortholeCornerMask,
  composeVictorianPorthole352,
  drawReefSticker,
  drawVisitorPortrait,
  generateBrowserSpritesPack,
  getClosedClamSvg,
  getFuguSvg,
  getMemoryBlockerSvg,
  getOpenClamPearlSvg,
  loadEinkPreviewTuning,
  loadFuguSprite,
  packEspruinoImage2Bit,
  reconstructSoftPortraitFromIndices,
  renderIndicesToRgba,
  saveEinkPreviewTuning,
  smoothPreviewRgba,
  unpackEspruinoImage2Bit,
} from "./epaper.js";
import {
  DontPuffGame,
  MEMORY_CORNER_COLORS,
  MEMORY_GAP_MS,
  MEMORY_STAGE_CORNER_COORDS,
  MEMORY_STEP_MS,
  MEMORY_SWIPE_STEP_MS,
  PEARL_GOAL,
  PUFFER_COUNT,
  ReefMemoryGame,
  TicTacToeGame,
  encodeMemoryStep,
  findNearestMemoryCorner,
  isValidMemorySwipe,
} from "./games.js";
import {
  FATAL_CONSOLE_RE,
  compactBootCode,
  createBadgeTransport,
  findPreFirmwareMutableFiles,
  fromBase64,
  isNativeBadgeBoard,
  isSupportedPolyfillBoard,
  parseEspruinoVersion,
  sanitizeAsciiText,
  supportsTimedDeepSleep,
  toBase64,
} from "./ble_transport.js";
import {
  CAMERA_STORAGE_KEY,
  buildCameraConstraintCandidates,
  formatCameraError,
  isFrameBlack,
  pickPreferredCameraDevice,
} from "./camera_utils.js";

const ROUTES = ["hub", "guestbook", "tictactoe", "dont-puff", "memory", "install"];
const ROUTE_TITLES = {
  hub: "Fugu Hub | Project Fugu E-Ink Badge",
  guestbook: "Fishbowl Guestbook | Project Fugu E-Ink Badge",
  tictactoe: "Puffer Tac Toe | Project Fugu E-Ink Badge",
  "dont-puff": "Don't Puff! | Project Fugu E-Ink Badge",
  memory: "Reef Memory | Project Fugu E-Ink Badge",
  install: "Setup Badge | Project Fugu E-Ink Badge",
};

const MAX_CONSOLE_LINES = 200;
const MAX_BROWSER_LOGS = 120;
const PROFILE_STORAGE_KEY = "fugu_active_profile";
const BADGE_PHOTO_CACHE_KEY = "fugu_badge_photo_cache_v1";
const BADGE_PHOTO_IDB_NAME = "fugu_badge_photos_v1";
const BADGE_PHOTO_IDB_STORE = "photos";
const BADGE_PHOTO_CACHE_MAX = 32;
const PREVIEW_SIZE_STORAGE_KEY = "fugu_preview_size_px_v1";
const BROWSER_MONITOR_SYM = Symbol.for("fugu.browserConsoleMonitor");

const appState = {
  route: "hub",
  transport: null,
  transportUnsub: null,
  connectSeq: 0,
  fwVersion: "",
  boardName: "",
  hasBadge: null,
  hasPolyfill: false,
  hasFugu: false,
  connectFlashed: false,
  connectedLabel: "Disconnected",
  guestbook: [],
  guestbookCount: 0,
  totalVisitors: 0,
  activeProfile: null,
  activeProfilePhoto: null,
  activeProfileCanvas: null,
  editingEntry: null,
  editingConfirmPending: false,
  activeUpload: null,
  scoreSyncChain: Promise.resolve(),
  pendingScoreCount: 0,
  portraitMode: "camera", // "camera" | "sticker"
  selectedSticker: "happy-fugu",
  portraitPresetIdx: 0,
  cropZoom: 1,
  cropPanX: 0,
  cropPanY: 0,
  cameraStream: null,
  cameraRaf: null,
  cameraStartSeq: 0,
  cameraFrozen: false,
  photoCaptured: false,
  photoNeedsUpload: null,
  cameraMirrored: true,
  cameraDeviceId: "",
  cameraBlackTimer: null,
  latestIndices: null,
  gbBusy: false,
  installBusy: false,
  diagBusy: false,
  consoleLines: [],
  consoleLineSeq: 0,
  browserLogs: [],
  deviceLogText: "",
  deviceLogStatus: null, // null | "ok" | "empty" | "error"
  deviceLogError: "",
  selfTestReport: "",
  diagData: null,
  diagProbeIdx: 0,
  tttGame: new TicTacToeGame({ fuguWins: 0, humanWins: 0, draws: 0, forkWindowRate: 0.75 }),
  tttSyncedStart: false,
  tttThinking: false,
  tttMatchToken: 0,
  tttAiTimer: null,
  dpGame: new DontPuffGame({ bestPearls: 0, bestHolder: "Maya" }),
  dpSyncedStart: false,
  dpFlagMode: false,
  dpHintIdx: null,
  dpHintReason: "",
  memGame: new ReefMemoryGame(),
  memSessionToken: 0,
  memSeqId: 0,
  memActiveSeqId: null,
  memFallbackTimer: null,
  memStartDelayTimer: null,
  memRoundTimer: null,
  memTrailTimer: null,
  memLocalPlayTimers: [],
  memEmbeddedSim: false,
  memSimBridge: null,
  spritesPackCache: null,
  einkTuning: loadEinkPreviewTuning(),
  einkCalIndices: null,
  einkCalSourceLabel: "",
  einkCalSlot: null,
  badgePhotoCache: new Map(),
  photoCacheReadyPromise: null,
  previewDisplaySize: PORTHOLE_SIZE,
  lastSerialPortInfo: null,
};

function createWorkCanvas(width, height = width) {
  if (typeof document === "undefined" || typeof document.createElement !== "function") {
    return { canvas: { width, height, getContext: () => null }, ctx: null };
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  return { canvas, ctx };
}

const RAW_CROP_SIZE = 750;
const { canvas: rawCanvas, ctx: rawCtx } = createWorkCanvas(RAW_CROP_SIZE);
const { canvas: srcCanvas, ctx: srcCtx } = createWorkCanvas(PORTHOLE_SIZE);

function clampCropVal(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function applyLiveVideoTransform() {
  const vid = $("gb-video");
  if (!vid) return;
  const zoom = clampCropVal(appState.cropZoom || 1, 1, 4);
  const panX = zoom <= 1 ? 0 : clampCropVal(appState.cropPanX || 0, -1, 1);
  const panY = zoom <= 1 ? 0 : clampCropVal(appState.cropPanY || 0, -1, 1);
  const txPct = ((appState.cameraMirrored ? panX : -panX) * (zoom - 1) * 50).toFixed(3);
  const tyPct = (-panY * (zoom - 1) * 50).toFixed(3);
  vid.style.transform = `translate(${txPct}%, ${tyPct}%) scale(${zoom.toFixed(3)}) scaleX(${appState.cameraMirrored ? -1 : 1})`;
}

function syncCropSliderUi() {
  const zoom = clampCropVal(appState.cropZoom || 1, 1, 4);
  const zoomEl = $("gb-zoom");
  if (zoomEl) zoomEl.value = String(Math.round(zoom * 100));
  const zoomValEl = $("gb-zoom-val");
  if (zoomValEl) zoomValEl.textContent = `${zoom.toFixed(1)}x`;
  applyLiveVideoTransform();
}

function $(id) {
  return typeof document !== "undefined" && typeof document.getElementById === "function"
    ? document.getElementById(id)
    : null;
}

function announce(msg) {
  const el = $("sr-announcer");
  if (el) {
    el.textContent = "";
    queueMicrotask(() => {
      el.textContent = msg;
    });
  }
}

function getActiveRouteFromHash() {
  const raw = (window.location.hash || "#hub").replace(/^#/, "");
  return ROUTES.includes(raw) ? raw : "hub";
}

function captureLiveVideoToRaw() {
  const vid = $("gb-video");
  if (!vid || vid.readyState < 2 || !vid.videoWidth || !vid.videoHeight) return false;
  const rawSize = rawCanvas.width;
  const vw = vid.videoWidth;
  const vh = vid.videoHeight;
  const s = Math.min(vw, vh);
  const sx = (vw - s) / 2;
  const sy = (vh - s) / 2;
  rawCtx.save();
  rawCtx.drawImage(vid, sx, sy, s, s, 0, 0, rawSize, rawSize);
  rawCtx.restore();
  renderCroppedRawToPreview();
  return true;
}

function stopCameraStream() {
  appState.cameraStartSeq += 1;
  appState.cameraFrozen = false;
  appState.cameraDeviceId = "";
  if (appState.cameraBlackTimer) {
    clearTimeout(appState.cameraBlackTimer);
    appState.cameraBlackTimer = null;
  }
  if (appState.cameraRaf) {
    cancelAnimationFrame(appState.cameraRaf);
    appState.cameraRaf = null;
  }
  if (appState.cameraStream) {
    for (const track of appState.cameraStream.getTracks()) {
      track.stop();
    }
    appState.cameraStream = null;
  }
  const vid = $("gb-video");
  if (vid) {
    vid.srcObject = null;
    applyLiveVideoTransform();
  }
  const startBtn = $("btn-start-camera");
  if (startBtn) startBtn.textContent = "Turn on Camera";
  const placeholder = $("video-placeholder");
  if (placeholder) placeholder.hidden = false;
}

function showChoiceDialog({ title, message, confirmLabel = "Continue", altLabel = "", cancelLabel = "Cancel" }) {
  const dialog = $("app-confirm-dialog");
  if (!dialog || typeof dialog.showModal !== "function") {
    return Promise.resolve("confirm");
  }
  if (dialog.open) return Promise.resolve("cancel");
  const titleEl = $("confirm-dialog-title");
  const bodyEl = $("confirm-dialog-body");
  const cancelBtn = $("btn-dialog-cancel");
  const altBtn = $("btn-dialog-alt");
  const confirmBtn = $("btn-dialog-confirm");
  if (titleEl) titleEl.textContent = title || "Confirm";
  if (bodyEl) bodyEl.textContent = message || "";
  if (cancelBtn) cancelBtn.textContent = cancelLabel;
  if (altBtn) {
    if (altLabel) {
      altBtn.textContent = altLabel;
      altBtn.hidden = false;
    } else {
      altBtn.textContent = "";
      altBtn.hidden = true;
    }
  }
  if (confirmBtn) confirmBtn.textContent = confirmLabel;
  dialog.returnValue = "";
  return new Promise((resolve) => {
    dialog.addEventListener(
      "close",
      () => {
        const rv = dialog.returnValue;
        dialog.returnValue = "";
        if (rv === "confirm") resolve("confirm");
        else if (rv === "alt" && altLabel) resolve("alt");
        else resolve("cancel");
      },
      { once: true }
    );
    dialog.showModal();
  });
}

async function showConfirmDialog({ title, message, confirmLabel = "Continue", cancelLabel = "Cancel" }) {
  return (await showChoiceDialog({ title, message, confirmLabel, cancelLabel })) === "confirm";
}

function applyRoute(nextRoute, moveFocus = false) {
  const route = ROUTES.includes(nextRoute) ? nextRoute : "hub";
  appState.route = route;
  if (route !== "guestbook") {
    stopCameraStream();
  }
  if (route !== "memory") {
    cancelMemoryPlayback();
  }

  const updateDom = () => {
    document.title = ROUTE_TITLES[route] || "Project Fugu E-Ink Badge";
    for (const tab of document.querySelectorAll(".nav-tab")) {
      if (tab.dataset.route === route) tab.setAttribute("aria-current", "page");
      else tab.removeAttribute("aria-current");
    }
    let activeHeading = null;
    for (const view of document.querySelectorAll(".route-view")) {
      const active = view.dataset.view === route;
      view.hidden = !active;
      const h1 = view.querySelector("h1");
      if (h1) {
        h1.tabIndex = -1;
        if (active) {
          h1.id = "main-heading";
          activeHeading = h1;
        } else if (h1.id === "main-heading") {
          h1.removeAttribute("id");
        }
      }
    }
    if (route === "install") refreshInstallNotice();
    if (route === "tictactoe") renderTicTacToe();
    if (route === "memory") renderMemoryUi();
    if (appState.transport && appState.transport.isConnected()) {
      if (route === "guestbook" && appState.guestbook.length === 0 && appState.hasFugu !== false && !isBadgeBusy()) {
        syncFromBadge().catch(() => {});
      } else if (route === "tictactoe" && !appState.tttSyncedStart && appState.tttGame.board.every((v) => v === null)) {
        appState.tttSyncedStart = true;
        fireLedFx("new_match");
      } else if (route === "dont-puff" && !appState.dpSyncedStart && appState.dpGame.status === "ready") {
        appState.dpSyncedStart = true;
        fireLedFx("new_match");
      }
    }
    return activeHeading;
  };

  if (typeof document.startViewTransition === "function") {
    try {
      let heading = null;
      const tr = document.startViewTransition(() => {
        heading = updateDom();
      });
      if (tr.ready && typeof tr.ready.catch === "function") tr.ready.catch(() => {});
      tr.finished.catch(() => {}).then(() => {
        if (moveFocus && heading && appState.route === route) heading.focus();
      });
      announce(`Opened ${route} view`);
      return;
    } catch {
      // Fallback cleanly when startViewTransition rejects in background tabs.
    }
  }
  const heading = updateDom();
  if (moveFocus && heading) heading.focus();
  announce(`Opened ${route} view`);
}

function updateTelemetryUi() {
  const connEl = $("tel-connection");
  if (!connEl) return;
  const isConn = Boolean(appState.transport && appState.transport.isConnected());
  const connMode = isConn && typeof appState.transport.getMode === "function" ? appState.transport.getMode() : "disconnected";
  connEl.textContent = isConn ? appState.connectedLabel : "Disconnected";
  if (connEl.dataset) connEl.dataset.connected = isConn ? "true" : "false";

  const bleBtn = $("btn-connect-ble");
  const serBtn = $("btn-connect-serial");
  if (bleBtn) {
    bleBtn.textContent = connMode === "ble" ? "Disconnect BLE" : (connMode === "serial" ? "Switch to BLE" : "Connect BLE");
    bleBtn.setAttribute("aria-pressed", connMode === "ble" ? "true" : "false");
  }
  if (serBtn) {
    serBtn.textContent = connMode === "serial" ? "Disconnect USB-C Serial" : (connMode === "ble" ? "Switch to USB-C Serial" : "USB-C Serial");
    serBtn.setAttribute("aria-pressed", connMode === "serial" ? "true" : "false");
  }

  const showFw = isConn && Boolean(appState.fwVersion || appState.boardName);
  if ($("tel-fw")) {
    $("tel-fw").hidden = !showFw;
    $("tel-fw").textContent = showFw
      ? `FW: ${appState.fwVersion || "unknown"}${appState.boardName ? ` (${appState.boardName})` : ""}`
      : "";
  }

  const ttt = appState.tttGame.getSnapshot();
  const dp = appState.dpGame.getSnapshot();
  const hubTally = $("hub-visitor-tally");
  if (hubTally) {
    hubTally.textContent =
      `${appState.totalVisitors} visitors • ${ttt.fuguWins}-${ttt.humanWins}-${ttt.draws} XO • Best ${dp.bestPearls}`;
  }
  const tttTally = $("ttt-tally");
  if (tttTally) tttTally.textContent = `Fugu ${ttt.fuguWins} • Humans ${ttt.humanWins} • Draws ${ttt.draws}`;
  const dpRecord = $("dp-record");
  if (dpRecord) dpRecord.textContent = `Best: ${dp.bestPearls} Pearls (${dp.bestHolder})`;
  updateMemoryConnectionUi(isConn);
}

async function fetchBootCode() {
  const resp = await fetch("./badge/fugu_badge_app.js", { cache: "no-store" });
  if (!resp.ok) throw new Error(`Failed to fetch firmware (${resp.status})`);
  return resp.text();
}

async function fetchPolyfillCode() {
  const resp = await fetch("./badge/epaper_badge_polyfill.js", { cache: "no-store" });
  if (!resp.ok) throw new Error(`Failed to fetch polyfill (${resp.status})`);
  return resp.text();
}

async function getSpritesPack() {
  if (!appState.spritesPackCache) {
    appState.spritesPackCache = await generateBrowserSpritesPack(document);
  }
  return appState.spritesPackCache;
}

function appendConsoleLine(line) {
  const clean = String(line ?? "")
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/[^\x09\x20-\x7e]/g, "");
  if (/^[>\s]*$/.test(clean)) return;
  const prevSeq = Math.max(
    Number.isInteger(appState.consoleLineSeq) ? appState.consoleLineSeq : 0,
    appState.consoleLines.length
  );
  appState.consoleLines.push(clean);
  appState.consoleLineSeq = prevSeq + 1;
  if (appState.consoleLines.length > MAX_CONSOLE_LINES) {
    appState.consoleLines.splice(0, appState.consoleLines.length - MAX_CONSOLE_LINES);
  }
  const pre = $("diag-console");
  if (pre) {
    const nearBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 28;
    pre.textContent = appState.consoleLines.join("\n");
    if (nearBottom) pre.scrollTop = pre.scrollHeight;
  }
}

function formatBrowserLogArg(v) {
  if (typeof v === "string") return v;
  if (v instanceof Error) return v.stack || `${v.name}: ${v.message}`;
  if (typeof v === "symbol") return String(v);
  if (v && typeof v === "object") {
    try {
      const seen = new WeakSet();
      return JSON.stringify(v, (_k, val) => {
        if (typeof val === "object" && val !== null) {
          if (seen.has(val)) return "[Circular]";
          seen.add(val);
        }
        return typeof val === "symbol" ? String(val) : val;
      });
    } catch {
      try {
        return String(v);
      } catch {
        return "[Unprintable]";
      }
    }
  }
  try {
    return String(v);
  } catch {
    return "[Unprintable]";
  }
}

function renderBrowserConsoleUi() {
  const pre = $("diag-browser-console");
  if (!pre) return;
  const nearBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 28;
  pre.textContent = appState.browserLogs.join("\n");
  if (nearBottom) pre.scrollTop = pre.scrollHeight;
}

function appendBrowserLog(level, text) {
  const ts = new Date().toISOString().slice(11, 23);
  const clean = String(text ?? "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").slice(0, 1200);
  appState.browserLogs.push(`[${ts}] [${level}] ${clean}`);
  if (appState.browserLogs.length > MAX_BROWSER_LOGS) {
    appState.browserLogs.splice(0, appState.browserLogs.length - MAX_BROWSER_LOGS);
  }
  renderBrowserConsoleUi();
}

function installBrowserConsoleMonitor() {
  let state = globalThis[BROWSER_MONITOR_SYM];
  if (!state) {
    const originals = {};
    for (const [method, level] of [
      ["log", "LOG"],
      ["info", "INFO"],
      ["warn", "WARN"],
      ["error", "ERROR"],
    ]) {
      if (typeof console?.[method] === "function") {
        originals[method] = console[method].bind(console);
      }
    }
    state = { originals, hookedWindows: new WeakSet(), sink: null };
    globalThis[BROWSER_MONITOR_SYM] = state;
    for (const [method, level] of [
      ["log", "LOG"],
      ["info", "INFO"],
      ["warn", "WARN"],
      ["error", "ERROR"],
    ]) {
      if (!originals[method]) continue;
      console[method] = (...args) => {
        originals[method](...args);
        try {
          if (state.sink) {
            state.sink(level, args.map(formatBrowserLogArg).join(" "));
          }
        } catch {
          // Never allow diagnostic logging to break application callers.
        }
      };
    }
  }
  state.sink = appendBrowserLog;
  if (typeof window !== "undefined" && typeof window.addEventListener === "function" && !state.hookedWindows.has(window)) {
    state.hookedWindows.add(window);
    window.addEventListener("error", (ev) => {
      try {
        const err = ev?.error;
        const msg = err ? formatBrowserLogArg(err) : `${ev?.message || "Script error"}${ev?.filename ? ` (${ev.filename}:${ev.lineno || 0})` : ""}`;
        if (state.sink) state.sink("uncaught", msg);
      } catch {
        // Ignore logging failure.
      }
    });
    window.addEventListener("unhandledrejection", (ev) => {
      try {
        const reason = ev?.reason;
        const msg = reason instanceof Error
          ? (reason.stack || `${reason.name}: ${reason.message}`)
          : (reason && typeof reason === "object" && typeof reason.stack === "string"
            ? reason.stack
            : (reason && typeof reason === "object" && typeof reason.message === "string"
              ? reason.message
              : formatBrowserLogArg(reason)));
        if (state.sink) state.sink("unhandledrejection", msg);
      } catch {
        // Ignore logging failure.
      }
    });
  }
}

function fireLedFx(kind, opts = {}, deliveryOpts) {
  const transport = appState.transport;
  if (
    !transport ||
    !transport.isConnected() ||
    appState.installBusy ||
    appState.gbBusy ||
    (typeof transport.isTransferBusy === "function" && transport.isTransferBusy())
  ) {
    return Promise.resolve();
  }
  if (typeof transport.sendLedFx === "function") {
    try {
      const p =
        deliveryOpts !== undefined
          ? transport.sendLedFx(kind, opts, deliveryOpts)
          : transport.sendLedFx(kind, opts);
      return Promise.resolve(p).catch((err) => {
        if (deliveryOpts && deliveryOpts.coalesce === false) {
          appendConsoleLine(`[led] ${kind} write failed: ${formatError(err)}`);
        }
        return false;
      });
    } catch (err) {
      if (deliveryOpts && deliveryOpts.coalesce === false) {
        appendConsoleLine(`[led] ${kind} write failed: ${formatError(err)}`);
      }
      return Promise.resolve(false);
    }
  }
  if (typeof transport.rpc === "function") {
    return Promise.resolve(transport.rpc("led_fx", { kind, ...opts })).catch(() => {});
  }
  return Promise.resolve();
}

function formatMsCompact(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "n/a";
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

function formatCurRenderText(cr) {
  if (!cr || typeof cr !== "object") return "";
  const screen = cr.screen || "unknown";
  const done = typeof cr.slicesDone === "number" ? cr.slicesDone : "?";
  const total = typeof cr.slicesTotal === "number" ? cr.slicesTotal : "?";
  const phase = cr.phase || "unknown";
  const elapsed = formatMsCompact(cr.elapsedMs);
  const maxSlice = formatMsCompact(cr.maxSliceMs);
  return `Active: rendering ${screen} (slices ${done}/${total}, phase ${phase}, ${elapsed} elapsed, maxSlice ${maxSlice})`;
}

function formatLastRenderText(lr) {
  if (!lr || typeof lr !== "object") return "";
  const screen = lr.screen || "unknown";
  const total = formatMsCompact(lr.totalMs);
  const statusTag = lr.ok === false ? "err" : "ok";
  const snap = formatMsCompact(lr.snapMs);
  const init = formatMsCompact(lr.initMs);
  const slicesCnt = typeof lr.slices === "number" ? lr.slices : "?";
  const slicesMs = formatMsCompact(lr.slicesMs);
  const maxSlice = formatMsCompact(lr.maxSliceMs);
  const spi = formatMsCompact(lr.spiMs);
  const panel = formatMsCompact(lr.updateMs);
  const sleep = formatMsCompact(lr.sleepMs);
  const memMin = typeof lr.memMin === "number" ? lr.memMin : "n/a";
  const hasRdBl = Boolean(lr.rdMs || lr.blMs);
  const rdBlPart = hasRdBl ? `, rd ${Math.round(lr.rdMs || 0)}ms, bl ${Math.round(lr.blMs || 0)}ms` : "";
  return `Last render: ${screen} ${total} [${statusTag}] (snap ${snap}, init ${init}, ${slicesCnt} slices ${slicesMs} [max ${maxSlice}${rdBlPart}, SPI ${spi}], panel ${panel}, sleep ${sleep}, memMin ${memMin})`;
}

function renderDiagnosticsUi() {
  const sumEl = $("diag-summary");
  if (!sumEl) return;
  const d = appState.diagData;
  if (!d) {
    if (appState.transport && appState.transport.isConnected()) {
      const driver = appState.hasPolyfill
        ? ".boot0 shim"
        : (appState.hasBadge ? "native Badge" : "missing Badge");
      sumEl.textContent =
        `Board: ${appState.boardName || "unknown"} | FW: ${appState.fwVersion || "unknown"} | Driver: ${driver} | FUGU: ${appState.hasFugu ? "loaded" : "not installed"}`;
    } else {
      sumEl.textContent = "Not probed yet. Connect a badge and click Read Badge Diagnostics.";
    }
    return;
  }
  const driver = d.hasPolyfill
    ? ".boot0 shim"
    : (d.hasBadge ? "native Badge" : "missing Badge");
  const freeFlash = typeof d.free === "number" ? `${Math.round(d.free / 1024)} KB free` : "n/a";
  const freeVars = d.mem && typeof d.mem.free === "number" ? `${d.mem.free}/${d.mem.total} vars` : "n/a";
  const filesList = Array.isArray(d.files) ? d.files.join(", ") : "n/a";
  const faultText = d.status && d.status.lastFault ? d.status.lastFault : "none";
  const flogText = typeof d.flogBank === "number" ? ` | Log: flog${d.flogBank} (${d.flogOff || 0}/4096 B)` : "";
  const errFlagsText = Array.isArray(d.errFlags) && d.errFlags.length ? ` | ErrFlags: ${d.errFlags.join(",")}` : "";
  const curRenderText = formatCurRenderText(d.status && d.status.curRender);
  const lastRenderText = formatLastRenderText(d.status && d.status.lastRender);
  const renderSuffix = [curRenderText, lastRenderText].filter(Boolean).map((s) => ` | ${s}`).join("");
  sumEl.textContent =
    `Board: ${d.board || "unknown"} | FW: ${d.fw || "unknown"} | Driver: ${driver} | Flash: ${freeFlash} | Mem: ${freeVars} | Wake: ${d.cause || "cold"} (${d.pin ?? "-"}) | Fault: ${faultText}${flogText}${errFlagsText}${renderSuffix} | Files: [${filesList}]`;
}

function setRepeatStatus(el, msg) {
  if (!el) return;
  el.textContent = el.textContent === msg ? `${msg}\u00A0` : msg;
}

function legacyCopyText(text) {
  if (typeof document === "undefined" || !document.body || typeof document.createElement !== "function") {
    return false;
  }
  const ta = document.createElement("textarea");
  ta.value = String(text ?? "");
  if (typeof ta.setAttribute === "function") ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.left = "-9999px";
  ta.style.top = "0";
  ta.style.opacity = "0";
  const prevFocus = document.activeElement && typeof document.activeElement.focus === "function"
    ? document.activeElement
    : null;
  const host =
    (typeof document.querySelector === "function" && document.querySelector("dialog[open]")) ||
    document.body;
  host.appendChild(ta);
  if (typeof ta.focus === "function") ta.focus({ preventScroll: true });
  if (typeof ta.select === "function") ta.select();
  if (typeof ta.setSelectionRange === "function") {
    ta.setSelectionRange(0, ta.value.length);
  }
  let ok = false;
  try {
    ok = typeof document.execCommand === "function" && Boolean(document.execCommand("copy"));
  } catch {
    ok = false;
  } finally {
    if (typeof ta.remove === "function") ta.remove();
    else if (typeof document.body.removeChild === "function") document.body.removeChild(ta);
    if (prevFocus && prevFocus.isConnected !== false) {
      try {
        prevFocus.focus({ preventScroll: true });
      } catch {
        // Ignore restore-focus failure.
      }
    }
  }
  return ok;
}

function buildDiagnosticsPayload() {
  const telemetryParts = [
    $("tel-connection")?.textContent || "",
    !$("tel-fw")?.hidden && $("tel-fw")?.textContent,
  ].filter(Boolean);
  const curRenderLine = formatCurRenderText(appState.diagData?.status?.curRender);
  const lastRenderLine = formatLastRenderText(appState.diagData?.status?.lastRender);
  let flashLogLines;
  if (appState.deviceLogText && appState.deviceLogText.trim()) {
    flashLogLines = appState.deviceLogText.trim().split("\n").slice(-80);
  } else if (appState.deviceLogStatus === "empty") {
    flashLogLines = ["(flash log empty - 0 entries recorded yet)"];
  } else if (appState.deviceLogStatus === "error") {
    flashLogLines = [`(failed to read flash log: ${appState.deviceLogError || "unknown error"})`];
  } else {
    flashLogLines = ["(not fetched yet)"];
  }
  const lines = [
    `Summary: ${$("diag-summary")?.textContent || ""}`,
    `Telemetry: ${telemetryParts.join(" | ")}`,
    ...(curRenderLine ? [curRenderLine] : []),
    ...(lastRenderLine ? [lastRenderLine] : []),
    appState.diagData ? `Diagnostics JSON: ${JSON.stringify(appState.diagData)}` : "Diagnostics JSON: not probed",
    ...(appState.selfTestReport
      ? ["--- Automated Self-Test Report ---", ...appState.selfTestReport.trim().split("\n")]
      : []),
    "--- Persistent Flash Log (flog0/flog1) ---",
    ...flashLogLines,
    "--- Badge UART Console (latest lines) ---",
    ...(appState.consoleLines.length ? appState.consoleLines.slice(-100) : ["(none recorded)"]),
    "--- Browser Console & Uncaught Errors (latest lines) ---",
    ...(appState.browserLogs.length ? appState.browserLogs.slice(-100) : ["(none recorded)"]),
  ];
  return lines.join("\n");
}

async function refreshLiveDiagnosticsSnapshot(transport) {
  if (!transport || !transport.isConnected() || appState.transport !== transport || appState.diagBusy) {
    return false;
  }
  appState.diagBusy = true;
  let updated = false;
  try {
    if (typeof transport.probeDeviceDiagnostics === "function") {
      const diag = await transport.probeDeviceDiagnostics(2500).catch(() => null);
      if (diag && appState.transport === transport) {
        appState.diagData = diag;
        applyProbeMetadata(diag);
        updateTelemetryUi();
        refreshInstallNotice();
        renderDiagnosticsUi();
        updated = true;
      }
    }
    const logRes = await fetchAndStoreDeviceLog(transport, { checkCurrent: true, clearOnError: true });
    if (logRes) updated = true;
  } catch {
    // Best-effort diagnostics snapshot refresh.
  } finally {
    appState.diagBusy = false;
  }
  return updated;
}

async function copyDiagnosticsReport(statusEl) {
  const initialPayload = buildDiagnosticsPayload();
  let copied = false;
  let initialAsyncOk = false;
  let copyErr = null;
  const hasAsyncClipboard =
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === "function";
  if (hasAsyncClipboard) {
    try {
      const writePromise = navigator.clipboard.writeText(initialPayload);
      await writePromise;
      copied = true;
      initialAsyncOk = true;
    } catch (err) {
      copyErr = err;
    }
  }
  if (!copied) {
    copied = legacyCopyText(initialPayload);
  }
  if (copied) {
    setRepeatStatus(statusEl, "Copied diagnostics to clipboard.");
  } else {
    const msg = copyErr
      ? `Copy failed: ${formatError(copyErr)}`
      : "Clipboard API unavailable in this browser context.";
    setRepeatStatus(statusEl, msg);
  }

  const transport = appState.transport;
  if (
    transport &&
    transport.isConnected() &&
    !isBadgeBusy(transport)
  ) {
    const updated = await refreshLiveDiagnosticsSnapshot(transport);
    if (updated && appState.transport === transport && initialAsyncOk) {
      const refreshedPayload = buildDiagnosticsPayload();
      if (refreshedPayload !== initialPayload) {
        try {
          await navigator.clipboard.writeText(refreshedPayload);
          setRepeatStatus(statusEl, "Copied diagnostics to clipboard.");
        } catch {
          // Preserve initial clipboard success confirmation if user activation lapsed.
        }
      }
    }
  }
}

function setTransferUiBusy(busy) {
  const locked = Boolean(busy);
  for (const id of [
    "btn-gb-submit",
    "btn-gb-more",
    "btn-gb-refresh",
    "btn-gb-random-pair",
    "btn-install-start",
    "btn-install-hello",
    "btn-diag-read",
    "btn-diag-probe-leds",
    "btn-diag-selftest",
    "btn-diag-send",
    "eink-cal-load-btn",
    "btn-connect-ble",
    "btn-connect-serial",
  ]) {
    const el = $(id);
    if (el) el.disabled = locked;
  }
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
    window.dispatchEvent(new CustomEvent("fugu-transfer-busy", { detail: { busy: locked } }));
  }
}

function getActivePlayerName() {
  if (appState.activeProfile && appState.activeProfile.name) return appState.activeProfile.name;
  const typed = sanitizeAsciiText($("gb-name")?.value, 14);
  return typed || "Guest";
}

function clearStoredProfile(storage = globalThis.localStorage) {
  try {
    storage?.removeItem?.(PROFILE_STORAGE_KEY);
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

function cancelActiveUpload() {
  const up = appState.activeUpload;
  if (!up) return;
  appState.activeUpload = null;
  up.resolve({ ok: false });
}

function updateProfileUi() {
  const prof = appState.activeProfile;
  const edit = appState.editingEntry;
  const barText = $("gb-profile-text");
  const logoutBtn = $("btn-profile-logout");
  const keepRow = $("gb-keep-photo-row");
  const keepBox = $("gb-keep-photo");
  const submitBtn = $("btn-gb-submit");
  const topBar = $("top-session-bar");
  const topIcon = $("top-session-icon");
  const topState = $("top-session-state");
  const topText = $("top-session-text");
  const topSignin = $("btn-top-signin");
  const topProfile = $("btn-top-profile");
  const topLogout = $("btn-top-logout");

  if (prof) {
    const hasNum = Number.isInteger(prof.num) && prof.num >= 1;
    const numTag = hasNum ? `#${prof.num} ` : "";
    if (barText) {
      if (prof.pending) {
        barText.textContent = `Uploading profile: ${numTag}${prof.name} (Logged in - you can play games now!)`;
      } else {
        barText.textContent = edit
          ? `Logged in as #${prof.num} ${prof.name} (Editing Guestbook Entry)`
          : `Active Guestbook Profile: #${prof.num} ${prof.name} (Games & scores sync to your profile)`;
      }
    }
    if (logoutBtn) logoutBtn.hidden = false;
    if (topBar && topBar.dataset) topBar.dataset.loggedIn = "true";
    if (topIcon) topIcon.textContent = "\u2713";
    if (topState) {
      topState.textContent = prof.pending
        ? (hasNum ? `Logged In: #${prof.num} (Syncing)` : "Logged In (Syncing)")
        : `Logged In: #${prof.num}`;
    }
    if (topText) {
      topText.textContent = prof.pending
        ? `Uploading profile: ${numTag}${prof.name} - play Tic Tac Toe or Don't Puff! now and scores will save automatically.`
        : `Signed in as #${prof.num} ${prof.name} - Tic Tac Toe & Don't Puff! scores save to your badge profile.`;
    }
    if (topSignin) topSignin.hidden = true;
    if (topProfile) topProfile.hidden = false;
    if (topLogout) topLogout.hidden = false;
  } else {
    if (barText) barText.textContent = "Active Guestbook Profile: New visitor";
    if (logoutBtn) logoutBtn.hidden = true;
    if (topBar && topBar.dataset) topBar.dataset.loggedIn = "false";
    if (topIcon) topIcon.textContent = "!";
    if (topState) topState.textContent = "Not Logged In";
    if (topText) {
      topText.textContent = "Browsing as New Visitor - Sign the Guestbook or pick your entry so game scores save to your badge profile.";
    }
    if (topSignin) topSignin.hidden = false;
    if (topProfile) topProfile.hidden = true;
    if (topLogout) topLogout.hidden = true;
  }

  const canKeep = Boolean(edit && typeof edit.slot === "number" && edit.slot >= 0);
  if (keepRow) keepRow.hidden = !canKeep;
  if (!canKeep && keepBox) keepBox.checked = false;
  if (submitBtn) submitBtn.textContent = edit ? `Update #${edit.num} on Badge` : "Send to Badge";
  renderTopSessionAvatar();
}

function blitProfileCanvasTo(targetCanvas, cachedCanvas) {
  if (!targetCanvas || !cachedCanvas) return false;
  const ctx = targetCanvas.getContext?.("2d");
  if (!ctx) return false;
  if (cachedCanvas.lastPutImageData && typeof ctx.putImageData === "function") {
    ctx.putImageData(
      {
        data: new Uint8ClampedArray(cachedCanvas.lastPutImageData),
        width: PORTHOLE_SIZE,
        height: PORTHOLE_SIZE,
      },
      0,
      0
    );
    return true;
  }
  if (typeof ctx.drawImage === "function") {
    if ("imageSmoothingEnabled" in ctx) ctx.imageSmoothingEnabled = true;
    if ("imageSmoothingQuality" in ctx) ctx.imageSmoothingQuality = "high";
    ctx.clearRect?.(0, 0, targetCanvas.width || PORTHOLE_SIZE, targetCanvas.height || PORTHOLE_SIZE);
    ctx.drawImage(
      cachedCanvas,
      0,
      0,
      targetCanvas.width || PORTHOLE_SIZE,
      targetCanvas.height || PORTHOLE_SIZE
    );
    return true;
  }
  return false;
}

function renderTopSessionAvatar() {
  const avatar = $("top-session-avatar");
  if (!avatar) return false;
  const cached = appState.activeProfile ? getCalibratedProfileCanvas() : null;
  if (!cached) {
    avatar.hidden = true;
    avatar._paintedCanvas = null;
    return false;
  }
  if (avatar._paintedCanvas !== cached) {
    if (!blitProfileCanvasTo(avatar, cached)) {
      avatar.hidden = true;
      avatar._paintedCanvas = null;
      return false;
    }
    avatar._paintedCanvas = cached;
  }
  avatar.hidden = false;
  return true;
}

function setActiveProfilePhoto(indices, { sticker = null } = {}) {
  if (indices && indices.length === PORTHOLE_SIZE * PORTHOLE_SIZE) {
    appState.activeProfilePhoto = {
      indices: new Uint8Array(indices),
      width: PORTHOLE_SIZE,
      height: PORTHOLE_SIZE,
      sticker: sticker || null,
    };
  } else {
    appState.activeProfilePhoto = null;
  }
  appState.activeProfileCanvas = null;
  renderTopSessionAvatar();
  if (appState.route === "tictactoe") renderTicTacToe();
}

function resolveProfilePhotoIndices() {
  const prof = appState.activeProfile;
  if (!prof) return null;
  if (appState.activeProfilePhoto && appState.activeProfilePhoto.indices) {
    return appState.activeProfilePhoto.indices;
  }
  const entry =
    (appState.editingEntry && (!prof.num || appState.editingEntry.num === prof.num) ? appState.editingEntry : null) ||
    (prof.num ? (appState.guestbook || []).find((e) => e && e.num === prof.num) : null);
  if (entry && typeof entry.slot === "number" && entry.slot >= 0) {
    const cached = getCachedBadgePhoto(entry.slot, entry.num);
    if (cached && cached.indices) return cached.indices;
  }
  if (!(entry && entry.sticker) && Number.isInteger(prof.num) && prof.num >= 1) {
    for (const item of appState.badgePhotoCache.values()) {
      if (item && item.num === prof.num && item.indices) {
        return item.indices;
      }
    }
  }
  if (entry && entry.sticker && srcCtx) {
    try {
      const work = createWorkCanvas(PORTHOLE_SIZE, PORTHOLE_SIZE);
      if (work.ctx && typeof work.ctx.getImageData === "function") {
        drawReefSticker(work.ctx, entry.sticker, PORTHOLE_SIZE, PORTHOLE_SIZE);
        const imgData = work.ctx.getImageData(0, 0, PORTHOLE_SIZE, PORTHOLE_SIZE);
        if (imgData && imgData.data) {
          const indices = composeVictorianPorthole352(imgData.data, PORTHOLE_SIZE, PORTHOLE_SIZE, {
            brightness: 0,
            contrast: 38,
          });
          appState.activeProfilePhoto = {
            indices,
            width: PORTHOLE_SIZE,
            height: PORTHOLE_SIZE,
            sticker: entry.sticker,
          };
          appState.activeProfileCanvas = null;
          return indices;
        }
      }
    } catch {
      // Fall back to text mark if offscreen sticker rendering is unavailable.
    }
  }
  return null;
}

function getCalibratedProfileCanvas() {
  const indices = resolveProfilePhotoIndices();
  if (!indices) return null;
  const cached = appState.activeProfileCanvas;
  if (cached && cached._srcIndices === indices && cached._tuningRef === appState.einkTuning) {
    return cached;
  }
  const work = createWorkCanvas(PORTHOLE_SIZE, PORTHOLE_SIZE);
  if (!paintIndicesToCanvas(work.canvas, indices, PORTHOLE_SIZE, PORTHOLE_SIZE, appState.einkTuning, { smoothRadius: 5 })) {
    return null;
  }
  work.canvas._srcIndices = indices;
  work.canvas._tuningRef = appState.einkTuning;
  appState.activeProfileCanvas = work.canvas;
  return work.canvas;
}

function setActiveProfile(profile, editingEntry = null) {
  const prev = appState.activeProfile;
  const nextNum = profile && Number.isInteger(profile.num) && profile.num >= 1 ? profile.num : null;
  const nextPending = Boolean(profile && profile.pending);
  if (appState.activeUpload && !nextPending) {
    const switchingAway =
      !profile ||
      (prev && prev.pending && (nextNum === null || (appState.editingEntry && appState.editingEntry.num !== nextNum)));
    if (switchingAway) cancelActiveUpload();
  }
  appState.activeProfile = profile
    ? {
        num: nextNum,
        name: sanitizeAsciiText(profile.name, 14) || "Guest",
        pending: nextPending,
      }
    : null;
  appState.editingEntry = editingEntry || null;
  if (!profile && !editingEntry) {
    appState.editingConfirmPending = false;
    appState.activeProfilePhoto = null;
    appState.activeProfileCanvas = null;
  } else if (profile && !nextPending && prev && prev.num !== nextNum) {
    appState.activeProfileCanvas = null;
  }
  if (!profile) {
    clearStoredProfile();
  }
  updateProfileUi();
  if (appState.route === "tictactoe") renderTicTacToe();
}

function persistBadgePhotoCacheToStorage(storage = globalThis.localStorage) {
  try {
    if (!storage || typeof storage.setItem !== "function") return;
    const entries = Array.from(appState.badgePhotoCache.values())
      .sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0))
      .slice(0, BADGE_PHOTO_CACHE_MAX);
    const serialized = entries.map((item) => {
      const packed = packEspruinoImage2Bit(item.indices, item.width, item.height, { framed: item.framed !== false });
      return {
        slot: item.slot,
        width: item.width,
        height: item.height,
        framed: item.framed !== false,
        name: item.name || "",
        num: Number.isInteger(item.num) ? item.num : null,
        savedAt: item.savedAt || Date.now(),
        b64: toBase64(packed),
      };
    });
    while (serialized.length > 0) {
      try {
        storage.setItem(BADGE_PHOTO_CACHE_KEY, JSON.stringify(serialized));
        badgePhotoLsWriteSeq += 1;
        return;
      } catch {
        serialized.pop();
      }
    }
    storage.removeItem?.(BADGE_PHOTO_CACHE_KEY);
    badgePhotoLsWriteSeq += 1;
  } catch {
    // Ignore storage quota or sandbox errors.
  }
}

function loadBadgePhotoCacheFromStorage(storage = globalThis.localStorage) {
  appState.badgePhotoCache.clear();
  try {
    if (!storage || typeof storage.getItem !== "function") return 0;
    const raw = storage.getItem(BADGE_PHOTO_CACHE_KEY);
    if (!raw) return 0;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return 0;
    const decoded = [];
    for (const item of parsed) {
      if (!item || !Number.isInteger(item.slot) || item.slot < 0 || item.slot >= 32 || typeof item.b64 !== "string") {
        continue;
      }
      try {
        const bytes = fromBase64(item.b64);
        const unpacked = unpackEspruinoImage2Bit(bytes);
        if (unpacked.width !== PORTHOLE_SIZE || unpacked.height !== PORTHOLE_SIZE) continue;
        decoded.push({
          slot: item.slot,
          width: unpacked.width,
          height: unpacked.height,
          framed: true,
          indices: unpacked.indices,
          name: sanitizeAsciiText(item.name || "", 14),
          num: Number.isInteger(item.num) ? item.num : null,
          savedAt: typeof item.savedAt === "number" ? item.savedAt : Date.now(),
        });
      } catch {
        // Skip corrupt cached photo entries cleanly.
      }
    }
    decoded.sort((a, b) => (a.savedAt || 0) - (b.savedAt || 0));
    for (const entry of decoded.slice(-BADGE_PHOTO_CACHE_MAX)) {
      appState.badgePhotoCache.set(entry.slot, entry);
    }
    return appState.badgePhotoCache.size;
  } catch {
    return 0;
  }
}

let badgePhotoDbPromise = null;
let badgePhotoDbPromiseIdb = null;
let badgePhotoMutationSeq = 0;
const badgePhotoSlotSeq = new Map();
let badgePhotoLsWriteSeq = 0;
let guestbookSyncSeq = 0;

function hasObjectStore(db, storeName) {
  const names = db?.objectStoreNames;
  if (!names) return false;
  if (typeof names.contains === "function") return names.contains(storeName);
  if (typeof names.has === "function") return names.has(storeName);
  if (typeof names.includes === "function") return names.includes(storeName);
  return false;
}

function openBadgePhotoDb(idb = globalThis.indexedDB) {
  if (!idb || typeof idb.open !== "function") return Promise.resolve(null);
  const isDefaultIdb = typeof globalThis !== "undefined" && idb === globalThis.indexedDB;
  if (isDefaultIdb && badgePhotoDbPromise && badgePhotoDbPromiseIdb === idb) {
    return badgePhotoDbPromise;
  }
  let openPromise = null;
  let failed = false;
  const clearCached = () => {
    failed = true;
    if (openPromise && badgePhotoDbPromise === openPromise) {
      badgePhotoDbPromise = null;
      badgePhotoDbPromiseIdb = null;
    }
  };
  openPromise = new Promise((resolve) => {
    let settled = false;
    const finish = (db) => {
      if (!db) failed = true;
      if (!settled) {
        settled = true;
        resolve(db);
      }
    };
    let req;
    try {
      req = idb.open(BADGE_PHOTO_IDB_NAME, 1);
    } catch {
      clearCached();
      finish(null);
      return;
    }
    if (!req) {
      clearCached();
      finish(null);
      return;
    }
    req.onupgradeneeded = (ev) => {
      try {
        const db = ev?.target?.result || req.result;
        if (db && !hasObjectStore(db, BADGE_PHOTO_IDB_STORE)) {
          db.createObjectStore(BADGE_PHOTO_IDB_STORE, { keyPath: "slot" });
        }
      } catch {
        // Ignore upgrade errors; onerror/onsuccess will handle result.
      }
    };
    req.onsuccess = (ev) => {
      const db = ev?.target?.result || req.result || null;
      if (!db) {
        clearCached();
        finish(null);
        return;
      }
      const prevOnClose = db.onclose;
      db.onclose = (...args) => {
        clearCached();
        if (typeof prevOnClose === "function") prevOnClose.apply(db, args);
      };
      const prevOnVersionChange = db.onversionchange;
      db.onversionchange = (...args) => {
        clearCached();
        try {
          db.close?.();
        } catch {
          // Ignore close failures on versionchange.
        }
        if (typeof prevOnVersionChange === "function") prevOnVersionChange.apply(db, args);
      };
      finish(db);
    };
    req.onerror = () => {
      clearCached();
      finish(null);
    };
    req.onblocked = () => {
      clearCached();
      finish(null);
    };
  });
  if (isDefaultIdb && !failed) {
    badgePhotoDbPromise = openPromise;
    badgePhotoDbPromiseIdb = idb;
  }
  return openPromise;
}

async function putBadgePhotoInDb(record, idb = globalThis.indexedDB) {
  if (!record || !Number.isInteger(record.slot) || record.slot < 0 || record.slot >= 32) return false;
  const width = record.width || PORTHOLE_SIZE;
  const height = record.height || PORTHOLE_SIZE;
  if (width !== PORTHOLE_SIZE || height !== PORTHOLE_SIZE) return false;
  if (!record.indices || record.indices.length !== width * height) return false;
  const db = await openBadgePhotoDb(idb);
  if (!db) return false;
  try {
    const packed = packEspruinoImage2Bit(record.indices, width, height, { framed: record.framed !== false });
    const row = {
      slot: record.slot,
      width,
      height,
      framed: record.framed !== false,
      name: record.name || "",
      num: Number.isInteger(record.num) ? record.num : null,
      savedAt: record.savedAt || Date.now(),
      packed,
    };
    return await new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (!settled) {
          settled = true;
          resolve(ok);
        }
      };
      try {
        const tx = db.transaction(BADGE_PHOTO_IDB_STORE, "readwrite");
        tx.oncomplete = () => done(true);
        tx.onerror = () => done(false);
        tx.onabort = () => done(false);
        const store = tx.objectStore(BADGE_PHOTO_IDB_STORE);
        const req = store.put(row);
        if (req) req.onerror = () => done(false);
      } catch {
        done(false);
      }
    });
  } catch {
    return false;
  }
}

async function deleteBadgePhotoFromDb(slot, idb = globalThis.indexedDB) {
  if (!Number.isInteger(slot) || slot < 0 || slot >= 32) return false;
  const db = await openBadgePhotoDb(idb);
  if (!db) return false;
  return await new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (!settled) {
        settled = true;
        resolve(ok);
      }
    };
    try {
      const tx = db.transaction(BADGE_PHOTO_IDB_STORE, "readwrite");
      tx.oncomplete = () => done(true);
      tx.onerror = () => done(false);
      tx.onabort = () => done(false);
      const store = tx.objectStore(BADGE_PHOTO_IDB_STORE);
      const req = store.delete(slot);
      if (req) req.onerror = () => done(false);
    } catch {
      done(false);
    }
  });
}

async function loadBadgePhotoCacheFromDb(idb = globalThis.indexedDB, storage = globalThis.localStorage) {
  const startSeq = badgePhotoMutationSeq;
  const startLsSeq = badgePhotoLsWriteSeq;
  let initialRawStorage = null;
  try {
    initialRawStorage = storage?.getItem?.(BADGE_PHOTO_CACHE_KEY) ?? null;
  } catch {
    initialRawStorage = null;
  }
  const db = await openBadgePhotoDb(idb);
  if (!db) return 0;
  let rows;
  try {
    rows = await new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(BADGE_PHOTO_IDB_STORE, "readonly");
        tx.onerror = () => reject(tx.error || new Error("IDB read failed"));
        tx.onabort = () => reject(tx.error || new Error("IDB read aborted"));
        const store = tx.objectStore(BADGE_PHOTO_IDB_STORE);
        const req = store.getAll();
        req.onerror = () => reject(req.error || new Error("IDB getAll failed"));
        req.onsuccess = (ev) => resolve(ev?.target?.result ?? req.result ?? []);
      } catch (err) {
        reject(err);
      }
    });
  } catch {
    return 0;
  }
  if (!Array.isArray(rows)) rows = [];

  let loadedFromDb = 0;
  const dbSavedAtBySlot = new Map();
  for (const row of rows) {
    if (!row || !Number.isInteger(row.slot) || row.slot < 0 || row.slot >= 32) continue;
    if ((badgePhotoSlotSeq.get(row.slot) || 0) > startSeq) continue;
    try {
      let bytes = null;
      if (row.packed instanceof Uint8Array) {
        bytes = row.packed;
      } else if (row.packed instanceof ArrayBuffer) {
        bytes = new Uint8Array(row.packed);
      } else if (ArrayBuffer.isView(row.packed)) {
        bytes = new Uint8Array(row.packed.buffer, row.packed.byteOffset, row.packed.byteLength);
      } else if (typeof row.b64 === "string") {
        bytes = fromBase64(row.b64);
      }
      if (!bytes) continue;
      const unpacked = unpackEspruinoImage2Bit(bytes);
      if (unpacked.width !== PORTHOLE_SIZE || unpacked.height !== PORTHOLE_SIZE) continue;
      const dbSavedAt = typeof row.savedAt === "number" && Number.isFinite(row.savedAt) ? row.savedAt : 0;
      const prevDbTs = dbSavedAtBySlot.get(row.slot);
      if (prevDbTs === undefined || dbSavedAt > prevDbTs) {
        dbSavedAtBySlot.set(row.slot, dbSavedAt);
      }
      const record = {
        slot: row.slot,
        width: unpacked.width,
        height: unpacked.height,
        framed: row.framed !== undefined ? Boolean(row.framed) : Boolean(unpacked.framed !== false),
        indices: unpacked.indices,
        name: sanitizeAsciiText(row.name || "", 14),
        num: Number.isInteger(row.num) ? row.num : null,
        savedAt: dbSavedAt || Date.now(),
      };
      const existing = appState.badgePhotoCache.get(record.slot);
      if (!existing || record.savedAt >= (existing.savedAt || 0)) {
        appState.badgePhotoCache.set(record.slot, record);
      }
      loadedFromDb += 1;
    } catch {
      // Skip corrupt IndexedDB entries cleanly.
    }
  }

  if (appState.badgePhotoCache.size > BADGE_PHOTO_CACHE_MAX) {
    const sorted = Array.from(appState.badgePhotoCache.values())
      .sort((a, b) => (a.savedAt || 0) - (b.savedAt || 0))
      .slice(-BADGE_PHOTO_CACHE_MAX);
    appState.badgePhotoCache.clear();
    for (const item of sorted) {
      appState.badgePhotoCache.set(item.slot, item);
    }
  }

  const toMigrate = Array.from(appState.badgePhotoCache.values());
  let writeFailures = 0;
  for (const item of toMigrate) {
    if ((badgePhotoSlotSeq.get(item.slot) || 0) > startSeq) continue;
    if (appState.badgePhotoCache.get(item.slot) !== item) continue;
    const dbSavedAt = dbSavedAtBySlot.get(item.slot);
    if (dbSavedAt === undefined || (item.savedAt || 0) > dbSavedAt) {
      const ok = await putBadgePhotoInDb(item, idb);
      if (!ok) writeFailures += 1;
    }
  }
  if (writeFailures === 0 && initialRawStorage !== null && badgePhotoLsWriteSeq === startLsSeq) {
    try {
      if (storage?.getItem?.(BADGE_PHOTO_CACHE_KEY) === initialRawStorage) {
        storage?.removeItem?.(BADGE_PHOTO_CACHE_KEY);
      }
    } catch {
      // Ignore storage removal errors.
    }
  }

  if (guestbookSyncSeq > 0 && Array.isArray(appState.guestbook) && appState.guestbook.length > 0) {
    pruneStaleBadgePhotoCacheEntries(storage, idb);
  }
  if (loadedFromDb > 0 && appState.activeProfile) {
    appState.activeProfileCanvas = null;
  }
  renderEinkCalCacheList();
  if (loadedFromDb > 0) {
    renderGuestbookLog();
  }
  renderTopSessionAvatar();
  if (appState.route === "tictactoe") renderTicTacToe();
  return loadedFromDb;
}

function getCachedBadgePhoto(slot, expectedNum = null) {
  if (!Number.isInteger(slot) || slot < 0 || slot >= 32) return null;
  const item = appState.badgePhotoCache.get(slot) || null;
  if (!item) return null;
  if (
    expectedNum !== null &&
    Number.isInteger(expectedNum) &&
    expectedNum >= 1 &&
    Number.isInteger(item.num) &&
    item.num >= 1 &&
    item.num !== expectedNum
  ) {
    return null;
  }
  return item;
}

function rememberBadgePhoto(slot, photoData, storage = globalThis.localStorage, idb = globalThis.indexedDB) {
  if (!Number.isInteger(slot) || slot < 0 || slot >= 32 || !photoData || !photoData.indices) return null;
  const width = photoData.width || PORTHOLE_SIZE;
  const height = photoData.height || PORTHOLE_SIZE;
  if (width !== PORTHOLE_SIZE || height !== PORTHOLE_SIZE) return null;
  const guestMatch = (appState.guestbook || []).find((e) => e && e.slot === slot);
  const record = {
    slot,
    width,
    height,
    framed: photoData.framed !== undefined ? Boolean(photoData.framed) : true,
    indices: new Uint8Array(photoData.indices),
    name: sanitizeAsciiText(photoData.name || guestMatch?.name || "", 14),
    num: Number.isInteger(photoData.num) ? photoData.num : (guestMatch ? guestMatch.num : null),
    savedAt: Date.now(),
  };
  badgePhotoMutationSeq += 1;
  badgePhotoSlotSeq.set(slot, badgePhotoMutationSeq);
  appState.badgePhotoCache.delete(slot);
  appState.badgePhotoCache.set(slot, record);
  const evictedSlots = [];
  while (appState.badgePhotoCache.size > BADGE_PHOTO_CACHE_MAX) {
    let oldestSlot = null;
    let oldestSavedAt = Infinity;
    for (const item of appState.badgePhotoCache.values()) {
      if (item.slot === slot) continue;
      const ts = typeof item.savedAt === "number" && Number.isFinite(item.savedAt) ? item.savedAt : 0;
      if (oldestSlot === null || ts < oldestSavedAt) {
        oldestSlot = item.slot;
        oldestSavedAt = ts;
      }
    }
    if (oldestSlot === null) break;
    appState.badgePhotoCache.delete(oldestSlot);
    badgePhotoSlotSeq.set(oldestSlot, badgePhotoMutationSeq);
    evictedSlots.push(oldestSlot);
  }
  if (idb && typeof idb.open === "function") {
    for (const evictedSlot of evictedSlots) {
      deleteBadgePhotoFromDb(evictedSlot, idb).catch(() => {});
    }
    putBadgePhotoInDb(record, idb)
      .then((ok) => {
        if (!ok) persistBadgePhotoCacheToStorage(storage);
      })
      .catch(() => persistBadgePhotoCacheToStorage(storage));
  } else {
    persistBadgePhotoCacheToStorage(storage);
  }
  renderEinkCalCacheList();
  if (appState.activeProfile) {
    appState.activeProfileCanvas = null;
    renderTopSessionAvatar();
    if (appState.route === "tictactoe") renderTicTacToe();
  }
  return record;
}

function forgetCachedBadgePhoto(slot, storage = globalThis.localStorage, idb = globalThis.indexedDB) {
  if (!Number.isInteger(slot) || slot < 0 || slot >= 32) return false;
  badgePhotoMutationSeq += 1;
  badgePhotoSlotSeq.set(slot, badgePhotoMutationSeq);
  const deleted = appState.badgePhotoCache.delete(slot);
  const hasIdb = Boolean(idb && typeof idb.open === "function");
  if (hasIdb) {
    deleteBadgePhotoFromDb(slot, idb).catch(() => {});
  }
  let hasFallbackInStorage = false;
  try {
    hasFallbackInStorage = Boolean(
      storage && typeof storage.getItem === "function" && storage.getItem(BADGE_PHOTO_CACHE_KEY)
    );
  } catch {
    hasFallbackInStorage = false;
  }
  if (deleted && (!hasIdb || hasFallbackInStorage)) {
    persistBadgePhotoCacheToStorage(storage);
  }
  if (deleted) {
    renderEinkCalCacheList();
    if (appState.activeProfile) {
      appState.activeProfileCanvas = null;
      renderTopSessionAvatar();
      if (appState.route === "tictactoe") renderTicTacToe();
    }
  }
  return deleted;
}

function pruneStaleBadgePhotoCacheEntries(storage = globalThis.localStorage, idb = globalThis.indexedDB) {
  if (!Array.isArray(appState.guestbook) || appState.guestbook.length === 0 || appState.badgePhotoCache.size === 0) {
    return 0;
  }
  let pruned = 0;
  for (const entry of appState.guestbook) {
    if (!entry) continue;
    if (typeof entry.slot === "number" && entry.slot >= 0) {
      const cached = appState.badgePhotoCache.get(entry.slot);
      if (cached && Number.isInteger(cached.num) && cached.num >= 1 && entry.num >= 1 && cached.num !== entry.num) {
        if (forgetCachedBadgePhoto(entry.slot, storage, idb)) pruned += 1;
      }
    } else if (entry.slot === null && entry.sticker && entry.num >= 1) {
      for (const [cachedSlot, item] of Array.from(appState.badgePhotoCache.entries())) {
        if (item && item.num === entry.num) {
          if (forgetCachedBadgePhoto(cachedSlot, storage, idb)) pruned += 1;
        }
      }
    }
  }
  return pruned;
}

function listCachedBadgePhotos() {
  return Array.from(appState.badgePhotoCache.values()).sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
}

function applyReconstructedPhotoToRaw(indices, width = PORTHOLE_SIZE, height = PORTHOLE_SIZE, framed = true) {
  const recon = reconstructSoftPortraitFromIndices(indices, width, height, { framed });
  if (rawCtx) {
    const tmp = createWorkCanvas(recon.width, recon.height);
    if (tmp.ctx) {
      let tmpImg = null;
      if (typeof tmp.ctx.createImageData === "function") {
        tmpImg = tmp.ctx.createImageData(recon.width, recon.height);
        if (tmpImg && tmpImg.data && tmpImg.data.length === recon.rgba.length) {
          tmpImg.data.set(recon.rgba);
        }
      } else if (typeof tmp.ctx.getImageData === "function") {
        tmpImg = tmp.ctx.getImageData(0, 0, recon.width, recon.height);
        if (tmpImg && tmpImg.data && tmpImg.data.length === recon.rgba.length) {
          tmpImg.data.set(recon.rgba);
        }
      }
      if (!tmpImg) tmpImg = { data: recon.rgba, width: recon.width, height: recon.height };
      tmp.ctx.putImageData?.(tmpImg, 0, 0);
      rawCtx.save?.();
      if ("imageSmoothingEnabled" in rawCtx) rawCtx.imageSmoothingEnabled = true;
      if ("imageSmoothingQuality" in rawCtx) rawCtx.imageSmoothingQuality = "high";
      rawCtx.clearRect?.(0, 0, rawCanvas.width, rawCanvas.height);
      rawCtx.drawImage?.(tmp.canvas, 0, 0, recon.width, recon.height, 0, 0, rawCanvas.width, rawCanvas.height);
      rawCtx.restore?.();
    }
  }
  return recon;
}

function applyLoadedGuestbookPhotoUi(entry, photoRecord, { fromCache = false } = {}) {
  applyReconstructedPhotoToRaw(photoRecord.indices, photoRecord.width, photoRecord.height, photoRecord.framed);
  appState.cameraFrozen = true;
  appState.cropZoom = 1;
  appState.cropPanX = 0;
  appState.cropPanY = 0;
  if ($("gb-brightness")) $("gb-brightness").value = "0";
  if ($("gb-contrast")) $("gb-contrast").value = "0";
  if ($("gb-brightness-val")) $("gb-brightness-val").textContent = "0";
  if ($("gb-contrast-val")) $("gb-contrast-val").textContent = "0";
  if ($("gb-name")) $("gb-name").value = entry.name || "";
  if ($("gb-note")) $("gb-note").value = entry.note || "";
  if ($("gb-note-count")) $("gb-note-count").textContent = String(($("gb-note")?.value || "").length);
  appState.photoCaptured = true;
  appState.photoNeedsUpload = false;
  setActiveProfile({ num: entry.num, name: entry.name }, entry);
  appState.editingConfirmPending = true;
  if (appState.portraitMode !== "camera") {
    setPortraitMode("camera");
  }
  if ($("gb-keep-photo")) $("gb-keep-photo").checked = true;
  syncCropSliderUi();
  // Paint the exact lossless badge photo indices initially so Keep Existing Photo matches what is on badge!
  appState.latestIndices = new Uint8Array(photoRecord.indices);
  setActiveProfilePhoto(photoRecord.indices);
  renderGuestbookPreviewFromLatestIndices();
  updateProfileUi();
  const statusEl = $("gb-status");
  if (statusEl) {
    statusEl.textContent = fromCache
      ? `Loaded remembered photo for #${entry.num} (${entry.name}) from p_${entry.slot}.img. Editing Name or Note saves without re-uploading; adjust Brightness, Contrast, Zoom, or Pan (or snap a new photo) to upload a new image.`
      : `Loaded 2-bit badge reconstruction from p_${entry.slot}.img for #${entry.num} (${entry.name}) and remembered it locally. Editing Name or Note saves without re-uploading; adjust Brightness, Contrast, Zoom, or Pan to upload an adjusted image.`;
  }
}

function clearGuestbookCapturedPhoto() {
  appState.photoCaptured = false;
  appState.photoNeedsUpload = false;
  appState.latestIndices = null;
  appState.cameraFrozen = false;
  if (rawCtx && rawCanvas) {
    rawCtx.clearRect?.(0, 0, rawCanvas.width, rawCanvas.height);
  }
  const preview = $("gb-preview-canvas");
  const pCtx = preview?.getContext?.("2d", { willReadFrequently: true });
  if (pCtx && preview) {
    pCtx.clearRect?.(0, 0, preview.width || PORTHOLE_SIZE, preview.height || PORTHOLE_SIZE);
  }
}

function loginGuestbookEntry(entry) {
  if (!entry) return;
  const hasUnsavedNewPhoto = Boolean(appState.photoCaptured && appState.photoNeedsUpload !== false && appState.latestIndices);
  $("gb-name").value = entry.name || "";
  $("gb-note").value = entry.note || "";
  $("gb-note-count").textContent = String($("gb-note").value.length);
  cancelActiveUpload();
  appState.activeProfilePhoto = null;
  appState.activeProfileCanvas = null;
  setActiveProfile({ num: entry.num, name: entry.name }, entry);
  appState.editingConfirmPending = true;

  const hasPhoto = typeof entry.slot === "number" && entry.slot >= 0;
  if (hasUnsavedNewPhoto) {
    if (appState.portraitMode !== "camera") setPortraitMode("camera");
    if ($("gb-keep-photo")) $("gb-keep-photo").checked = false;
    updateProfileUi();
    $("gb-status").textContent = hasPhoto
      ? `Loaded #${entry.num} (${entry.name}) for editing with your newly captured photo ready to send (or check "Keep Existing Photo").`
      : `Loaded #${entry.num} (${entry.name}) for editing with your newly captured photo ready to send.`;
  } else {
    if (hasPhoto) {
      const cached = getCachedBadgePhoto(entry.slot, entry.num);
      if (cached) {
        applyLoadedGuestbookPhotoUi(entry, cached, { fromCache: true });
      } else {
        clearGuestbookCapturedPhoto();
        if (appState.portraitMode !== "camera") setPortraitMode("camera");
        if ($("gb-keep-photo")) $("gb-keep-photo").checked = true;
        updateProfileUi();
        $("gb-status").textContent =
          `Loaded #${entry.num} (${entry.name}) for editing. Leave "Keep Existing Photo" checked to update name/note without re-uploading, or click Load Photo / snap a new one.`;
      }
    } else if (entry.sticker) {
      clearGuestbookCapturedPhoto();
      appState.selectedSticker = entry.sticker;
      for (const b of document.querySelectorAll(".sticker-btn")) {
        b.setAttribute("aria-pressed", b.dataset.sticker === entry.sticker ? "true" : "false");
      }
      setPortraitMode("sticker");
      updateProfileUi();
      $("gb-status").textContent = `Loaded #${entry.num} (${entry.name}) for editing.`;
    } else {
      clearGuestbookCapturedPhoto();
      updateProfileUi();
      $("gb-status").textContent = `Loaded #${entry.num} (${entry.name}) for editing.`;
    }
  }
  announce(`Logged in as guest ${entry.name}`);
}

async function loadGuestbookEntryPhoto(entry, { forceRefresh = false } = {}) {
  if (!entry || typeof entry.slot !== "number" || entry.slot < 0) return false;
  const cached = !forceRefresh ? getCachedBadgePhoto(entry.slot, entry.num) : null;
  if (cached) {
    applyLoadedGuestbookPhotoUi(entry, cached, { fromCache: true });
    announce(`Loaded remembered photo for ${entry.name}`);
    return true;
  }
  const transport = appState.transport;
  const statusEl = $("gb-status");
  if (!transport || !transport.isConnected() || typeof transport.readBadgePhoto !== "function") {
    if (statusEl) statusEl.textContent = "Connect BLE or USB-C Serial first to load a saved photo from badge flash.";
    return false;
  }
  if (isBadgeBusy(transport)) {
    if (statusEl) statusEl.textContent = "Another badge transfer is already in progress.";
    return false;
  }

  const prog = $("gb-progress");
  appState.gbBusy = true;
  setTransferUiBusy(true);
  if (prog) {
    prog.hidden = false;
    prog.value = 5;
  }
  if (statusEl) {
    statusEl.textContent = `Reading p_${entry.slot}.img from badge flash for #${entry.num} (${entry.name})...`;
  }
  appendConsoleLine(`[gb_photo] Reading p_${entry.slot}.img for #${entry.num} (${entry.name})...`);
  try {
    const res = await transport.readBadgePhoto(entry.slot, {
      onProgress(done, total) {
        if (prog) prog.value = total ? Math.round((done / total) * 100) : 100;
      },
    });
    if (appState.transport !== transport) return false;
    const saved = rememberBadgePhoto(entry.slot, {
      width: res.width,
      height: res.height,
      framed: res.framed !== undefined ? res.framed : true,
      indices: res.indices,
      name: entry.name,
      num: entry.num,
    }) || {
      slot: entry.slot,
      width: res.width,
      height: res.height,
      framed: res.framed !== undefined ? res.framed : true,
      indices: res.indices,
    };
    applyLoadedGuestbookPhotoUi(entry, saved, { fromCache: false });
    if (prog) prog.value = 100;
    appendConsoleLine(`[gb_photo] Loaded p_${entry.slot}.img (${res.width}x${res.height}) and cached locally.`);
    announce(`Loaded badge photo reconstruction for ${entry.name}`);
    return true;
  } catch (err) {
    const errMsg = formatError(err);
    appendConsoleLine(`[gb_photo] Error reading p_${entry.slot}.img: ${errMsg}`);
    console.error(`[gb_photo] Could not load p_${entry.slot}.img:`, err);
    if (appState.transport === transport && statusEl) {
      statusEl.textContent = `Could not load photo from p_${entry.slot}.img: ${errMsg}`;
    }
    return false;
  } finally {
    appState.gbBusy = false;
    setTransferUiBusy(appState.installBusy || appState.diagBusy);
    renderGuestbookLog();
    if (prog) {
      setTimeout(() => {
        prog.hidden = true;
      }, 600);
    }
  }
}

function renderGuestbookLog() {
  const list = $("gb-log-list");
  if (!list) {
    syncEinkCalSlotOptions();
    return;
  }
  const moreBtn = $("btn-gb-more");
  list.innerHTML = "";
  const isConn = Boolean(appState.transport && appState.transport.isConnected());
  if (!appState.guestbook.length) {
    const li = document.createElement("li");
    li.textContent = "No visitors recorded in flash yet. Sign the guestbook above!";
    list.appendChild(li);
    if (moreBtn) moreBtn.hidden = true;
    syncEinkCalSlotOptions();
    return;
  }
  for (const entry of appState.guestbook) {
    const li = document.createElement("li");
    const row = document.createElement("div");
    row.className = "gb-entry-row";

    const info = document.createElement("div");
    info.className = "gb-entry-info";

    const head = document.createElement("div");
    head.className = "gb-entry-head";

    const nameEl = document.createElement("strong");
    nameEl.className = "gb-entry-name";
    nameEl.textContent = entry.name;
    head.appendChild(nameEl);

    if (entry.tttWins > 0 || entry.bestPearls > 0) {
      const stats = [];
      if (entry.tttWins > 0) stats.push(`${entry.tttWins}W`);
      if (entry.bestPearls > 0) stats.push(`${entry.bestPearls}p`);
      const statsEl = document.createElement("span");
      statsEl.className = "gb-entry-stats";
      statsEl.textContent = stats.join(", ");
      head.appendChild(statsEl);
    }
    info.appendChild(head);

    if (entry.note) {
      const noteEl = document.createElement("p");
      noteEl.className = "gb-entry-note";
      noteEl.textContent = entry.note;
      info.appendChild(noteEl);
    }

    row.appendChild(info);

    const actions = document.createElement("div");
    actions.className = "gb-entry-actions";

    const loginBtn = document.createElement("button");
    loginBtn.type = "button";
    loginBtn.className = "btn btn-secondary btn-chip";
    loginBtn.textContent = "Log In / Edit";
    loginBtn.setAttribute("aria-label", `Log In / Edit ${entry.name}`);
    loginBtn.addEventListener("click", () => loginGuestbookEntry(entry));
    actions.appendChild(loginBtn);

    if (typeof entry.slot === "number" && entry.slot >= 0) {
      const hasCached = Boolean(getCachedBadgePhoto(entry.slot, entry.num));
      const loadPhotoBtn = document.createElement("button");
      loadPhotoBtn.type = "button";
      loadPhotoBtn.className = "btn btn-secondary btn-chip gb-load-photo-btn";
      loadPhotoBtn.textContent = hasCached ? "Load Photo (Cached)" : "Load Photo";
      loadPhotoBtn.setAttribute("aria-label", `Load Photo for ${entry.name} from slot ${entry.slot}`);
      loadPhotoBtn.disabled = (!isConn && !hasCached) || isBadgeBusy();
      loadPhotoBtn.addEventListener("click", (ev) => {
        loadGuestbookEntryPhoto(entry, { forceRefresh: Boolean(ev && ev.shiftKey && isConn) });
      });
      actions.appendChild(loadPhotoBtn);
    }

    const showBtn = document.createElement("button");
    showBtn.type = "button";
    showBtn.className = "btn btn-secondary btn-chip";
    showBtn.textContent = "Show on Badge";
    showBtn.setAttribute("aria-label", `Show ${entry.name} on Badge`);
    showBtn.disabled = !isConn || isBadgeBusy();
    showBtn.addEventListener("click", async () => {
      if (!appState.transport || !appState.transport.isConnected()) return;
      await appState.transport.rpc("show_guest", { num: entry.num }).catch(() => {});
      if ($("gb-status")) $("gb-status").textContent = `Showing ${entry.name} on the badge.`;
      announce(`Showing guest ${entry.name} on badge`);
    });
    actions.appendChild(showBtn);

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "btn btn-ghost btn-chip gb-remove-btn";
    removeBtn.textContent = "Remove";
    removeBtn.setAttribute("aria-label", `Remove ${entry.name}`);
    removeBtn.disabled = !isConn || isBadgeBusy();
    removeBtn.addEventListener("click", async () => {
      const transport = appState.transport;
      if (!transport || !transport.isConnected() || isBadgeBusy(transport)) return;
      const confirmed = await showConfirmDialog({
        title: "Remove Guestbook Entry?",
        message: `Remove ${entry.name} from the badge guestbook? This also deletes their saved photo from badge flash.`,
        confirmLabel: "Remove Entry",
        cancelLabel: "Cancel",
      });
      if (!confirmed) return;
      if (appState.transport !== transport || !transport.isConnected() || isBadgeBusy(transport)) return;
      appState.gbBusy = true;
      setTransferUiBusy(true);
      try {
        const res = await transport.rpc("del_guest", { num: entry.num });
        if (appState.transport !== transport) return;
        if (typeof entry.slot === "number" && entry.slot >= 0) {
          forgetCachedBadgePhoto(entry.slot);
        }
        if (res && Array.isArray(res.guestbook)) {
          appState.guestbook = sanitizeGuestbookEntries(res.guestbook);
        } else {
          appState.guestbook = appState.guestbook.filter((e) => e.num !== entry.num);
        }
        if (isNonNegSafeInt(res && res.guestbookCount)) {
          appState.guestbookCount = res.guestbookCount;
        } else {
          appState.guestbookCount = appState.guestbook.length;
        }
        if (isNonNegSafeInt(res && res.totalVisitors)) {
          appState.totalVisitors = res.totalVisitors;
        }
        if (
          (appState.activeProfile && appState.activeProfile.num === entry.num) ||
          (appState.editingEntry && appState.editingEntry.num === entry.num)
        ) {
          const prevProf = appState.activeProfile;
          setActiveProfile(null, null);
          const nameInput = $("gb-name");
          if (
            nameInput &&
            (nameInput.value.trim() === entry.name || (prevProf && nameInput.value.trim() === prevProf.name))
          ) {
            nameInput.value = "";
            if ($("gb-note")) $("gb-note").value = "";
            if ($("gb-note-count")) $("gb-note-count").textContent = "0";
          }
        }
        if ($("gb-status")) $("gb-status").textContent = `Removed ${entry.name} from the badge guestbook.`;
        updateTelemetryUi();
        announce(`Removed ${entry.name} from the badge guestbook`);
      } catch (err) {
        if (appState.transport === transport && $("gb-status")) {
          $("gb-status").textContent = `Could not remove entry: ${formatError(err)}`;
        }
      } finally {
        appState.gbBusy = false;
        setTransferUiBusy(appState.installBusy || appState.diagBusy);
        renderGuestbookLog();
      }
    });
    actions.appendChild(removeBtn);

    row.appendChild(actions);
    li.appendChild(row);
    list.appendChild(li);
  }
  if (moreBtn) {
    const hasMore = appState.guestbookCount > appState.guestbook.length;
    moreBtn.hidden = !hasMore;
    moreBtn.disabled = isBadgeBusy();
  }
  syncEinkCalSlotOptions();
}

function resetBadgeSessionState() {
  cancelActiveUpload();
  appState.scoreSyncChain = Promise.resolve();
  appState.pendingScoreCount = 0;
  if (appState.activeProfile && appState.activeProfile.pending) {
    appState.activeProfile = null;
    appState.activeProfilePhoto = null;
    appState.activeProfileCanvas = null;
    updateProfileUi();
    if (appState.route === "tictactoe") renderTicTacToe();
  }
  appState.fwVersion = "";
  appState.boardName = "";
  appState.hasBadge = null;
  appState.hasPolyfill = false;
  appState.hasFugu = false;
  appState.connectFlashed = false;
  appState.diagData = null;
  appState.deviceLogText = "";
  appState.deviceLogStatus = null;
  appState.deviceLogError = "";
  appState.selfTestReport = "";
  appState.guestbook = [];
  appState.guestbookCount = 0;
  appState.totalVisitors = 0;
  if (appState.tttAiTimer) {
    clearTimeout(appState.tttAiTimer);
    appState.tttAiTimer = null;
  }
  appState.tttThinking = false;
  appState.tttMatchToken += 1;
  appState.tttGame.fuguWins = 0;
  appState.tttGame.humanWins = 0;
  appState.tttGame.draws = 0;
  appState.dpGame.bestPearls = 0;
  appState.dpGame.bestHolder = "Maya";
  cancelMemoryPlayback();
  appState.memGame.reset();
  clearMemoryVisualFx();
  renderMemoryUi();
  renderDiagnosticsUi();
}

function formatError(err) {
  return err && err.message ? err.message : String(err);
}

function setConnectNotice(msg) {
  const notice = $("connect-notice");
  if (!notice) return;
  if (msg) {
    notice.textContent = msg;
    notice.hidden = false;
  } else {
    notice.textContent = "";
    notice.hidden = true;
  }
}

function isNonNegSafeInt(v) {
  return Number.isSafeInteger(v) && v >= 0;
}

function sanitizeGuestbookEntries(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 100).map((entry) => {
    const obj = entry && typeof entry === "object" ? entry : null;
    const rawSticker = obj && typeof obj.sticker === "string" ? sanitizeAsciiText(obj.sticker, 24) : "";
    return {
      num: isNonNegSafeInt(obj && obj.num) ? obj.num : 0,
      name: sanitizeAsciiText(obj && obj.name, 14) || "Guest",
      note: sanitizeAsciiText(obj && obj.note, 40),
      slot: Number.isInteger(obj && obj.slot) && obj.slot >= 0 && obj.slot < 32 ? obj.slot : null,
      sticker: rawSticker || null,
      evicted: Boolean(obj && obj.evicted),
      bestPearls: isNonNegSafeInt(obj && obj.bestPearls) ? obj.bestPearls : 0,
      tttWins: isNonNegSafeInt(obj && obj.tttWins) ? obj.tttWins : 0,
      tttLosses: isNonNegSafeInt(obj && obj.tttLosses) ? obj.tttLosses : 0,
      tttDraws: isNonNegSafeInt(obj && obj.tttDraws) ? obj.tttDraws : 0,
    };
  });
}

function applyProbeMetadata(probe) {
  if (!probe || typeof probe !== "object") return;
  if (typeof probe.fw === "string") {
    appState.fwVersion = sanitizeAsciiText(probe.fw, 24) || appState.fwVersion;
  }
  if (typeof probe.board === "string") {
    appState.boardName = sanitizeAsciiText(probe.board, 32);
  }
  if (typeof probe.hasBadge === "boolean") appState.hasBadge = probe.hasBadge;
  if (typeof probe.hasPolyfill === "boolean") appState.hasPolyfill = probe.hasPolyfill;
  if (typeof probe.hasFugu === "boolean") appState.hasFugu = probe.hasFugu;
}

function applyBadgeStatePayload(info) {
  if (!info || typeof info !== "object") return;
  if (typeof info.fw === "string") {
    appState.fwVersion = sanitizeAsciiText(info.fw, 24) || appState.fwVersion;
  }
  if (isNonNegSafeInt(info.totalVisitors)) appState.totalVisitors = info.totalVisitors;
  if (Array.isArray(info.guestbook)) {
    guestbookSyncSeq += 1;
    appState.guestbook = sanitizeGuestbookEntries(info.guestbook);
    pruneStaleBadgePhotoCacheEntries();
  }
  if (isNonNegSafeInt(info.guestbookCount)) {
    appState.guestbookCount = info.guestbookCount;
  } else if (Array.isArray(info.guestbook)) {
    appState.guestbookCount = appState.guestbook.length;
  }
  if (info.state && typeof info.state === "object") {
    appState.tttGame.fuguWins = isNonNegSafeInt(info.state.fuguWins) ? info.state.fuguWins : 0;
    appState.tttGame.humanWins = isNonNegSafeInt(info.state.humanWins) ? info.state.humanWins : 0;
    appState.tttGame.draws = isNonNegSafeInt(info.state.draws) ? info.state.draws : 0;
    if (
      Number.isInteger(info.state.bestPearls) &&
      info.state.bestPearls >= 0 &&
      info.state.bestPearls <= PEARL_GOAL
    ) {
      appState.dpGame.bestPearls = info.state.bestPearls;
      const cleanHolder =
        typeof info.state.bestHolder === "string" ? sanitizeAsciiText(info.state.bestHolder, 14) : "";
      appState.dpGame.bestHolder = cleanHolder || "Maya";
    } else {
      appState.dpGame.bestPearls = 0;
      appState.dpGame.bestHolder = "Maya";
    }
  }
  if (appState.activeProfile) {
    renderTopSessionAvatar();
    if (appState.route === "tictactoe") renderTicTacToe();
  }
}

async function disconnectActiveTransport() {
  const prev = appState.transport;
  const prevUnsub = appState.transportUnsub;
  appState.transportUnsub = null;
  appState.transport = null;
  appState.connectedLabel = "Disconnected";
  resetBadgeSessionState();
  updateTelemetryUi();
  refreshInstallNotice();
  if (prevUnsub) {
    try { prevUnsub(); } catch {}
  }
  if (prev && typeof prev.disconnect === "function") {
    await prev.disconnect();
  }
}

function attachTransport(transport, label) {
  if (appState.transportUnsub) {
    appState.transportUnsub();
    appState.transportUnsub = null;
  }
  if (appState.transport && appState.transport !== transport) {
    appState.transport.disconnect();
  }
  resetBadgeSessionState();
  setConnectNotice("");
  appState.transport = transport;
  appState.connectedLabel = label;
  appState.transportUnsub = transport.onEvent((ev) => {
    if (ev.type === "console") {
      appendConsoleLine(ev.line);
    } else if (ev.type === "frame" && ev.data && ev.data.ev === "mem_done") {
      handleMemoryBadgeDone(ev.data.seq);
    } else if (ev.type === "close" && appState.transport === transport) {
      appState.transportUnsub = null;
      appState.transport = null;
      appState.connectedLabel = "Disconnected";
      resetBadgeSessionState();
      renderGuestbookLog();
      updateTelemetryUi();
      refreshInstallNotice();
      announce("Disconnected from badge");
    }
  });
  updateTelemetryUi();
  refreshInstallNotice();
  renderDiagnosticsUi();
}

async function syncFromBadge({ flashConnect = false } = {}) {
  const transport = appState.transport;
  if (!transport || !transport.isConnected()) return false;
  const isCurrent = () => appState.transport === transport && transport.isConnected();
  const maybeFlashConnect = () => {
    if (flashConnect && !appState.connectFlashed && isCurrent()) {
      appState.connectFlashed = true;
      fireLedFx("connect", { duration: 200 });
    }
  };
  const pullStateWithRetry = async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const info = await transport.rpc("get_state");
        if (!isCurrent()) return false;
        applyBadgeStatePayload(info);
        renderGuestbookLog();
        return true;
      } catch (stateErr) {
        if (!isCurrent()) return false;
        appendConsoleLine(`[sync] get_state attempt ${attempt + 1} failed: ${formatError(stateErr)}`);
        if (attempt === 0 && typeof transport.rawWrite === "function") {
          await transport.rawWrite("\x03\x10\n", { timeoutMs: 1500 }).catch(() => {});
        } else {
          console.warn("[sync] Could not read guestbook state from badge:", stateErr);
        }
      }
    }
    return false;
  };
  try {
    const probe = await transport.probeBadgeStatus();
    if (!isCurrent()) return false;
    applyProbeMetadata(probe);
    if (!probe.hasFugu) {
      let msg = "Blank Espruino badge detected. Use Setup Badge to flash the Fugu app.";
      if (isSupportedPolyfillBoard(probe.board) && !probe.hasBadge) {
        msg = `Blank generic ${probe.board} detected (${probe.fw || "unknown FW"}). Click Setup Badge to install .boot0 recovery and the Fugu app.`;
      } else if (!isNativeBadgeBoard(probe.board) && !isSupportedPolyfillBoard(probe.board)) {
        msg = `Unsupported board "${probe.board || "unknown"}" detected. Setup is blocked to avoid overwriting an unrelated Espruino device.`;
      }
      if ($("install-status")) $("install-status").textContent = msg;
      renderGuestbookLog();
      renderDiagnosticsUi();
      return false;
    }
    maybeFlashConnect();
    return await pullStateWithRetry();
  } catch (probeErr) {
    if (!isCurrent()) return false;
    appendConsoleLine(`[sync] Initial status probe fell back to diagnostics: ${formatError(probeErr)}`);
    try {
      const diag = await transport.probeDeviceDiagnostics();
      if (!isCurrent()) return false;
      appState.diagData = diag;
      applyProbeMetadata(diag);
      renderDiagnosticsUi();
      if (diag && diag.hasFugu) {
        maybeFlashConnect();
        return await pullStateWithRetry();
      }
      renderGuestbookLog();
      return false;
    } catch (diagErr) {
      appendConsoleLine(`[sync] Diagnostics fallback failed: ${formatError(diagErr)}`);
      console.warn("[sync] Badge sync failed:", diagErr);
      return false;
    }
  } finally {
    if (isCurrent()) {
      updateTelemetryUi();
      refreshInstallNotice();
      renderDiagnosticsUi();
    }
  }
}

function makeExternalLink(href, label) {
  const a = document.createElement("a");
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.className = "inline-link";
  a.textContent = label;
  return a;
}

function refreshInstallNotice() {
  const box = $("install-fw-notice");
  const txt = $("install-fw-text");
  if (!box || !txt) return;
  if (!appState.fwVersion && !appState.boardName) {
    box.hidden = true;
    return;
  }
  const fw = appState.fwVersion || "unknown";
  const board = appState.boardName || "";
  const isNative = isNativeBadgeBoard(board);
  const isEsp32c3 = isSupportedPolyfillBoard(board);

  if (!isNative && !isEsp32c3) {
    box.hidden = false;
    txt.replaceChildren(
      document.createTextNode(
        `Unsupported board "${board || "unknown"}" (${fw}) connected. Setup Badge is blocked to protect non-badge devices (requires EPAPER_BADGE or generic ESP32C3).`
      )
    );
    return;
  }
  if (isEsp32c3 && appState.hasBadge === false) {
    box.hidden = false;
    txt.replaceChildren(
      document.createTextNode(
        `Detected generic ${board} (${fw}) without the stock Badge driver. Clicking Setup Badge automatically installs the .boot0 recovery shim for the display, buttons, sleep, LEDs, and KX022 shake until official `
      ),
      makeExternalLink("https://www.espruino.com/Badge#firmware-updates", "EPAPER_BADGE firmware"),
      document.createTextNode(" is restored via "),
      makeExternalLink("https://www.espruino.com/Espressif+Flash", "espruino.com/Espressif+Flash"),
      document.createTextNode("; do not flash generic 2v30 builds, which disable NeoPixels).")
    );
    return;
  }
  if (isEsp32c3 && appState.hasPolyfill) {
    box.hidden = false;
    txt.replaceChildren(
      document.createTextNode(
        `Running on ${board} (${fw}) with the .boot0 EPAPER_BADGE recovery shim active. Display, buttons, sleep, LEDs, and KX022 shake are supported until official `
      ),
      makeExternalLink("https://www.espruino.com/Badge#firmware-updates", "EPAPER_BADGE firmware"),
      document.createTextNode(" is restored via "),
      makeExternalLink("https://www.espruino.com/Espressif+Flash", "espruino.com/Espressif+Flash"),
      document.createTextNode(" (avoid generic 2v30 builds, which disable NeoPixels).")
    );
    return;
  }

  const parsed = parseEspruinoVersion(fw);
  if (!supportsTimedDeepSleep(fw)) {
    box.hidden = false;
    const label = parsed.known ? fw : "unknown";
    txt.replaceChildren(
      document.createTextNode(`Detected ${label}${board ? ` on ${board}` : ""}. As of 2026-Nov, official `),
      makeExternalLink("https://www.espruino.com/Badge#firmware-updates", "EPAPER_BADGE 2v29"),
      document.createTextNode(
        " is the latest release: 2-hour 15-minute Guestbook rotation and 0.1 mA button-wake Badge.sleep() after 2 hours are active (timed 15-minute deep-sleep flips activate automatically on 2v29.500+ / 2v30+). Do not overwrite it with generic ESP32C3 2v29 or 2v30 builds on "
      ),
      makeExternalLink("https://www.espruino.com/Espressif+Flash", "espruino.com/Espressif+Flash"),
      document.createTextNode(" unless official EPAPER_BADGE builds are listed there (generic 2v30 disables NeoPixel LEDs).")
    );
  } else {
    box.hidden = false;
    txt.replaceChildren(
      document.createTextNode(`Detected Espruino ${fw}${board ? ` on ${board}` : ""} (timed 15-minute ambient deep sleep ready).`)
    );
  }
}

let activeConnectAbort = null;

async function connectPhysical(portMode, options = {}) {
  const seq = ++appState.connectSeq;
  if (activeConnectAbort) {
    try {
      activeConnectAbort.abort();
    } catch {
      // Ignore abort errors from superseded connect attempt.
    }
    activeConnectAbort = null;
  }
  const connectAbort = typeof AbortController === "function" ? new AbortController() : null;
  activeConnectAbort = connectAbort;
  const pickerHint = portMode === "serial"
    ? 'Select "USB JTAG/serial debug unit" (e.g. ttyACM0, usbmodem, or COM) in Chrome\'s Serial prompt.'
    : 'Wake rear BTN2 first, then select "Espruino Badge" in Chrome\'s Bluetooth prompt.';
  if (!options.serialPort) {
    setConnectNotice(pickerHint);
    if (portMode === "serial" && $("install-status")) {
      $("install-status").textContent = pickerHint;
    }
  }
  const transport = createBadgeTransport();
  try {
    await transport.connect(portMode, {
      serialPort: options.serialPort,
      signal: connectAbort ? connectAbort.signal : undefined,
      beforeOpen: async (port) => {
        const targetPort = port || options.serialPort;
        if (targetPort && typeof targetPort.getInfo === "function") {
          appState.lastSerialPortInfo = targetPort.getInfo();
        }
        if (appState.connectSeq !== seq) {
          throw new Error("Connection attempt superseded");
        }
        await disconnectActiveTransport();
        if (appState.connectSeq !== seq) {
          throw new Error("Connection attempt superseded");
        }
      },
    });
    if (appState.connectSeq !== seq) {
      await transport.disconnect();
      return false;
    }
    setConnectNotice("");
    attachTransport(
      transport,
      portMode === "serial" ? "USB-C Serial" : "Web Bluetooth (Badge)"
    );
    await syncFromBadge({ flashConnect: true });
    if (appState.transport === transport && transport.isConnected()) {
      announce(`Connected via ${appState.connectedLabel}`);
    }
    return Boolean(appState.transport === transport && transport.isConnected());
  } catch (err) {
    if (appState.connectSeq !== seq) return false;
    const note = `Connection note: ${formatError(err)}`;
    setConnectNotice(note);
    if ($("gb-status")) $("gb-status").textContent = note;
    if ($("install-status")) $("install-status").textContent = note;
    announce(note);
    return false;
  } finally {
    if (activeConnectAbort === connectAbort) {
      activeConnectAbort = null;
    }
  }
}

let _calSwatchIndicesCache = null;

function buildCalibrationSwatchIndices(size = PORTHOLE_SIZE) {
  const s = size | 0;
  const out = new Uint8Array(s * s);
  const halfH = Math.floor(s * 0.52);
  const colW = Math.floor(s / 4);
  const pairs = [
    [0, 1],
    [0, 2],
    [0, 3],
    [1, 2],
    [1, 3],
    [2, 3],
  ];
  const pairW = Math.floor(s / pairs.length);
  for (let y = 0; y < s; y++) {
    const rowOff = y * s;
    for (let x = 0; x < s; x++) {
      if (x < 4 || y < 4 || x >= s - 4 || y >= s - 4) {
        out[rowOff + x] = 0;
        continue;
      }
      if (y < halfH) {
        out[rowOff + x] = Math.min(3, Math.floor(x / colW));
      } else {
        const pi = Math.min(pairs.length - 1, Math.floor(x / pairW));
        const pair = pairs[pi];
        const checker = ((x >> 1) ^ (y >> 1)) & 1;
        out[rowOff + x] = checker ? pair[1] : pair[0];
      }
    }
  }
  return out;
}

function getCalibrationSwatchIndices() {
  if (!_calSwatchIndicesCache) {
    _calSwatchIndicesCache = buildCalibrationSwatchIndices(PORTHOLE_SIZE);
  }
  return _calSwatchIndicesCache;
}

function previewSmoothRadiusForSize(displayPx = appState.previewDisplaySize) {
  const px = Number(displayPx) || PORTHOLE_SIZE;
  if (px <= 160) return 6;
  if (px < PORTHOLE_SIZE) return 2;
  return 0;
}

function paintIndicesToCanvas(
  canvas,
  indices,
  width = PORTHOLE_SIZE,
  height = PORTHOLE_SIZE,
  tuning = appState.einkTuning,
  { smoothRadius = 0 } = {}
) {
  if (!canvas || !indices) return false;
  const ctx = canvas.getContext?.("2d", { willReadFrequently: true }) || canvas.getContext?.("2d");
  if (!ctx || typeof ctx.putImageData !== "function") return false;
  const rawRgba = renderIndicesToRgba(indices, width, height, tuning);
  const rgba = smoothRadius > 0 ? smoothPreviewRgba(rawRgba, width, height, smoothRadius) : rawRgba;
  let imgData = null;
  if (typeof ctx.createImageData === "function") {
    imgData = ctx.createImageData(width, height);
    if (imgData && imgData.data && imgData.data.length === rgba.length) {
      imgData.data.set(rgba);
    }
  } else if (typeof ImageData === "function") {
    imgData = new ImageData(rgba, width, height);
  } else if (typeof ctx.getImageData === "function") {
    imgData = ctx.getImageData(0, 0, width, height);
    if (imgData && imgData.data && imgData.data.length === rgba.length) {
      imgData.data.set(rgba);
    }
  }
  if (!imgData) imgData = { data: rgba, width, height };
  ctx.putImageData(imgData, 0, 0);
  return true;
}

function renderGuestbookPreviewFromLatestIndices() {
  if (!appState.latestIndices) return false;
  return paintIndicesToCanvas(
    $("gb-preview-canvas"),
    appState.latestIndices,
    PORTHOLE_SIZE,
    PORTHOLE_SIZE,
    appState.einkTuning,
    { smoothRadius: previewSmoothRadiusForSize(appState.previewDisplaySize) }
  );
}

function renderEinkCalCanvas() {
  const canvas = $("eink-cal-canvas");
  if (!canvas) return false;
  const srcIndices = appState.einkCalIndices || getCalibrationSwatchIndices();
  return paintIndicesToCanvas(canvas, srcIndices, PORTHOLE_SIZE, PORTHOLE_SIZE, appState.einkTuning, {
    smoothRadius: previewSmoothRadiusForSize(appState.previewDisplaySize),
  });
}

function syncEinkTuningControlsUi() {
  const t = appState.einkTuning || loadEinkPreviewTuning();
  const simEl = $("eink-sim-toggle");
  if (simEl) simEl.checked = Boolean(t.enabled);
  const blackEl = $("eink-color-black");
  if (blackEl) blackEl.value = t.black;
  const whiteEl = $("eink-color-white");
  if (whiteEl) whiteEl.value = t.white;
  const yellowEl = $("eink-color-yellow");
  if (yellowEl) yellowEl.value = t.yellow;
  const redEl = $("eink-color-red");
  if (redEl) redEl.value = t.red;
  const conEl = $("eink-contrast");
  if (conEl) conEl.value = String(t.contrast);
  const conValEl = $("eink-contrast-val");
  if (conValEl) conValEl.textContent = Number(t.contrast).toFixed(2);
  const warmEl = $("eink-warmth");
  if (warmEl) warmEl.value = String(Math.round(t.warmth));
  const warmValEl = $("eink-warmth-val");
  if (warmValEl) warmValEl.textContent = String(Math.round(t.warmth));
}

function syncEinkCalSlotOptions() {
  const sel = $("eink-cal-slot");
  if (!sel || typeof document === "undefined" || typeof document.createElement !== "function") return;
  const prevVal = sel.value;
  sel.textContent = "";
  const seenSlots = new Set();
  for (const entry of appState.guestbook || []) {
    if (entry && typeof entry.slot === "number" && entry.slot >= 0 && entry.slot < 32 && !seenSlots.has(entry.slot)) {
      seenSlots.add(entry.slot);
      const opt = document.createElement("option");
      opt.value = String(entry.slot);
      opt.textContent = `Slot ${entry.slot} - #${entry.num} ${entry.name}`;
      sel.appendChild(opt);
    }
  }
  for (let s = 0; s < 32; s++) {
    if (seenSlots.has(s)) continue;
    const opt = document.createElement("option");
    opt.value = String(s);
    opt.textContent = `Slot ${s} (p_${s}.img)`;
    sel.appendChild(opt);
  }
  if (prevVal !== "" && Number.isInteger(Number(prevVal)) && Number(prevVal) >= 0 && Number(prevVal) < 32) {
    sel.value = prevVal;
  } else if (sel.options && sel.options.length > 0) {
    sel.value = sel.options[0].value;
  }
}

function loadStoredPreviewDisplaySize(storage = globalThis.localStorage) {
  try {
    if (!storage || typeof storage.getItem !== "function") return PORTHOLE_SIZE;
    const raw = Number(storage.getItem(PREVIEW_SIZE_STORAGE_KEY));
    if (Number.isFinite(raw) && raw >= 96 && raw <= PORTHOLE_SIZE) {
      return Math.round(raw);
    }
  } catch {
    // Ignore storage access errors.
  }
  return PORTHOLE_SIZE;
}

function applyPreviewDisplaySize(px, storage = globalThis.localStorage) {
  const clamped = Math.max(96, Math.min(PORTHOLE_SIZE, Math.round(Number(px) || PORTHOLE_SIZE)));
  appState.previewDisplaySize = clamped;
  try {
    storage?.setItem?.(PREVIEW_SIZE_STORAGE_KEY, String(clamped));
  } catch {
    // Ignore storage quota errors.
  }
  const pxVal = `${clamped}px`;
  const calCanvas = $("eink-cal-canvas");
  if (calCanvas && calCanvas.style) {
    calCanvas.style.setProperty?.("--preview-display-size", pxVal);
    calCanvas.style.width = pxVal;
  }
  const gbCanvas = $("gb-preview-canvas");
  if (gbCanvas && gbCanvas.style) {
    gbCanvas.style.setProperty?.("--preview-display-size", pxVal);
    gbCanvas.style.width = pxVal;
  }
  if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
    for (const btn of document.querySelectorAll(".preview-size-preset")) {
      const target = Number(btn.dataset?.previewSize);
      btn.setAttribute?.("aria-pressed", target === clamped ? "true" : "false");
    }
  }
  renderGuestbookPreviewFromLatestIndices();
  renderEinkCalCanvas();
  return clamped;
}

function renderEinkCalCacheList() {
  const wrap = $("eink-cal-cache-wrap");
  const listEl = $("eink-cal-cache-list");
  if (!listEl || typeof document === "undefined" || typeof document.createElement !== "function") return;
  const cached = listCachedBadgePhotos();
  if (typeof listEl.replaceChildren === "function") listEl.replaceChildren();
  else listEl.textContent = "";
  if (wrap) wrap.hidden = cached.length === 0;
  for (const item of cached) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-secondary btn-chip eink-cal-cache-chip";
    btn.dataset.slot = String(item.slot);
    btn.textContent = item.name ? `Slot ${item.slot}: ${item.name}` : `Slot ${item.slot} (p_${item.slot}.img)`;
    btn.setAttribute?.("aria-pressed", appState.einkCalSlot === item.slot ? "true" : "false");
    btn.addEventListener("click", () => {
      const sel = $("eink-cal-slot");
      if (sel) sel.value = String(item.slot);
      appState.einkCalIndices = item.indices;
      appState.einkCalSlot = item.slot;
      appState.einkCalSourceLabel = `p_${item.slot}.img`;
      renderEinkCalCanvas();
      renderEinkCalCacheList();
      const statusEl = $("eink-cal-status");
      if (statusEl) {
        statusEl.textContent = `Showing remembered 352x352 photo from p_${item.slot}.img${item.name ? ` (${item.name})` : ""}. Adjust ink colors, contrast, warmth, or preview size to compare.`;
      }
    });
    listEl.appendChild(btn);
  }
}

function applyEinkPreviewTuningUpdate(nextCfg) {
  appState.einkTuning = saveEinkPreviewTuning(nextCfg);
  appState.activeProfileCanvas = null;
  syncEinkTuningControlsUi();
  renderEinkCalCanvas();
  renderGuestbookPreviewFromLatestIndices();
  renderTopSessionAvatar();
  if (appState.route === "tictactoe") renderTicTacToe();
  return appState.einkTuning;
}

async function loadEinkCalibrationPhotoFromBadge({ slot: explicitSlot = null, forceRefresh = false, skipBusyGuard = false, rethrow = false } = {}) {
  const statusEl = $("eink-cal-status");
  const transport = appState.transport;
  const slot = explicitSlot !== null && explicitSlot !== undefined
    ? Number(explicitSlot)
    : parseInt($("eink-cal-slot")?.value ?? "0", 10);
  if (!Number.isInteger(slot) || slot < 0 || slot >= 32) {
    if (statusEl) statusEl.textContent = "Choose a valid flash slot (0..31).";
    return false;
  }
  const isConn = Boolean(transport && transport.isConnected() && typeof transport.readBadgePhoto === "function");
  if (!forceRefresh && !isConn) {
    const cached = getCachedBadgePhoto(slot);
    if (cached) {
      appState.einkCalIndices = cached.indices;
      appState.einkCalSlot = slot;
      appState.einkCalSourceLabel = `p_${slot}.img`;
      renderEinkCalCanvas();
      renderEinkCalCacheList();
      if (statusEl) {
        statusEl.textContent = `Showing remembered 352x352 photo from p_${slot}.img (offline cache).`;
      }
      return true;
    }
  }
  if (!isConn) {
    if (statusEl) statusEl.textContent = "Connect a badge over BLE or USB-C Serial first to read a photo from flash.";
    return false;
  }
  if (!skipBusyGuard && isBadgeBusy(transport)) {
    if (statusEl) statusEl.textContent = "Another badge transfer is already in progress.";
    return false;
  }
  const prevDiagBusy = appState.diagBusy;
  if (!skipBusyGuard) {
    appState.diagBusy = true;
    setTransferUiBusy(true);
  }
  if (statusEl) statusEl.textContent = `Reading lossless 352x352 photo from p_${slot}.img...`;
  appendConsoleLine(`[eink_cal] Reading lossless 352x352 photo from p_${slot}.img...`);
  try {
    const res = await transport.readBadgePhoto(slot);
    if (appState.transport !== transport) return false;
    const saved = rememberBadgePhoto(slot, {
      width: res.width,
      height: res.height,
      framed: res.framed !== undefined ? res.framed : true,
      indices: res.indices,
    });
    appState.einkCalIndices = saved ? saved.indices : res.indices;
    appState.einkCalSlot = slot;
    appState.einkCalSourceLabel = `p_${slot}.img`;
    renderEinkCalCanvas();
    renderEinkCalCacheList();
    renderGuestbookLog();
    appendConsoleLine(`[eink_cal] Loaded p_${slot}.img (${res.width}x${res.height}) and remembered locally.`);
    if (statusEl) {
      statusEl.textContent = `Loaded lossless 352x352 photo from p_${slot}.img (remembered locally). Adjust ink colors, contrast, warmth, or preview size to match your badge screen.`;
    }
    announce(`Loaded calibration photo from slot ${slot}`);
    return true;
  } catch (err) {
    const errMsg = formatError(err);
    appendConsoleLine(`[eink_cal] Error reading p_${slot}.img: ${errMsg}`);
    console.error(`[eink_cal] Could not read p_${slot}.img:`, err);
    if (appState.transport === transport && statusEl) {
      statusEl.textContent = `Could not read p_${slot}.img: ${errMsg}`;
    }
    if (rethrow) throw err;
    return false;
  } finally {
    if (!skipBusyGuard) {
      appState.diagBusy = prevDiagBusy;
      setTransferUiBusy(appState.gbBusy || appState.installBusy || appState.diagBusy);
    }
  }
}

async function copyEinkTuningJson() {
  const statusEl = $("eink-cal-status");
  const t = appState.einkTuning || loadEinkPreviewTuning();
  const payload = JSON.stringify(
    {
      enabled: t.enabled,
      black: t.black,
      white: t.white,
      yellow: t.yellow,
      red: t.red,
      contrast: t.contrast,
      warmth: t.warmth,
    },
    null,
    2
  );
  let copied = false;
  const hasAsyncClipboard =
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === "function";
  if (hasAsyncClipboard) {
    try {
      await navigator.clipboard.writeText(payload);
      copied = true;
    } catch {
      copied = false;
    }
  }
  if (!copied) {
    copied = legacyCopyText(payload);
  }
  setRepeatStatus(
    statusEl,
    copied ? "Copied E-Ink preview tuning JSON to clipboard." : "Clipboard unavailable; unable to copy tuning JSON."
  );
  return copied;
}

function uncheckKeepPhotoIfCaptured() {
  if (appState.photoCaptured === true) {
    appState.photoNeedsUpload = true;
    const keepBox = $("gb-keep-photo");
    if (keepBox) keepBox.checked = false;
  }
}

function applyCircularPortholeDither() {
  const preview = $("gb-preview-canvas");
  if (!preview) return;
  const pCtx = preview.getContext?.("2d", { willReadFrequently: true });
  if (!pCtx) return;
  pCtx.fillStyle = "#FFFFFF";
  pCtx.fillRect(0, 0, PORTHOLE_SIZE, PORTHOLE_SIZE);
  pCtx.drawImage(srcCanvas, 0, 0, PORTHOLE_SIZE, PORTHOLE_SIZE);

  const brightnessEl = $("gb-brightness");
  const contrastEl = $("gb-contrast");
  const brightness = parseInt(brightnessEl ? brightnessEl.value : "0", 10) || 0;
  const contrast = parseInt(contrastEl ? contrastEl.value : "0", 10) || 0;
  if ($("gb-brightness-val")) $("gb-brightness-val").textContent = String(brightness);
  if ($("gb-contrast-val")) $("gb-contrast-val").textContent = String(contrast);

  const imgData = pCtx.getImageData(0, 0, PORTHOLE_SIZE, PORTHOLE_SIZE);
  const indices = composeVictorianPorthole352(imgData.data, PORTHOLE_SIZE, PORTHOLE_SIZE, {
    brightness,
    contrast,
  });
  const rawDisplayRgba = renderIndicesToRgba(indices, PORTHOLE_SIZE, PORTHOLE_SIZE, appState.einkTuning);
  const smoothRadius = previewSmoothRadiusForSize(appState.previewDisplaySize);
  const displayRgba =
    smoothRadius > 0
      ? smoothPreviewRgba(rawDisplayRgba, PORTHOLE_SIZE, PORTHOLE_SIZE, smoothRadius)
      : rawDisplayRgba;
  if (imgData && imgData.data && imgData.data.length === displayRgba.length) {
    imgData.data.set(displayRgba);
  }
  pCtx.putImageData(imgData, 0, 0);
  appState.latestIndices = indices;
}

function renderCroppedRawToPreview() {
  if (appState.portraitMode !== "camera") return;
  const rawSize = rawCanvas.width;
  const zoom = clampCropVal(appState.cropZoom || 1, 1, 4);
  if (zoom <= 1) {
    appState.cropPanX = 0;
    appState.cropPanY = 0;
  }
  const viewSize = rawSize / zoom;
  const maxOffset = (rawSize - viewSize) / 2;
  const sx = maxOffset + clampCropVal(appState.cropPanX || 0, -1, 1) * maxOffset;
  const sy = maxOffset + clampCropVal(appState.cropPanY || 0, -1, 1) * maxOffset;
  srcCtx.clearRect(0, 0, PORTHOLE_SIZE, PORTHOLE_SIZE);
  srcCtx.drawImage(rawCanvas, sx, sy, viewSize, viewSize, 0, 0, PORTHOLE_SIZE, PORTHOLE_SIZE);
  applyCircularPortholeDither();
}

function setCropZoom(nextZoom) {
  const zoom = clampCropVal(nextZoom, 1, 4);
  appState.cropZoom = zoom;
  if (zoom <= 1) {
    appState.cropPanX = 0;
    appState.cropPanY = 0;
  }
  uncheckKeepPhotoIfCaptured();
  syncCropSliderUi();
  renderCroppedRawToPreview();
}

function resetCropAndContrast() {
  appState.cropZoom = 1;
  appState.cropPanX = 0;
  appState.cropPanY = 0;
  const bEl = $("gb-brightness");
  const cEl = $("gb-contrast");
  if (bEl) bEl.value = "0";
  if (cEl) cEl.value = "38";
  uncheckKeepPhotoIfCaptured();
  syncCropSliderUi();
  if (appState.portraitMode === "camera") {
    renderCroppedRawToPreview();
  } else {
    drawActiveStickerPreview();
  }
}

function attachCropGestures(surfaceEl) {
  if (!surfaceEl) return;
  const activePointers = new Map();
  let prevPinch = null;

  const getPinchMetrics = () => {
    const pts = Array.from(activePointers.values());
    if (pts.length < 2) return null;
    const dx = pts[1].x - pts[0].x;
    const dy = pts[1].y - pts[0].y;
    return {
      dist: Math.hypot(dx, dy),
      midX: (pts[0].x + pts[1].x) / 2,
      midY: (pts[0].y + pts[1].y) / 2,
    };
  };

  const panByPixels = (dx, dy) => {
    const zoom = appState.cropZoom || 1;
    if (zoom <= 1) return;
    const rect = surfaceEl.getBoundingClientRect();
    const span = Math.max(1, Math.min(rect.width || PORTHOLE_SIZE, rect.height || PORTHOLE_SIZE));
    const panScale = 2 / Math.max(0.001, zoom - 1);
    const adjDx = surfaceEl.id === "video-frame" && appState.cameraMirrored ? -dx : dx;
    appState.cropPanX = clampCropVal(appState.cropPanX - (adjDx / span) * panScale, -1, 1);
    appState.cropPanY = clampCropVal(appState.cropPanY - (dy / span) * panScale, -1, 1);
    uncheckKeepPhotoIfCaptured();
    applyLiveVideoTransform();
    renderCroppedRawToPreview();
  };

  const releasePointer = (ev) => {
    activePointers.delete(ev.pointerId);
    if (activePointers.size < 2) prevPinch = null;
    if (activePointers.size === 0) surfaceEl.classList.remove("dragging");
  };

  surfaceEl.addEventListener("pointerdown", (ev) => {
    if (appState.portraitMode !== "camera") return;
    if (surfaceEl.id === "video-frame") {
      const ph = $("video-placeholder");
      if (!appState.cameraStream || (ph && !ph.hidden)) return;
    }
    if (ev.button !== 0 || (ev.target && ev.target.closest("button, input, select, textarea, a, label"))) return;
    try {
      surfaceEl.setPointerCapture(ev.pointerId);
    } catch {
      // Ignore synthetic events where pointer capture is unavailable.
    }
    activePointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    prevPinch = activePointers.size === 2 ? getPinchMetrics() : null;
    if (appState.cropZoom > 1) {
      surfaceEl.classList.add("dragging");
    }
  });

  surfaceEl.addEventListener("pointermove", (ev) => {
    if (!activePointers.has(ev.pointerId) || appState.portraitMode !== "camera") return;
    const prevPt = activePointers.get(ev.pointerId);
    const dx = ev.clientX - prevPt.x;
    const dy = ev.clientY - prevPt.y;
    activePointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });

    if (activePointers.size === 2) {
      const curPinch = getPinchMetrics();
      if (prevPinch && curPinch) {
        surfaceEl.classList.add("dragging");
        if (prevPinch.dist > 4 && curPinch.dist > 4) {
          const nextZoom = clampCropVal(appState.cropZoom * (curPinch.dist / prevPinch.dist), 1, 4);
          appState.cropZoom = nextZoom;
          if (nextZoom <= 1) {
            appState.cropPanX = 0;
            appState.cropPanY = 0;
          }
        }
        const midDx = curPinch.midX - prevPinch.midX;
        const midDy = curPinch.midY - prevPinch.midY;
        const adjDx = surfaceEl.id === "video-frame" && appState.cameraMirrored ? -midDx : midDx;
        if (appState.cropZoom > 1) {
          const rect = surfaceEl.getBoundingClientRect();
          const span = Math.max(1, Math.min(rect.width || PORTHOLE_SIZE, rect.height || PORTHOLE_SIZE));
          const panScale = 2 / Math.max(0.001, appState.cropZoom - 1);
          appState.cropPanX = clampCropVal(appState.cropPanX - (adjDx / span) * panScale, -1, 1);
          appState.cropPanY = clampCropVal(appState.cropPanY - (midDy / span) * panScale, -1, 1);
        }
        uncheckKeepPhotoIfCaptured();
        syncCropSliderUi();
        renderCroppedRawToPreview();
      }
      prevPinch = curPinch;
      return;
    }

    if (activePointers.size === 1 && appState.cropZoom > 1) {
      surfaceEl.classList.add("dragging");
      panByPixels(dx, dy);
    }
  });

  surfaceEl.addEventListener("pointerup", releasePointer);
  surfaceEl.addEventListener("pointercancel", releasePointer);
  surfaceEl.addEventListener("lostpointercapture", releasePointer);

  surfaceEl.addEventListener(
    "wheel",
    (ev) => {
      if (appState.portraitMode !== "camera") return;
      if (surfaceEl.id === "video-frame") {
        const ph = $("video-placeholder");
        if (!appState.cameraStream || (ph && !ph.hidden)) return;
      }
      ev.preventDefault();
      const nextZoom = appState.cropZoom * Math.exp(-ev.deltaY * (ev.ctrlKey ? 0.01 : 0.0025));
      setCropZoom(nextZoom);
    },
    { passive: false }
  );
}

function drawSimulatedPreset(idx) {
  const styles = ["alex", "maya", "sam"];
  rawCtx.save();
  rawCtx.clearRect(0, 0, rawCanvas.width, rawCanvas.height);
  rawCtx.scale(rawCanvas.width / 250, rawCanvas.height / 250);
  if (typeof rawCtx.beginPath === "function") {
    drawVisitorPortrait(rawCtx, styles[idx % styles.length], 250, 250);
  }
  rawCtx.restore();
  renderCroppedRawToPreview();
}

function drawActiveStickerPreview() {
  drawReefSticker(srcCtx, appState.selectedSticker, PORTHOLE_SIZE, PORTHOLE_SIZE);
  applyCircularPortholeDither();
}

function setPortraitMode(mode) {
  appState.portraitMode = mode;
  const isCam = mode === "camera";
  $("btn-mode-camera").setAttribute("aria-pressed", isCam ? "true" : "false");
  $("btn-mode-sticker").setAttribute("aria-pressed", isCam ? "false" : "true");
  $("camera-controls").hidden = !isCam;
  $("sticker-controls").hidden = isCam;
  $("dither-sliders").hidden = !isCam;

  if (!isCam) {
    stopCameraStream();
    if ($("gb-keep-photo")) $("gb-keep-photo").checked = false;
    drawActiveStickerPreview();
    announce("Camera stopped; Reef Sticker mode active");
  } else {
    if (appState.photoCaptured) renderCroppedRawToPreview();
    else drawSimulatedPreset(appState.portraitPresetIdx);
    announce("Live Camera / Photo mode active");
  }
}

let deviceChangeListenerAttached = false;

function loadStoredCameraId() {
  try {
    return globalThis.localStorage ? (globalThis.localStorage.getItem(CAMERA_STORAGE_KEY) || "") : "";
  } catch {
    return "";
  }
}

function saveStoredCameraId(id) {
  try {
    if (!globalThis.localStorage) return;
    if (id) globalThis.localStorage.setItem(CAMERA_STORAGE_KEY, id);
    else globalThis.localStorage.removeItem(CAMERA_STORAGE_KEY);
  } catch {
    // Ignore storage quota errors.
  }
}

async function listVideoInputs() {
  if (!navigator?.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== "function") return [];
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    return Array.isArray(devs) ? devs.filter((d) => d && d.kind === "videoinput") : [];
  } catch {
    return [];
  }
}

async function refreshCameraDevices(selectedOverride = "") {
  const inputs = await listVideoInputs();
  const bar = $("camera-device-bar");
  const sel = $("gb-camera-select");
  if (!sel || !bar) return inputs;
  sel.textContent = "";
  inputs.forEach((dev, idx) => {
    const opt = document.createElement("option");
    opt.value = dev.deviceId || "";
    opt.textContent = dev.label || `Camera ${idx + 1}`;
    sel.appendChild(opt);
  });
  const desired = selectedOverride || appState.cameraDeviceId || pickPreferredCameraDevice(inputs, loadStoredCameraId())?.deviceId || "";
  if (desired && inputs.some((d) => d.deviceId === desired)) sel.value = desired;
  bar.hidden = inputs.length === 0 && !appState.cameraStream;
  return inputs;
}

function waitForVideoReady(vid, timeoutMs = 2000) {
  if (!vid || (vid.readyState >= 2 && vid.videoWidth > 0)) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      vid.removeEventListener?.("loadeddata", onEvt);
      vid.removeEventListener?.("loadedmetadata", onEvt);
      resolve();
    };
    const onEvt = () => {
      if (vid.readyState >= 2 && vid.videoWidth > 0) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    vid.addEventListener?.("loadeddata", onEvt);
    vid.addEventListener?.("loadedmetadata", onEvt);
  });
}

async function startCamera(options = {}) {
  const isPlainOpts = Boolean(
    options &&
      typeof options === "object" &&
      typeof options.preventDefault !== "function" &&
      !(typeof globalThis.Event === "function" && options instanceof globalThis.Event)
  );
  const opts = typeof options === "string"
    ? { deviceId: options }
    : (isPlainOpts ? options : {});
  const requestedId = typeof opts.deviceId === "string" ? opts.deviceId : "";
  const triedIds = new Set(Array.isArray(opts.triedIds) ? opts.triedIds : []);
  const isBlackFallback = Boolean(opts.isBlackFallback);

  if (!navigator?.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    $("camera-status-text").textContent =
      "Camera API unavailable here. Use Snap Photo (simulated portrait) or Upload Photo.";
    return;
  }
  stopCameraStream();
  appState.cameraFrozen = false;
  appState.photoCaptured = false;
  appState.photoNeedsUpload = false;
  const seq = ++appState.cameraStartSeq;
  const stopTracks = (s) => {
    if (s) for (const tr of s.getTracks()) tr.stop();
  };
  let stream = null;
  let lastErr = null;
  try {
    if (!deviceChangeListenerAttached && typeof navigator.mediaDevices.addEventListener === "function") {
      deviceChangeListenerAttached = true;
      navigator.mediaDevices.addEventListener("devicechange", () => {
        refreshCameraDevices().catch(() => {});
      });
    }
    const savedId = loadStoredCameraId();
    const { candidates } = buildCameraConstraintCandidates({
      requestedId,
      savedDeviceId: savedId,
      userAgent: navigator.userAgent || "",
    });
    for (const c of candidates) {
      try {
        stream = await navigator.mediaDevices.getUserMedia(c);
        break;
      } catch (err) {
        lastErr = err;
        const n = err && err.name;
        if (n === "NotAllowedError" || n === "PermissionDeniedError" || n === "SecurityError") break;
      }
    }
    if (!stream && (!lastErr || !/NotAllowedError|PermissionDeniedError|SecurityError/.test(String(lastErr.name)))) {
      const devs = await listVideoInputs();
      const ordered = [];
      const firstPref = pickPreferredCameraDevice(devs, savedId);
      if (firstPref) ordered.push(firstPref);
      for (const d of devs) if (!ordered.includes(d)) ordered.push(d);
      for (const dev of ordered) {
        if (!dev.deviceId || triedIds.has(dev.deviceId)) continue;
        try {
          stream = await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: dev.deviceId } }, audio: false });
          break;
        } catch (err2) {
          lastErr = err2;
        }
      }
    }
    if (!stream) throw lastErr || new Error("No camera stream available");
    const isPageHidden = () => Boolean(typeof document !== "undefined" && document.hidden);
    if (seq !== appState.cameraStartSeq || appState.portraitMode !== "camera" || appState.route !== "guestbook" || isPageHidden()) {
      stopTracks(stream);
      return;
    }

    let videoInputs = await refreshCameraDevices();
    let track = stream.getVideoTracks?.()[0];
    let activeId = track?.getSettings?.().deviceId || "";
    const hasSavedMatch = Boolean(savedId && videoInputs.some((d) => d.deviceId === savedId));
    if (!requestedId && !hasSavedMatch && videoInputs.length >= 2) {
      const preferred = pickPreferredCameraDevice(videoInputs, "");
      if (preferred && preferred.deviceId && preferred.deviceId !== activeId && !triedIds.has(preferred.deviceId)) {
        try {
          const extStream = await navigator.mediaDevices.getUserMedia({
            video: { deviceId: { exact: preferred.deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } },
            audio: false,
          }).catch(() => navigator.mediaDevices.getUserMedia({
            video: { deviceId: { exact: preferred.deviceId } },
            audio: false,
          }));
          if (seq !== appState.cameraStartSeq || appState.portraitMode !== "camera" || appState.route !== "guestbook" || isPageHidden()) {
            stopTracks(extStream);
            stopTracks(stream);
            return;
          }
          stopTracks(stream);
          stream = extStream;
          track = stream.getVideoTracks?.()[0];
          activeId = track?.getSettings?.().deviceId || preferred.deviceId;
        } catch {
          // Keep original working stream if preferred switch cannot open.
        }
      }
    }

    appState.cameraStream = stream;
    appState.cameraFrozen = false;
    appState.photoCaptured = false;
    appState.photoNeedsUpload = false;
    appState.cameraDeviceId = activeId;
    videoInputs = await refreshCameraDevices(activeId);

    const vid = $("gb-video");
    vid.muted = true;
    vid.playsInline = true;
    vid.srcObject = stream;
    const startBtn = $("btn-start-camera");
    if (startBtn) startBtn.textContent = "Turn Off Camera";
    applyLiveVideoTransform();
    $("video-placeholder").hidden = true;
    await vid.play?.();
    await waitForVideoReady(vid, 2000);
    if (seq !== appState.cameraStartSeq || appState.portraitMode !== "camera" || appState.route !== "guestbook" || isPageHidden()) {
      if (appState.cameraStream === stream) stopCameraStream();
      else stopTracks(stream);
      return;
    }
    const camLabel = track?.label || "Camera";
    if ($("gb-status")) $("gb-status").textContent = `Camera active: ${camLabel}. Click Snap Photo when ready.`;

    track?.addEventListener?.("ended", () => {
      if (appState.cameraStream === stream) {
        stopCameraStream();
        refreshCameraDevices().catch(() => {});
      }
    });

    const pumpVideo = () => {
      if (!appState.cameraStream || appState.portraitMode !== "camera") return;
      if (!appState.cameraFrozen) {
        captureLiveVideoToRaw();
      }
      appState.cameraRaf = requestAnimationFrame(pumpVideo);
    };
    appState.cameraRaf = requestAnimationFrame(pumpVideo);

    if (!requestedId && !hasSavedMatch && !isBlackFallback && videoInputs.length >= 2 && activeId) {
      triedIds.add(activeId);
      appState.cameraBlackTimer = setTimeout(() => {
        if (appState.cameraStream !== stream || seq !== appState.cameraStartSeq || appState.cameraFrozen) return;
        let black = Boolean(track && track.muted);
        if (!black && rawCtx && typeof rawCtx.getImageData === "function") {
          try {
            captureLiveVideoToRaw();
            const sample = rawCtx.getImageData(0, 0, Math.min(64, rawCanvas.width), Math.min(64, rawCanvas.height));
            black = isFrameBlack(sample && sample.data);
          } catch {
            black = false;
          }
        }
        if (black) {
          const nextCam = videoInputs.find((d) => d.deviceId && !triedIds.has(d.deviceId));
          if (nextCam) {
            startCamera({ deviceId: nextCam.deviceId, triedIds: Array.from(triedIds), isBlackFallback: true });
          }
        }
      }, 300);
    }
  } catch (err) {
    const stale =
      seq !== appState.cameraStartSeq || appState.portraitMode !== "camera" || appState.route !== "guestbook";
    stopTracks(stream);
    if (!stale || appState.cameraStream === stream) {
      stopCameraStream();
    }
    if (stale) return;
    const msg = formatCameraError(err);
    $("camera-status-text").textContent = msg;
    if ($("gb-status")) $("gb-status").textContent = msg;
    refreshCameraDevices().catch(() => {});
    drawSimulatedPreset(appState.portraitPresetIdx);
  }
}

function clearCellElement(el) {
  if (!el) return;
  if (typeof el.replaceChildren === "function") el.replaceChildren();
  el.innerHTML = "";
  el.textContent = "";
}

function renderTicTacToe() {
  const snap = appState.tttGame.getSnapshot();
  const boardEl = $("ttt-board");
  if (!boardEl) return;
  const winSet = new Set(snap.winLine || []);
  const cachedProfileCanvas = getCalibratedProfileCanvas();
  const playerName = getActivePlayerName();

  if (!boardEl.children || boardEl.children.length !== 9) {
    clearCellElement(boardEl);
    for (let i = 0; i < 9; i++) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ttt-cell";
      btn.dataset.idx = String(i);
      btn.addEventListener("click", () => handleTttMove(i));
      boardEl.appendChild(btn);
    }
  }

  for (let i = 0; i < 9; i++) {
    const r = Math.floor(i / 3) + 1;
    const c = (i % 3) + 1;
    const mark = snap.board[i];
    const btn = boardEl.children[i];
    if (!btn) continue;
    if (mark) btn.dataset.mark = mark;
    else delete btn.dataset.mark;
    if (winSet.has(i)) btn.dataset.winning = "true";
    else delete btn.dataset.winning;
    btn.disabled = Boolean(mark) || snap.winner !== null || appState.tttThinking;
    const markLabel =
      mark === "X"
        ? (cachedProfileCanvas ? `${playerName} (X)` : "X")
        : (mark === "O" ? "Fugu (O)" : "Empty");
    btn.setAttribute("aria-label", `Row ${r} Column ${c}: ${markLabel}`);

    if (mark === "X") {
      if (cachedProfileCanvas) {
        if (btn.dataset.hasPhoto !== "true" || btn._paintedCanvas !== cachedProfileCanvas) {
          clearCellElement(btn);
          const cellCanvas = document.createElement("canvas");
          cellCanvas.className = "ttt-profile-canvas";
          cellCanvas.width = PORTHOLE_SIZE;
          cellCanvas.height = PORTHOLE_SIZE;
          cellCanvas.setAttribute("aria-hidden", "true");
          blitProfileCanvasTo(cellCanvas, cachedProfileCanvas);
          btn.appendChild(cellCanvas);
          btn.dataset.hasPhoto = "true";
          btn._paintedCanvas = cachedProfileCanvas;
          btn._renderedMark = "X";
        }
      } else {
        delete btn.dataset.hasPhoto;
        btn._paintedCanvas = null;
        if (btn._renderedMark !== "X" || btn.textContent !== "X" || btn.children.length > 0) {
          clearCellElement(btn);
          btn.textContent = "X";
          btn._renderedMark = "X";
        }
      }
    } else if (mark === "O") {
      delete btn.dataset.hasPhoto;
      btn._paintedCanvas = null;
      if (btn._renderedMark !== "O" || !String(btn.innerHTML || "").includes("<svg")) {
        clearCellElement(btn);
        btn.innerHTML = getFuguSvg("cruising", { noBubbles: true, ariaHidden: true });
        btn._renderedMark = "O";
      }
    } else {
      delete btn.dataset.hasPhoto;
      btn._paintedCanvas = null;
      if (btn._renderedMark || btn.children.length > 0 || btn.innerHTML || btn.textContent) {
        clearCellElement(btn);
        btn._renderedMark = "";
      }
    }
  }

  let statusMsg = appState.tttThinking
    ? "Fugu is thinking..."
    : "Your move! Place X on any open coral square.";
  let quote = appState.tttThinking
    ? "\"Scanning the reef board for forks...\""
    : "\"I'm a pufferfish, not a pushover. Go ahead, play X!\"";
  if (snap.winner === "X") {
    statusMsg = "You beat Fugu! Victory celebration synced to badge.";
    quote = "\"Whoa! Well played, Reef Challenger!\"";
  } else if (snap.winner === "O") {
    statusMsg = "Fugu wins this round! Crowned tally saved to flash.";
    quote = "\"Two forks, zero mercy! Rematch anytime.\"";
  } else if (snap.winner === "DRAW") {
    statusMsg = "Draw! Reef stalemate synced to badge.";
    quote = "\"Clean defense! Neither fish blinked.\"";
  }
  if ($("ttt-status")) $("ttt-status").textContent = statusMsg;
  if ($("ttt-fugu-quote")) $("ttt-fugu-quote").textContent = quote;
  updateTelemetryUi();
}

function applyRecordedScoreResponse(res) {
  if (!res || typeof res !== "object") return;
  if (res.state) {
    if (appState.pendingScoreCount > 1) {
      const prevF = appState.tttGame.fuguWins;
      const prevH = appState.tttGame.humanWins;
      const prevD = appState.tttGame.draws;
      const prevBest = appState.dpGame.bestPearls;
      const prevHolder = appState.dpGame.bestHolder;
      applyBadgeStatePayload({ state: res.state });
      appState.tttGame.fuguWins = Math.max(prevF, appState.tttGame.fuguWins);
      appState.tttGame.humanWins = Math.max(prevH, appState.tttGame.humanWins);
      appState.tttGame.draws = Math.max(prevD, appState.tttGame.draws);
      if (prevBest > appState.dpGame.bestPearls) {
        appState.dpGame.bestPearls = prevBest;
        appState.dpGame.bestHolder = prevHolder;
      }
    } else {
      applyBadgeStatePayload({ state: res.state });
    }
  }
  if (res.entry && typeof res.entry === "object") {
    const [clean] = sanitizeGuestbookEntries([res.entry]);
    if (clean && clean.num >= 1) {
      const existingIdx = appState.guestbook.findIndex((e) => e.num === clean.num);
      if (existingIdx >= 0) appState.guestbook.splice(existingIdx, 1);
      appState.guestbook.unshift(clean);
      renderGuestbookLog();
    }
  }
  updateTelemetryUi();
}

function syncGameScoreToBadge(payload, { ledFxKind = null, ledFxOpts = null } = {}) {
  const transport = appState.transport;
  if (!transport || !transport.isConnected()) {
    return Promise.resolve({ sent: false, dropped: true });
  }
  const boundUpload =
    appState.activeProfile &&
    appState.activeProfile.pending &&
    appState.activeUpload &&
    appState.activeUpload.transport === transport
      ? appState.activeUpload
      : null;
  const cleanPayload = { ...payload };
  appState.pendingScoreCount += 1;
  const task = appState.scoreSyncChain.then(async () => {
    try {
      if (boundUpload) {
        const upRes = await boundUpload.promise;
        if (!upRes || !upRes.ok || appState.transport !== transport || !transport.isConnected()) {
          return { sent: false, dropped: true };
        }
        if (Number.isInteger(upRes.num) && upRes.num >= 1) {
          cleanPayload.num = upRes.num;
        }
        if (upRes.name) {
          cleanPayload.name = upRes.name;
        }
      }
      if (appState.transport !== transport || !transport.isConnected()) {
        return { sent: false, dropped: true };
      }
      if (ledFxKind && !isBadgeBusy(transport)) {
        await fireLedFx(ledFxKind, ledFxOpts || {});
      }
      const res = await transport.rpc("record_score", cleanPayload, undefined, { waitForTransfer: true });
      if (appState.transport === transport) {
        applyRecordedScoreResponse(res);
      }
      return { sent: true, res };
    } catch {
      return { sent: false };
    } finally {
      appState.pendingScoreCount = Math.max(0, appState.pendingScoreCount - 1);
    }
  });
  appState.scoreSyncChain = task.catch(() => {});
  return task;
}

async function handleTttMove(idx) {
  if (appState.tttThinking || appState.tttGame.winner !== null || appState.tttGame.board[idx] !== null) return;
  const matchToken = appState.tttMatchToken;
  appState.tttSyncedStart = true;

  const snapAfterHuman = appState.tttGame.playHumanOnly(idx);
  if (snapAfterHuman.winner !== null) {
    renderTicTacToe();
    const outcome = snapAfterHuman.winner === "X" ? "human" : "draw";
    if (appState.transport && appState.transport.isConnected()) {
      const prof = appState.activeProfile;
      fireLedFx("turn_human", { cell: idx, outcome });
      await syncGameScoreToBadge({
        game: "ttt",
        outcome,
        num: prof && prof.num ? prof.num : undefined,
        name: getActivePlayerName(),
      });
    }
    return;
  }

  const thinkMs = 850 + Math.floor(Math.random() * 551);
  appState.tttThinking = true;
  renderTicTacToe();

  if (appState.transport && appState.transport.isConnected()) {
    fireLedFx("turn_human", { cell: idx, outcome: null });
  }

  appState.tttAiTimer = setTimeout(async () => {
    appState.tttAiTimer = null;
    if (matchToken !== appState.tttMatchToken) return;
    appState.tttThinking = false;
    const afterAi = appState.tttGame.playFuguTurn();
    renderTicTacToe();
    if (appState.transport && appState.transport.isConnected()) {
      const outcome = afterAi.winner === "O" ? "fugu" : (afterAi.winner === "DRAW" ? "draw" : null);
      fireLedFx("turn_fugu", { cell: afterAi.lastMove, outcome });
      if (afterAi.winner !== null) {
        const prof = appState.activeProfile;
        await syncGameScoreToBadge({
          game: "ttt",
          outcome,
          num: prof && prof.num ? prof.num : undefined,
          name: getActivePlayerName(),
        });
      }
    }
  }, thinkMs);
}

function createNauticalBuoySvg(doc = typeof document !== "undefined" ? document : null) {
  if (!doc || typeof doc.createElementNS !== "function") return null;
  const NS = "http://www.w3.org/2000/svg";
  const makeSvgEl = (tag, attrs) => {
    const node = doc.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute?.(k, String(v));
    }
    return node;
  };
  const svg = makeSvgEl("svg", {
    viewBox: "0 0 40 40",
    width: "32",
    height: "32",
    class: "dp-buoy-svg",
    "aria-hidden": "true",
    focusable: "false",
  });
  // Mast pole
  svg.appendChild(
    makeSvgEl("line", {
      x1: "20",
      y1: "5",
      x2: "20",
      y2: "18",
      stroke: "#0f172a",
      "stroke-width": "2.4",
      "stroke-linecap": "round",
    })
  );
  // Top maritime signal pennant flag (red with yellow stripe)
  svg.appendChild(
    makeSvgEl("polygon", {
      points: "20,5 35,9.5 20,14",
      fill: "#db3727",
      stroke: "#0f172a",
      "stroke-width": "1.6",
      "stroke-linejoin": "round",
    })
  );
  svg.appendChild(
    makeSvgEl("polygon", {
      points: "21.5,8.2 31,9.5 21.5,10.8",
      fill: "#ffcc33",
    })
  );
  // Floating striped red/white/yellow warning buoy body
  svg.appendChild(
    makeSvgEl("path", {
      d: "M12 29 L15 17 L25 17 L28 29 Z",
      fill: "#ffffff",
      stroke: "#0f172a",
      "stroke-width": "2",
      "stroke-linejoin": "round",
    })
  );
  svg.appendChild(
    makeSvgEl("polygon", {
      points: "14.4,19.5 25.6,19.5 26.5,23.2 13.5,23.2",
      fill: "#db3727",
    })
  );
  svg.appendChild(
    makeSvgEl("polygon", {
      points: "13.2,24.8 26.8,24.8 27.6,28.2 12.4,28.2",
      fill: "#ffcc33",
    })
  );
  svg.appendChild(
    makeSvgEl("path", {
      d: "M12 29 L15 17 L25 17 L28 29 Z",
      fill: "none",
      stroke: "#0f172a",
      "stroke-width": "2",
      "stroke-linejoin": "round",
    })
  );
  svg.appendChild(
    makeSvgEl("rect", {
      x: "10",
      y: "28",
      width: "20",
      height: "4",
      rx: "2",
      fill: "#db3727",
      stroke: "#0f172a",
      "stroke-width": "1.8",
    })
  );
  // Small ocean wave beneath buoy
  svg.appendChild(
    makeSvgEl("path", {
      d: "M4 34 Q9 31 14 34 T24 34 T36 34",
      fill: "none",
      stroke: "#005b66",
      "stroke-width": "2.6",
      "stroke-linecap": "round",
    })
  );
  svg.appendChild(
    makeSvgEl("path", {
      d: "M7 37.2 Q13 35.2 20 37.2 T33 37.2",
      fill: "none",
      stroke: "#00acc1",
      "stroke-width": "1.8",
      "stroke-linecap": "round",
    })
  );
  return svg;
}

function renderDontPuff() {
  const snap = appState.dpGame.getSnapshot();
  const boardEl = $("dp-board");
  if (!boardEl) return;
  const isLive = snap.status === "ready" || snap.status === "playing";
  const isWin = snap.status === "cleared" || snap.status === "banked";
  const detail = snap.lossDetail || {};
  const missedSet = new Set(detail.missedSafeCells || []);
  const provingSet = new Set(detail.provingClueCells || []);

  if (!boardEl.children || boardEl.children.length !== 25) {
    clearCellElement(boardEl);
    for (let i = 0; i < 25; i++) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "dp-cell";
      btn.dataset.idx = String(i);
      btn.addEventListener("click", () => handleDpCellClick(i));
      btn.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        if (appState.dpGame.toggleFlag(i)) {
          renderDontPuff();
        }
      });
      boardEl.appendChild(btn);
    }
  }

  let flagsCount = 0;
  for (let i = 0; i < 25; i++) {
    const r = Math.floor(i / 5) + 1;
    const c = (i % 5) + 1;
    const cell = snap.cells[i];
    if (cell.flagged) flagsCount += 1;
    const btn = boardEl.children[i];
    if (!btn) continue;

    clearCellElement(btn);
    delete btn.dataset.win;
    delete btn.dataset.flipX;

    let label = `Row ${r} Column ${c}: `;
    if (cell.hit) {
      btn.dataset.state = "hit";
      btn.dataset.flipX = cell.flipX ? "true" : "false";
      btn.innerHTML = getFuguSvg("puffed", {
        flipX: cell.flipX,
        className: "dp-puffer-svg dp-puffer-angry",
        ariaHidden: true,
      });
      label += "Angry puffer hit";
    } else if (cell.revealed && cell.type === "puffer") {
      btn.dataset.state = "puffer";
      if (isWin) btn.dataset.win = "true";
      btn.dataset.flipX = cell.flipX ? "true" : "false";
      btn.innerHTML = getFuguSvg("cruising", {
        noBubbles: true,
        flipX: cell.flipX,
        className: "dp-puffer-svg dp-puffer-normal",
        ariaHidden: true,
      });
      label += isWin ? "Puffer fish avoided" : "Hidden puffer revealed";
    } else if (cell.open) {
      btn.dataset.state = provingSet.has(i) ? "hint" : "open";
      btn.innerHTML = getOpenClamPearlSvg();
      if (cell.count > 0) {
        const countEl = document.createElement("span");
        countEl.className = "dp-cell-count";
        countEl.dataset.count = String(cell.count);
        countEl.setAttribute("aria-hidden", "true");
        countEl.textContent = String(cell.count);
        btn.appendChild(countEl);
      }
      label += `Open clam with pearl, ${cell.count} nearby ${cell.count === 1 ? "puffer" : "puffers"}`;
    } else if (cell.flagged) {
      btn.dataset.state = "flagged";
      const buoySvg = createNauticalBuoySvg();
      if (buoySvg && typeof btn.replaceChildren === "function") {
        btn.replaceChildren(buoySvg);
      } else if (buoySvg) {
        btn.appendChild(buoySvg);
      } else {
        btn.textContent = "!";
      }
      label = `Row ${r}, Column ${c}, flagged with nautical buoy`;
    } else if (missedSet.has(i)) {
      btn.dataset.state = "missed";
      btn.innerHTML = getClosedClamSvg();
      const markEl = document.createElement("span");
      markEl.className = "dp-cell-count dp-cell-missed-mark";
      markEl.setAttribute("aria-hidden", "true");
      markEl.textContent = "?";
      btn.appendChild(markEl);
      label += "Missed provably safe clam";
    } else if (appState.dpHintIdx === i && isLive) {
      btn.dataset.state = "hint";
      btn.innerHTML = getClosedClamSvg();
      label += "Hinted safe clam";
    } else {
      btn.dataset.state = "closed";
      btn.innerHTML = getClosedClamSvg();
      label += "Closed clam";
    }

    btn.setAttribute("aria-label", label);
    btn.disabled = !isLive || cell.open;
  }

  if ($("dp-pearls")) $("dp-pearls").textContent = `Pearls: ${snap.pearls} / ${PEARL_GOAL}`;
  if ($("dp-flags")) $("dp-flags").textContent = `Flags: ${flagsCount} / ${PUFFER_COUNT}`;
  if ($("btn-dp-bank")) $("btn-dp-bank").disabled = !(snap.status === "playing" && snap.pearls > 0);
  if ($("btn-dp-flag")) {
    $("btn-dp-flag").setAttribute("aria-pressed", appState.dpFlagMode ? "true" : "false");
    $("btn-dp-flag").textContent = appState.dpFlagMode ? "Flag Mode: On" : "Flag Mode: Off";
  }

  const statePill = $("dp-state-pill");
  if (isLive) {
    if (statePill) {
      statePill.hidden = true;
      statePill.textContent = "";
    }
    if ($("dp-explanation")) {
      if (appState.dpHintReason) {
        $("dp-explanation").textContent = `Safe Hint: ${appState.dpHintReason}`;
      } else if (snap.status === "ready") {
        $("dp-explanation").textContent =
          "Tap any closed clam to begin. Right-click a clam (or use Flag Mode on touch) to drop a nautical buoy flag.";
      }
    }
  } else if (snap.status === "cleared") {
    if (statePill) {
      statePill.hidden = false;
      statePill.textContent = `You Won! All ${PEARL_GOAL} Pearls!`;
    }
    if ($("dp-explanation")) {
      $("dp-explanation").textContent =
        `You opened all ${snap.pearls} safe pearls cleanly (best: ${snap.bestPearls} by ${snap.bestHolder}). Synced to badge!`;
    }
  } else if (snap.status === "banked") {
    if (statePill) {
      statePill.hidden = false;
      statePill.textContent = `Banked ${snap.pearls} Pearls!`;
    }
    if ($("dp-explanation")) {
      $("dp-explanation").textContent =
        `Banked ${snap.pearls} pearls cleanly (best: ${snap.bestPearls} by ${snap.bestHolder}). Synced to badge!`;
    }
  } else if (snap.status === "puffed") {
    const tag =
      snap.lossReason === "clicked_provable_puffer"
        ? "Clicked Provable Puffer"
        : "Missed Safe Deduction";
    const pearlWord = snap.pearls === 1 ? "pearl" : "pearls";
    const creditNote =
      snap.pearls > 0
        ? ` Partial credit: ${snap.pearls} ${pearlWord} saved toward your score.`
        : "";
    if (statePill) {
      statePill.hidden = false;
      statePill.textContent = snap.pearls > 0 ? `Puffed! (${snap.pearls} ${pearlWord} credit)` : "Puffed!";
    }
    if ($("dp-explanation")) $("dp-explanation").textContent = `${tag}: ${detail.reason || ""}${creditNote}`;
  }
  updateTelemetryUi();
}

function isBadgeBusy(transport = appState.transport) {
  return Boolean(
    appState.installBusy ||
      appState.gbBusy ||
      appState.diagBusy ||
      (transport && transport.isTransferBusy?.())
  );
}

async function syncDpResultToBadge(outcome, pearls) {
  if (!appState.transport || !appState.transport.isConnected()) return;
  const prof = appState.activeProfile;
  const name = getActivePlayerName();
  const fxKind = outcome === "puffed" ? "puff_burst" : "win_human";
  const fxOutcome = outcome === "puffed" ? "puff" : "banked";
  await syncGameScoreToBadge(
    {
      game: "dont-puff",
      outcome,
      pearls,
      num: prof && prof.num ? prof.num : undefined,
      name,
    },
    { ledFxKind: fxKind, ledFxOpts: { pearls, outcome: fxOutcome } }
  );
}

async function handleDpCellClick(idx) {
  if (appState.dpFlagMode) {
    appState.dpGame.toggleFlag(idx);
    renderDontPuff();
    return;
  }

  appState.dpSyncedStart = true;

  const prevMercy = appState.dpGame.mercySwaps;
  appState.dpHintIdx = null;
  appState.dpHintReason = "";
  const holder = getActivePlayerName();
  const snap = appState.dpGame.tap(idx, holder);
  const mercyUsed = snap.mercySwaps > prevMercy;

  if (snap.status === "cleared") {
    syncDpResultToBadge("banked", snap.pearls);
  } else if (snap.status === "puffed") {
    syncDpResultToBadge("puffed", snap.pearls);
  } else {
    if (appState.transport && appState.transport.isConnected()) {
      fireLedFx(
        mercyUsed ? "mercy_swap" : "pearl",
        mercyUsed ? { pearls: snap.pearls, mercy: 1 } : { pearls: snap.pearls, outcome: "safe" }
      );
    }
    if ($("dp-explanation")) {
      $("dp-explanation").textContent = mercyUsed
        ? "Safe clam opened! Fugu shifted a hidden puffer so no forced guess was needed."
        : `Pearl collected! ${snap.pearls} of ${PEARL_GOAL} cleared cleanly.`;
    }
  }
  renderDontPuff();
}

async function handleGuestbookSubmit(ev) {
  ev?.preventDefault?.();
  if (isBadgeBusy()) {
    $("gb-status").textContent = "Another badge transfer is already in progress.";
    return;
  }
  if (appState.editingEntry && appState.editingConfirmPending) {
    const edit = appState.editingEntry;
    const choice = await showChoiceDialog({
      title: `Replace #${edit.num} (${edit.name}) or Create New Visitor?`,
      message: `You loaded guestbook entry #${edit.num} (${edit.name}). Stay logged in and replace #${edit.num}, or submit this as a brand-new visitor?`,
      confirmLabel: `Replace #${edit.num}`,
      altLabel: "Create New Entry",
      cancelLabel: "Cancel",
    });
    if (choice === "cancel") {
      return;
    }
    if (choice === "alt") {
      setActiveProfile(null, null);
      appState.editingConfirmPending = false;
      if ($("gb-keep-photo")) $("gb-keep-photo").checked = false;
    } else {
      appState.editingConfirmPending = false;
    }
  }
  const name = sanitizeAsciiText($("gb-name").value, 14) || "Guest";
  const rawNote = sanitizeAsciiText($("gb-note").value, 40);
  const keepPhoto =
    appState.portraitMode === "camera" &&
    Boolean($("gb-keep-photo")?.checked && appState.editingEntry && typeof appState.editingEntry.slot === "number" && appState.editingEntry.slot >= 0);
  const isSticker = appState.portraitMode === "sticker" && !keepPhoto;
  if (!isSticker && !keepPhoto && !appState.photoCaptured) {
    if (appState.cameraStream) {
      const okSnapNow = await showConfirmDialog({
        title: "No Photo Snapshot Taken Yet",
        message: "You have not clicked Snap Photo yet. Capture the current camera frame now and send it to the badge?",
        confirmLabel: "Snap Photo & Send",
        cancelLabel: "Frame Shot First",
      });
      if (!okSnapNow || !captureLiveVideoToRaw()) {
        $("btn-snap-selfie")?.focus?.();
        return;
      }
      appState.cameraFrozen = true;
      appState.photoCaptured = true;
      appState.photoNeedsUpload = true;
    } else {
      const openCam = await showConfirmDialog({
        title: "No Photo Snapshot Taken",
        message: "Take a camera snapshot or upload a photo before sending to the badge (or switch to Camera Off to pick a Reef Sticker). Turn on the camera now?",
        confirmLabel: "Turn on Camera",
        cancelLabel: "Cancel",
      });
      if (openCam) {
        await startCamera();
      }
      return;
    }
  }
  if (!rawNote) {
    const noun = isSticker ? "name and sticker" : "name and photo";
    const confirmLabel = isSticker ? "Send Name & Sticker" : "Send Name & Photo";
    const okEmpty = await showConfirmDialog({
      title: "Send Without a Reef Note?",
      message: `Leave your Reef Note empty and sign the badge with your ${noun} only?`,
      confirmLabel,
      cancelLabel: "Add a Note",
    });
    if (!okEmpty) {
      $("gb-note").focus?.();
      return;
    }
  }
  const note = rawNote;
  const transport = appState.transport;
  if (!transport || !transport.isConnected()) {
    $("gb-status").textContent = "Connect BLE or USB-C Serial first to write to flash.";
    return;
  }

  const editNum = appState.editingEntry ? appState.editingEntry.num : undefined;
  const prevProfile = appState.activeProfile ? { ...appState.activeProfile } : null;
  const prevEditing = appState.editingEntry;
  const prevProfilePhoto = appState.activeProfilePhoto;
  const uploadedIndices = keepPhoto
    ? (prevEditing && typeof prevEditing.slot === "number"
        ? getCachedBadgePhoto(prevEditing.slot, prevEditing.num)?.indices || null
        : null)
    : appState.latestIndices;
  let resolveUpload;
  const uploadPromise = new Promise((resolve) => {
    resolveUpload = resolve;
  });
  const thisUpload = {
    transport,
    isNewVisitor: !editNum,
    promise: uploadPromise,
    _settled: false,
    resolve(val) {
      if (!this._settled) {
        this._settled = true;
        resolveUpload(val);
      }
    },
  };
  cancelActiveUpload();
  appState.activeUpload = thisUpload;

  if (uploadedIndices) {
    setActiveProfilePhoto(uploadedIndices, { sticker: isSticker ? appState.selectedSticker : null });
  } else if (keepPhoto || isSticker) {
    setActiveProfilePhoto(null);
  }
  setActiveProfile({ num: editNum || null, name, pending: true }, prevEditing);

  const prog = $("gb-progress");
  const errActions = $("gb-error-actions");
  const copyStatus = $("gb-copy-status");
  if (errActions) errActions.hidden = true;
  if (copyStatus) copyStatus.textContent = "";
  appState.gbBusy = true;
  setTransferUiBusy(true);
  prog.hidden = false;
  prog.value = 10;
  $("gb-status").textContent =
    `Uploading ${name} to badge... You're logged in and can play Tic Tac Toe or Don't Puff! while it finishes.`;
  try {
    const res = await transport.uploadGuestbookEntry({
      name,
      note,
      sticker: isSticker ? appState.selectedSticker : null,
      indices: appState.latestIndices,
      editNum,
      keepPhoto,
      onProgress(done, total) {
        prog.value = total ? Math.round((done / total) * 100) : 100;
      },
    });
    if (appState.transport !== transport) {
      if (appState.activeUpload === thisUpload) appState.activeUpload = null;
      thisUpload.resolve({ ok: false });
      $("gb-status").textContent = "Upload finished, but the active badge connection changed.";
      return;
    }
    prog.value = 100;
    if (Array.isArray(res.guestbook)) {
      appState.guestbook = sanitizeGuestbookEntries(res.guestbook);
    }
    if (isNonNegSafeInt(res.guestbookCount)) {
      appState.guestbookCount = res.guestbookCount;
    } else {
      appState.guestbookCount = Math.max(appState.guestbookCount, appState.guestbook.length);
    }
    const savedNum = isNonNegSafeInt(res.num) ? res.num : appState.totalVisitors;
    if (isNonNegSafeInt(res.totalVisitors)) appState.totalVisitors = res.totalVisitors;
    else if (!editNum && isNonNegSafeInt(res.num)) appState.totalVisitors = res.num;
    const savedSlot = isNonNegSafeInt(res.slot) ? res.slot : null;
    const updatedEntry =
      appState.guestbook.find((e) => e.num === savedNum) ||
      (savedNum >= 1
        ? {
            num: savedNum,
            name,
            note,
            slot: isSticker ? null : savedSlot,
            sticker: isSticker ? (res.sticker || appState.selectedSticker) : null,
            evicted: false,
            bestPearls: appState.editingEntry?.bestPearls || 0,
            tttWins: appState.editingEntry?.tttWins || 0,
            tttLosses: appState.editingEntry?.tttLosses || 0,
            tttDraws: appState.editingEntry?.tttDraws || 0,
          }
        : null);
    if (isSticker && prevEditing && typeof prevEditing.slot === "number" && prevEditing.slot >= 0) {
      forgetCachedBadgePhoto(prevEditing.slot);
    }
    if (!keepPhoto && !isSticker && savedSlot !== null && uploadedIndices) {
      rememberBadgePhoto(savedSlot, {
        width: PORTHOLE_SIZE,
        height: PORTHOLE_SIZE,
        framed: true,
        indices: uploadedIndices,
        name,
        num: savedNum,
      });
    }
    const stillCurrent = appState.activeUpload === thisUpload;
    if (stillCurrent) {
      appState.activeUpload = null;
      if (uploadedIndices) {
        setActiveProfilePhoto(uploadedIndices, { sticker: isSticker ? (res.sticker || appState.selectedSticker) : null });
      } else if (keepPhoto || isSticker) {
        setActiveProfilePhoto(null);
      }
      setActiveProfile({ num: savedNum, name, pending: false }, updatedEntry);
      thisUpload.resolve({ ok: true, num: savedNum, name });
    } else {
      thisUpload.resolve({ ok: false });
    }
    if (savedSlot !== null && !isSticker) {
      appState.photoNeedsUpload = false;
      if ($("gb-keep-photo")) $("gb-keep-photo").checked = true;
    }
    renderGuestbookLog();
    updateTelemetryUi();
    if (errActions) errActions.hidden = true;
    $("gb-status").textContent =
      savedSlot !== null && !isSticker
        ? (keepPhoto
            ? `Updated Visitor #${savedNum} (${name}) details cleanly without re-uploading p_${savedSlot}.img! Showing on badge now (~12s e-ink refresh).`
            : `Saved Visitor #${savedNum} (${name}) into flash slot p_${savedSlot}.img! Showing on badge now (~12s e-ink refresh). Editing Name or Note saves without re-uploading; tweak Brightness, Contrast, Zoom, or Pan to resend an adjusted photo.`)
        : `Saved Visitor #${savedNum} (${name}) using shared Reef Sticker (${res.sticker || appState.selectedSticker})! Showing on badge now (~12s e-ink refresh).`;
    announce(`Guestbook entry saved for ${name}`);
  } catch (err) {
    const wasCurrent = appState.activeUpload === thisUpload;
    if (wasCurrent) appState.activeUpload = null;
    thisUpload.resolve({ ok: false });
    if (wasCurrent) {
      if (thisUpload.isNewVisitor) {
        const restoreConfirmed = prevProfile && !prevProfile.pending;
        appState.activeProfilePhoto = restoreConfirmed ? prevProfilePhoto : null;
        appState.activeProfileCanvas = null;
        setActiveProfile(restoreConfirmed ? prevProfile : null, restoreConfirmed ? prevEditing : null);
      } else {
        appState.activeProfilePhoto = prevProfilePhoto;
        appState.activeProfileCanvas = null;
        setActiveProfile(prevProfile && !prevProfile.pending ? prevProfile : null, prevEditing);
      }
    }
    $("gb-status").textContent = `Upload failed: ${formatError(err)}`;
    if (errActions) errActions.hidden = false;
    await refreshLiveDiagnosticsSnapshot(transport);
  } finally {
    if (appState.activeUpload === thisUpload) {
      appState.activeUpload = null;
      thisUpload.resolve({ ok: false });
    }
    appState.gbBusy = false;
    setTransferUiBusy(appState.installBusy || appState.diagBusy);
    setTimeout(() => {
      prog.hidden = true;
    }, 600);
  }
}

function withTimeout(promise, ms, label = "Operation", signal = null) {
  if (signal && signal.aborted) {
    Promise.resolve(promise).catch(() => {});
    return Promise.reject(new Error(`${label} aborted`));
  }
  const hasMs = typeof ms === "number" && ms > 0;
  if (!hasMs && !signal) {
    return Promise.resolve(promise);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal && typeof signal.removeEventListener === "function") {
        signal.removeEventListener("abort", onAbort);
      }
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`${label} aborted`));
    };
    if (hasMs) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`${label} timed out after ${ms}ms`));
      }, ms);
    }
    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    Promise.resolve(promise).then(
      (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }
    );
  });
}

function findFatalConsoleError(sinceSeq = 0) {
  const seq = Number.isInteger(sinceSeq) && sinceSeq > 0 ? sinceSeq : 0;
  const totalSeq = Math.max(
    Number.isInteger(appState.consoleLineSeq) ? appState.consoleLineSeq : 0,
    appState.consoleLines.length
  );
  const dropped = Math.max(0, totalSeq - appState.consoleLines.length);
  const start = Math.max(0, seq - dropped);
  const slice = appState.consoleLines.slice(start);
  for (let i = 0; i < slice.length; i++) {
    const line = String(slice[i] || "").trim();
    if (/^\[(?:selftest|autoloop)\]/i.test(line)) continue;
    if (FATAL_CONSOLE_RE.test(line)) {
      return line.slice(0, 160);
    }
  }
  return "";
}

async function runConnectedSelfTest(options = {}) {
  const transport = appState.transport;
  const statusEl = $("diag-selftest-status");
  const setStatus = (msg) => {
    if (statusEl) {
      statusEl.hidden = false;
      statusEl.textContent = msg;
    }
  };

  if (!transport || !transport.isConnected()) {
    setStatus("Connect a badge over BLE or USB-C Serial first to run the device self-test.");
    return { ok: false, error: "not_connected", passed: 0, total: 0, skipped: 0, checks: [], report: "", autoInstalled: false };
  }
  if (isBadgeBusy(transport)) {
    setStatus("Another badge transfer is in progress; wait until idle before running self-test.");
    return { ok: false, error: "busy", passed: 0, total: 0, skipped: 0, checks: [], report: "", autoInstalled: false };
  }

  const pollIntervalMs = typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 900;
  const renderTimeoutMs = typeof options.renderTimeoutMs === "number" ? options.renderTimeoutMs : 60000;
  const probeTimeoutMs = typeof options.probeTimeoutMs === "number" ? options.probeTimeoutMs : Math.max(4000, pollIntervalMs * 4);
  const ledSettleMs = typeof options.ledSettleMs === "number" ? options.ledSettleMs : 170;
  const installTimeoutMs = typeof options.installTimeoutMs === "number" ? options.installTimeoutMs : 240000;
  const abortSignal = options.signal || null;
  const nowMs = () => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now());
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  const ensureConnected = () => {
    if (abortSignal && abortSignal.aborted) {
      throw new Error("Self-test aborted");
    }
    if (appState.transport !== transport || !transport.isConnected()) {
      throw new Error("Badge disconnected during self-test");
    }
  };

  appState.diagBusy = true;
  appState.selfTestReport = "";
  setTransferUiBusy(true);

  const reportLines = [];
  const checks = [];
  const logStep = (msg) => {
    appendConsoleLine(`[selftest] ${msg}`);
    reportLines.push(msg);
  };
  const recordCheck = (name, status, detail) => {
    checks.push({ name, status, detail });
    logStep(`[${status}] ${name}: ${detail}`);
  };

  let baseMemFree = null;
  let baseFlashFree = null;
  let stage1Files = [];
  let maxSeenRenderCount = 0;
  let expectedMinRenderCount = 0;
  let autoInstalled = false;
  const seenErrFlags = new Set();
  const accumulateErrFlags = (flags) => {
    if (!Array.isArray(flags)) return;
    for (const f of flags) {
      if (f !== null && f !== undefined && String(f).trim() !== "") {
        seenErrFlags.add(String(f).trim());
      }
    }
  };
  const mergeRenderProbeIntoDiag = (probe, { recordFlags = true } = {}) => {
    if (!probe || typeof probe !== "object") return;
    if (recordFlags) accumulateErrFlags(probe.errFlags);
    if (probe.mem !== undefined || probe.files !== undefined) {
      appState.diagData = probe;
      applyProbeMetadata(probe);
    } else if (appState.diagData && typeof appState.diagData === "object") {
      const merged = { ...appState.diagData };
      if (typeof probe.hasFugu === "boolean") merged.hasFugu = probe.hasFugu;
      if (probe.status && typeof probe.status === "object") merged.status = probe.status;
      if (Array.isArray(probe.errFlags)) merged.errFlags = probe.errFlags;
      appState.diagData = merged;
      if (typeof probe.hasFugu === "boolean") appState.hasFugu = probe.hasFugu;
    } else {
      appState.diagData = {
        hasFugu: probe.hasFugu,
        status: probe.status || null,
        errFlags: Array.isArray(probe.errFlags) ? probe.errFlags : [],
      };
      if (typeof probe.hasFugu === "boolean") appState.hasFugu = probe.hasFugu;
    }
    renderDiagnosticsUi();
  };
  const hasRenderProbe =
    typeof transport.probeRenderStatus === "function" ||
    typeof transport.probeDeviceDiagnostics === "function";
  const pollRenderProbe = (budgetMs) => {
    if (typeof transport.probeRenderStatus === "function") {
      return withTimeout(
        transport.probeRenderStatus(budgetMs),
        budgetMs + 1500,
        "Render status probe",
        abortSignal
      ).catch(() => null);
    }
    if (typeof transport.probeDeviceDiagnostics === "function") {
      return withTimeout(
        transport.probeDeviceDiagnostics(budgetMs),
        budgetMs + 1500,
        "Diagnostics probe",
        abortSignal
      ).catch(() => null);
    }
    return Promise.resolve(null);
  };
  const checkReboot = (diag) => {
    if (!diag) return false;
    if (diag.hasFugu === false) return true;
    const rc = diag.status && typeof diag.status.renderCount === "number" ? diag.status.renderCount : null;
    if (rc !== null) {
      if (rc === 0 || (maxSeenRenderCount > 0 && rc < maxSeenRenderCount)) return true;
      if (expectedMinRenderCount > 0 && diag.status.renderBusy === false && rc < expectedMinRenderCount) return true;
      if (rc > maxSeenRenderCount) maxSeenRenderCount = rc;
    }
    return false;
  };
  const waitForRenderComplete = async ({
    consoleMark = Math.max(appState.consoleLineSeq, appState.consoleLines.length),
    statusPrefix = "",
    waitLogMsg = "",
    initialProbe = null,
    firstPollDelayMs = null,
    onMidRender = null,
    checkRebootFlag = false,
    maxWaitMs = renderTimeoutMs,
    requireIdleAfterStart = false,
    recordFlags = true,
  } = {}) => {
    ensureConnected();
    let lastProbe = initialProbe;
    if (recordFlags) accumulateErrFlags(lastProbe?.errFlags);
    let fatalConsole = findFatalConsoleError(consoleMark);
    if (!requireIdleAfterStart && (!lastProbe || !lastProbe.status || !lastProbe.status.renderBusy)) {
      return {
        probe: lastProbe,
        done: true,
        rebooted: false,
        fatalConsole,
        consecutiveNulls: 0,
        midRenderCalled: false,
      };
    }
    if (!hasRenderProbe) {
      return {
        probe: lastProbe,
        done: true,
        rebooted: false,
        fatalConsole,
        consecutiveNulls: 0,
        midRenderCalled: false,
      };
    }
    if (statusPrefix && !requireIdleAfterStart) {
      setStatus(`${statusPrefix}: Waiting for current badge render to finish...`);
    }
    if (waitLogMsg) logStep(waitLogMsg);

    const waitStart = nowMs();
    let done = false;
    let rebooted = false;
    let consecutiveNulls = 0;
    let midRenderCalled = false;
    let firstPoll = true;

    while (!fatalConsole && nowMs() - waitStart < maxWaitMs) {
      const remBeforeSleep = maxWaitMs - (nowMs() - waitStart);
      if (remBeforeSleep <= 0) break;
      const delay = firstPoll
        ? (firstPollDelayMs !== null ? Math.min(firstPollDelayMs, remBeforeSleep) : Math.min(pollIntervalMs, remBeforeSleep))
        : Math.min(pollIntervalMs, remBeforeSleep);
      firstPoll = false;
      if (delay > 0) {
        await sleepMs(delay);
        ensureConnected();
      }
      fatalConsole = findFatalConsoleError(consoleMark);
      if (fatalConsole) {
        logStep(`Aborting render wait: fatal firmware error on console (${fatalConsole})`);
        break;
      }
      const remAfterSleep = maxWaitMs - (nowMs() - waitStart);
      if (remAfterSleep <= 0) break;
      const budget = Math.max(1, Math.min(probeTimeoutMs, remAfterSleep));
      const polled = await pollRenderProbe(budget);
      fatalConsole = findFatalConsoleError(consoleMark);
      if (fatalConsole) {
        logStep(`Aborting render wait: fatal firmware error on console (${fatalConsole})`);
        break;
      }
      if (polled) {
        consecutiveNulls = 0;
        lastProbe = polled;
        mergeRenderProbeIntoDiag(polled, { recordFlags });
        if (checkRebootFlag && checkReboot(polled)) {
          rebooted = true;
          break;
        }
        const st = polled.status;
        if (
          st &&
          st.renderBusy &&
          Array.isArray(polled.errFlags) &&
          polled.errFlags.some((f) => /MEMORY/i.test(f))
        ) {
          logStep(`Aborting render wait: memory error flag reported (${polled.errFlags.join(",")})`);
          break;
        }
        if (onMidRender && !midRenderCalled && st && (st.curRender || st.renderBusy)) {
          midRenderCalled = true;
          await onMidRender(polled);
        }
        if (st && st.renderBusy === false) {
          done = true;
          break;
        }
      } else {
        consecutiveNulls += 1;
        if (consecutiveNulls >= 3) break;
      }
    }
    if (!fatalConsole) fatalConsole = findFatalConsoleError(consoleMark);
    return {
      probe: lastProbe,
      done,
      rebooted,
      fatalConsole,
      consecutiveNulls,
      midRenderCalled,
    };
  };

  try {
    // Stage 0: Auto Firmware Check & Setup
    const canAutoSetup =
      options.autoSetup !== false &&
      typeof transport.checkBadgeFirmwareUpToDate === "function" &&
      typeof transport.installBadgeApp === "function" &&
      (typeof options.loadFirmwareAssets === "function" || typeof globalThis.fetch === "function");
    if (canAutoSetup) {
      let fwAssets = null;
      try {
        fwAssets = options.loadFirmwareAssets
          ? await options.loadFirmwareAssets()
          : {
              bootCode: await fetchBootCode(),
              polyfillCode: await fetchPolyfillCode(),
              spritesPackBytes: await getSpritesPack(),
            };
      } catch (assetErr) {
        logStep(`Stage 0: Skipping auto-setup (${formatError(assetErr)})`);
        fwAssets = null;
      }
      if (fwAssets) {
        setStatus("Self-test Stage 0: Checking badge firmware & flash layout...");
        const stage0ConsoleMark = Math.max(appState.consoleLineSeq, appState.consoleLines.length);
        let preDiag = null;
        let preFatalConsole = false;
        try {
          preDiag = typeof transport.probeDeviceDiagnostics === "function"
            ? await withTimeout(
                transport.probeDeviceDiagnostics(probeTimeoutMs),
                probeTimeoutMs + 1500,
                "Stage 0 diagnostics probe",
                abortSignal
              ).catch(() => null)
            : null;
          if (preDiag && preDiag.status && preDiag.status.renderBusy) {
            const w0 = await waitForRenderComplete({
              consoleMark: stage0ConsoleMark,
              statusPrefix: "Self-test Stage 0",
              initialProbe: preDiag,
              recordFlags: false,
            });
            preFatalConsole = Boolean(w0.fatalConsole);
            if (w0.probe) {
              if (w0.probe.files !== undefined || w0.probe.mem !== undefined) {
                preDiag = w0.probe;
              } else {
                preDiag = { ...preDiag, hasFugu: w0.probe.hasFugu, status: w0.probe.status, errFlags: w0.probe.errFlags };
              }
            }
          }
        } catch {
          ensureConnected();
          preDiag = null;
        }
        preFatalConsole = preFatalConsole || Boolean(findFatalConsoleError(stage0ConsoleMark));
        const preMemErr = Boolean(
          preDiag &&
            Array.isArray(preDiag.errFlags) &&
            preDiag.errFlags.some((f) => /MEMORY/i.test(f))
        );
        let fwCheck = null;
        if (!preDiag || preFatalConsole || preMemErr) {
          fwCheck = { upToDate: false, reasons: ["badge_recovery_needed"] };
        } else {
          try {
            fwCheck = await withTimeout(
              transport.checkBadgeFirmwareUpToDate({
                bootCode: fwAssets.bootCode,
                polyfillCode: fwAssets.polyfillCode,
                spritesPackBytes: fwAssets.spritesPackBytes,
                diag: preDiag,
              }),
              Math.max(15000, probeTimeoutMs * 3),
              "Firmware check",
              abortSignal
            );
          } catch {
            ensureConnected();
            fwCheck = { upToDate: false, reasons: ["badge_recovery_needed"] };
          }
        }
        ensureConnected();
        if (fwCheck && fwCheck.upToDate) {
          logStep("Stage 0: Firmware up to date (.bootcde/.boot0/sprites CRC match); skipping Setup Badge.");
        } else {
          const reasonTxt = (fwCheck && Array.isArray(fwCheck.reasons) && fwCheck.reasons.length)
            ? fwCheck.reasons.join(", ")
            : "update_needed";
          setStatus(`Self-test Stage 0: Updating badge firmware (${reasonTxt})...`);
          logStep(`Stage 0: Badge needs update (${reasonTxt}); running Setup Badge automatically...`);
          const installRes = await withTimeout(
            transport.installBadgeApp({
              bootCode: fwAssets.bootCode,
              polyfillCode: fwAssets.polyfillCode,
              spritesPackBytes: fwAssets.spritesPackBytes,
              preserveGuestbook: true,
              onProgress(done, total, phase) {
                const pct = total ? Math.round((done / total) * 100) : 100;
                setStatus(`Self-test Stage 0 (Setup Badge ${pct}%): ${phase || "Updating..."}`);
              },
            }),
            installTimeoutMs,
            "Setup Badge",
            abortSignal
          );
          ensureConnected();
          autoInstalled = true;
          seenErrFlags.clear();
          if (installRes) {
            applyProbeMetadata(installRes.probe);
            appState.hasFugu = true;
            if (installRes.installedPolyfill) {
              appState.hasBadge = true;
              appState.hasPolyfill = true;
            }
            applyBadgeStatePayload(installRes.state);
            renderGuestbookLog();
            updateTelemetryUi();
            refreshInstallNotice();
            renderDiagnosticsUi();
            logStep(
              `Stage 0: Setup Badge complete (bootcde=${installRes.bootBytes}B${installRes.polyfillBytes ? `, boot0=${installRes.polyfillBytes}B` : ""}).`
            );
          }
        }
      }
    }

    const selfTestConsoleMark = Math.max(appState.consoleLineSeq, appState.consoleLines.length);

    // Stage 1/7: System & Flash Layout
    setStatus("Self-test Stage 1/7: Checking system state & flash layout...");
    logStep("Stage 1/7: System & Flash Layout");
    const stage1ConsoleMark = Math.max(appState.consoleLineSeq, appState.consoleLines.length);
    let d1 = typeof transport.probeDeviceDiagnostics === "function"
      ? await withTimeout(
          transport.probeDeviceDiagnostics(probeTimeoutMs),
          probeTimeoutMs + 1500,
          "Stage 1 diagnostics probe",
          abortSignal
        ).catch(() => null)
      : null;
    accumulateErrFlags(d1?.errFlags);
    let fatal1 = findFatalConsoleError(stage1ConsoleMark);
    if (!fatal1 && d1 && d1.status && d1.status.renderBusy) {
      const w1 = await waitForRenderComplete({
        consoleMark: stage1ConsoleMark,
        statusPrefix: "Self-test Stage 1/7",
        waitLogMsg: "Waiting for active badge render to finish before baseline...",
        initialProbe: d1,
      });
      if (w1.fatalConsole) fatal1 = w1.fatalConsole;
      if (w1.probe) {
        if (w1.probe.mem !== undefined || w1.probe.files !== undefined) {
          d1 = w1.probe;
        } else if (!fatal1 && typeof transport.probeDeviceDiagnostics === "function") {
          const freshD1 = await withTimeout(
            transport.probeDeviceDiagnostics(probeTimeoutMs),
            probeTimeoutMs + 1500,
            "Stage 1 warm baseline probe",
            abortSignal
          ).catch(() => null);
          if (freshD1) {
            d1 = freshD1;
            accumulateErrFlags(d1.errFlags);
          } else {
            d1 = { ...d1, hasFugu: w1.probe.hasFugu, status: w1.probe.status, errFlags: w1.probe.errFlags };
          }
        }
      }
    }
    if (!fatal1) fatal1 = findFatalConsoleError(stage1ConsoleMark);
    const memErr1 = Boolean(d1 && Array.isArray(d1.errFlags) && d1.errFlags.some((f) => /MEMORY/i.test(f)));
    if (d1) {
      appState.diagData = d1;
      applyProbeMetadata(d1);
      renderDiagnosticsUi();
      updateTelemetryUi();
      stage1Files = Array.isArray(d1.files) ? d1.files : [];
      baseMemFree = d1.mem && typeof d1.mem.free === "number" ? d1.mem.free : null;
      baseFlashFree = typeof d1.free === "number" ? d1.free : null;
      if (d1.status && typeof d1.status.renderCount === "number") {
        maxSeenRenderCount = Math.max(maxSeenRenderCount, d1.status.renderCount);
      }
      const bIdx = stage1Files.indexOf(".bootcde");
      const ignoreBoot0 = !(d1.hasPolyfill || !d1.hasBadge || (d1.board && d1.board !== "EPAPER_BADGE"));
      const preMutable = findPreFirmwareMutableFiles(stage1Files, { ignoreBoot0 });
      const hasFugu = Boolean(d1.hasFugu);
      const layoutOk = !fatal1 && !memErr1 && hasFugu && bIdx >= 0 && preMutable.length === 0;
      recordCheck(
        "Stage 1: System & Flash Layout",
        layoutOk ? "PASS" : "FAIL",
        `hasFugu=${hasFugu}, memFree=${baseMemFree ?? "n/a"}, flashFree=${baseFlashFree ?? "n/a"} B, preMutable=${preMutable.length ? preMutable.join(",") : "none"}${fatal1 ? `, fatalConsole=${fatal1}` : ""}${memErr1 ? `, errFlags=${d1.errFlags.join(",")}` : ""}`
      );
    } else {
      recordCheck(
        "Stage 1: System & Flash Layout",
        "FAIL",
        fatal1 ? `probeDeviceDiagnostics unavailable; fatalConsole=${fatal1}` : "probeDeviceDiagnostics unavailable"
      );
    }

    if (!fatal1) {

    // Stage 2/7: RPC & Storage Integrity
    setStatus("Self-test Stage 2/7: Measuring 5x ping RPC latency & storage integrity...");
    logStep("Stage 2/7: RPC & Storage Integrity (5x ping + guestbook/archive)");
    const pingSamples = [];
    let lastPingRes = null;
    let pingErr = null;
    for (let i = 0; i < 5; i++) {
      ensureConnected();
      const t0 = nowMs();
      try {
        lastPingRes = await transport.rpc("ping");
        pingSamples.push(Math.round(nowMs() - t0));
      } catch (err) {
        pingErr = err;
        break;
      }
    }
    let storageIntegrityOk = true;
    let storageDetail = "";
    if (!pingErr && pingSamples.length === 5 && lastPingRes) {
      if (lastPingRes.ok === false) {
        storageIntegrityOk = false;
        storageDetail = "ping.ok=false";
      } else if (lastPingRes.booted === false) {
        storageIntegrityOk = false;
        storageDetail = "booted=false";
      } else if (lastPingRes.hasSprites === false) {
        storageIntegrityOk = false;
        storageDetail = "hasSprites=false";
      } else if (lastPingRes.guestbook !== undefined && !Array.isArray(lastPingRes.guestbook)) {
        storageIntegrityOk = false;
        storageDetail = "guestbook not array";
      } else {
        let stateRes = null;
        try {
          stateRes = await transport.rpc("get_state");
          if (stateRes && stateRes.ok === false) {
            storageIntegrityOk = false;
            storageDetail = "get_state.ok=false";
          } else if (stateRes && typeof stateRes === "object") {
            applyBadgeStatePayload(stateRes);
            renderGuestbookLog();
            updateTelemetryUi();
          }
        } catch (stateErr) {
          storageIntegrityOk = false;
          storageDetail = `get_state=ERR(${formatError(stateErr)})`;
        }
        if (storageIntegrityOk) {
          const hotSource = Array.isArray(stateRes?.guestbook)
            ? stateRes.guestbook
            : (Array.isArray(lastPingRes.guestbook) ? lastPingRes.guestbook : null);
          const hotCount = hotSource ? hotSource.length : 0;
          const gbCount = isNonNegSafeInt(stateRes?.guestbookCount)
            ? stateRes.guestbookCount
            : (isNonNegSafeInt(lastPingRes.guestbookCount) ? lastPingRes.guestbookCount : hotCount);
          if (gbCount > 0 && appState.guestbook.length === 0) {
            storageIntegrityOk = false;
            storageDetail = `gb=${gbCount} uiLoaded=0`;
          } else {
            let archiveNote = "archive=0";
            if (gbCount > hotCount) {
              try {
                const archRes = await transport.rpc("get_guestbook", { offset: hotCount, limit: 8 });
                if (!archRes || archRes.ok === false || !Array.isArray(archRes.entries)) {
                  storageIntegrityOk = false;
                  archiveNote = "archive=FAIL";
                } else {
                  archiveNote = `archive=${gbCount - hotCount}(read ${archRes.entries.length})`;
                }
              } catch (archErr) {
                storageIntegrityOk = false;
                archiveNote = `archive=ERR(${formatError(archErr)})`;
              }
            }
            storageDetail = `gb=${gbCount}(ui=${appState.guestbook.length}) ${archiveNote} sprites=${lastPingRes.hasSprites === undefined ? "n/a" : lastPingRes.hasSprites}`;
          }
        }
      }
    }
    if (!pingErr && pingSamples.length === 5 && storageIntegrityOk) {
      const minMs = Math.min(...pingSamples);
      const maxMs = Math.max(...pingSamples);
      const avgMs = Math.round(pingSamples.reduce((a, b) => a + b, 0) / pingSamples.length);
      recordCheck(
        "Stage 2: RPC & Storage Integrity",
        "PASS",
        `5x ping min=${minMs}ms avg=${avgMs}ms max=${maxMs}ms, ${storageDetail}`
      );
    } else {
      recordCheck(
        "Stage 2: RPC & Storage Integrity",
        "FAIL",
        pingErr ? formatError(pingErr) : (storageDetail || "incomplete pings")
      );
    }

    // Stage 3/7: LED & Input Cues
    setStatus("Self-test Stage 3/7: Testing LED & input cues...");
    logStep("Stage 3/7: LED & Input Cues");
    try {
      const ledKinds = ["new_match", "turn_human", "turn_fugu", "btn1", "btn1_long", "ble", "puff"];
      const ledTimings = [];
      for (const kind of ledKinds) {
        ensureConnected();
        const t0 = nowMs();
        await fireLedFx(kind, { duration: 400 });
        ledTimings.push(`${kind}:${Math.round(nowMs() - t0)}ms`);
      }
      const dLed = hasRenderProbe ? await pollRenderProbe(2500) : null;
      if (dLed) accumulateErrFlags(dLed.errFlags);
      const ledObserved = dLed && dLed.status ? dLed.status.ledActive : null;
      await fireLedFx("off", { ms: 150 });
      await sleepMs(ledSettleMs);
      const ledPass = !hasRenderProbe || ledObserved === true;
      recordCheck(
        "Stage 3: LED & Input Cues",
        ledPass ? "PASS" : "FAIL",
        `cues=[${ledTimings.join(", ")}], ledActive=${ledObserved === null ? "probe_failed" : ledObserved}`
      );
    } catch (err) {
      recordCheck("Stage 3: LED & Input Cues", "FAIL", formatError(err));
    }

    // Stage 4/7: E-Ink Render & Mid-Render Interleaving (Leaderboard)
    setStatus("Self-test Stage 4/7: Rendering Leaderboard screen & testing mid-render RPC...");
    logStep("Stage 4/7: Live E-Ink Render & Mid-Render Interleaving (leaderboard)");
    try {
      ensureConnected();
      const stage4ConsoleMark = Math.max(appState.consoleLineSeq, appState.consoleLines.length);
      await transport.rpc("set_pose", { screen: "leaderboard" });
      expectedMinRenderCount = maxSeenRenderCount > 0 ? maxSeenRenderCount + 1 : 0;
      let midRenderPingMs = null;
      const w4 = await waitForRenderComplete({
        consoleMark: stage4ConsoleMark,
        statusPrefix: "Self-test Stage 4/7",
        firstPollDelayMs: Math.min(120, pollIntervalMs),
        checkRebootFlag: true,
        requireIdleAfterStart: true,
        onMidRender: async (polled) => {
          const st = polled.status;
          logStep(`Mid-render state: ${formatCurRenderText(st.curRender) || "renderBusy=true"}`);
          const p0 = nowMs();
          await transport.rpc("ping");
          midRenderPingMs = Math.round(nowMs() - p0);
          await fireLedFx("pearl");
          logStep(`Mid-render ping=${midRenderPingMs}ms + led_fx(pearl) succeeded`);
        },
      });
      const lastDiag4 = w4.probe;
      const lr4 = lastDiag4 && lastDiag4.status && lastDiag4.status.lastRender;
      const stillBusy = Boolean(lastDiag4 && lastDiag4.status && lastDiag4.status.renderBusy);
      if (w4.fatalConsole) {
        recordCheck("Stage 4: Live E-Ink Render", "FAIL", `Fatal firmware error on console: ${w4.fatalConsole}`);
      } else if (w4.rebooted) {
        recordCheck("Stage 4: Live E-Ink Render", "FAIL", "Badge rebooted unexpectedly mid-render");
      } else if (hasRenderProbe && (!lastDiag4 || !lastDiag4.status || w4.consecutiveNulls >= 3)) {
        recordCheck("Stage 4: Live E-Ink Render", "FAIL", "Diagnostics probe timed out or returned no status");
      } else if (stillBusy) {
        recordCheck("Stage 4: Live E-Ink Render", "FAIL", `Timed out after ${renderTimeoutMs}ms`);
      } else if (hasRenderProbe && (!lr4 || lr4.ok === false)) {
        const lrText = formatLastRenderText(lr4) || "missing lastRender telemetry";
        recordCheck("Stage 4: Live E-Ink Render", "FAIL", lrText);
      } else {
        const lrText = formatLastRenderText(lr4) || "completed (no lastRender telemetry)";
        const midNote = w4.midRenderCalled ? `midPing=${midRenderPingMs}ms` : "render finished before poll";
        recordCheck(
          "Stage 4: Live E-Ink Render",
          "PASS",
          `${midNote}; ${lrText}`
        );
      }
    } catch (err) {
      if (abortSignal && abortSignal.aborted) throw err;
      recordCheck("Stage 4: Live E-Ink Render", "FAIL", formatError(err));
    }

    // Stage 5/7: 352x352 FV Photo Upload, Bit-Exact Read-Back & Cleanup
    setStatus("Self-test Stage 5/7: Testing 352x352 FV photo upload, bit-exact read-back & cleanup...");
    logStep("Stage 5/7: 352x352 FV Photo Upload, Bit-Exact Read-Back & Cleanup");
    const photoFilesCount = stage1Files.filter((f) => /^p_\d+\.img$/.test(f)).length;
    const loadedSlotsCount = appState.guestbook.filter((e) => e.slot !== null).length;
    if (photoFilesCount >= 16 || loadedSlotsCount >= 16 || appState.guestbookCount >= 100) {
      recordCheck(
        "Stage 5: Ephemeral Guestbook",
        "SKIP",
        appState.guestbookCount >= 100 ? "SKIPPED (guestbook at 100-entry capacity)" : "SKIPPED (all 16 slots full)"
      );
    } else if (typeof transport.uploadGuestbookEntry !== "function") {
      recordCheck("Stage 5: Ephemeral Guestbook", "SKIP", "SKIPPED (uploadGuestbookEntry unavailable)");
    } else {
      const prevGuestbook = appState.guestbook.slice();
      const prevGuestbookCount = appState.guestbookCount;
      const prevTotalVisitors = appState.totalVisitors;
      let uploadedNum = null;
      try {
        let skipFull = false;
        ensureConnected();
        const probeWr = await transport.rpc("wr_start", { name: "porthole", size: 30980, direct: 1, ephemeral: 1 });
        if (probeWr && probeWr.ok === false && probeWr.error === "no_free_ephemeral_slot") {
          skipFull = true;
        } else {
          await transport.rpc("wr_abort").catch(() => {});
        }

        if (skipFull) {
          recordCheck("Stage 5: Ephemeral Guestbook", "SKIP", "SKIPPED (all 16 slots full)");
        } else {
          const rgba = new Uint8ClampedArray(PORTHOLE_SIZE * PORTHOLE_SIZE * 4);
          for (let y = 0; y < PORTHOLE_SIZE; y++) {
            for (let x = 0; x < PORTHOLE_SIZE; x++) {
              const off = (y * PORTHOLE_SIZE + x) * 4;
              const checker = ((x >> 4) ^ (y >> 4)) & 1;
              rgba[off] = checker ? 255 : 0;
              rgba[off + 1] = checker ? 204 : 91;
              rgba[off + 2] = checker ? 51 : 102;
              rgba[off + 3] = 255;
            }
          }
          const testIndices = composeVictorianPorthole352(rgba, PORTHOLE_SIZE, PORTHOLE_SIZE, { contrast: 20 });
          const stage5ConsoleMark = Math.max(appState.consoleLineSeq, appState.consoleLines.length);
          const upT0 = nowMs();
          const upRes = await transport.uploadGuestbookEntry({
            name: "__SELFTEST__",
            note: "Auto test",
            indices: testIndices,
            ephemeral: true,
          });
          const uploadMs = Math.round(nowMs() - upT0);
          ensureConnected();
          uploadedNum = upRes && isNonNegSafeInt(upRes.num) ? upRes.num : null;
          const uploadedSlot =
            upRes && Number.isInteger(upRes.slot) && upRes.slot >= 0 && upRes.slot < 32
              ? upRes.slot
              : null;
          const foundInRes = Boolean(
            upRes &&
              Array.isArray(upRes.guestbook) &&
              upRes.guestbook.some((e) => e && (e.num === uploadedNum || e.name === "__SELFTEST__"))
          );

          expectedMinRenderCount = maxSeenRenderCount > 0 ? maxSeenRenderCount + 1 : 0;
          const w5 = await waitForRenderComplete({
            consoleMark: stage5ConsoleMark,
            statusPrefix: "Self-test Stage 5/7",
            firstPollDelayMs: 0,
            checkRebootFlag: true,
            requireIdleAfterStart: true,
          });
          const lastDiag5 = w5.probe;
          const renderDone5 = w5.done;
          const rebooted5 = w5.rebooted;
          const fatalConsole5 = w5.fatalConsole;
          const lr5 = lastDiag5?.status?.lastRender;
          const lr5Text = fatalConsole5
            ? `Fatal firmware error on console: ${fatalConsole5}`
            : rebooted5
              ? "Badge rebooted unexpectedly mid-render"
              : (hasRenderProbe && (!lastDiag5 || !lastDiag5.status || w5.consecutiveNulls >= 3))
                ? "Diagnostics probe timed out or returned no status"
                : (formatLastRenderText(lr5) || (renderDone5 ? "render done" : "render wait timed out"));

          let readBackStatus = "SKIP";
          let readBackDetail = "readback=SKIP";
          let metaEditOk = true;
          let metaEditDetail = "";
          if (typeof transport.readBadgePhoto !== "function") {
            readBackStatus = "SKIP";
            readBackDetail = "readback=SKIP(mock)";
            logStep("Stage 5 photo read-back: SKIP (transport.readBadgePhoto unavailable)");
          } else if (uploadedSlot === null) {
            readBackStatus = "FAIL";
            readBackDetail = "readback=FAIL(missing_slot)";
          } else if (!fatalConsole5 && !rebooted5 && renderDone5) {
            const prevCalIndices = appState.einkCalIndices;
            const prevCalSlot = appState.einkCalSlot;
            const prevCalLabel = appState.einkCalSourceLabel;
            const prevCalStatus = $("eink-cal-status")?.textContent || "";
            const hadPrevCachedSlot = Boolean(getCachedBadgePhoto(uploadedSlot));
            try {
              setStatus(`Self-test Stage 5/7: Reading back p_${uploadedSlot}.img via Screen Preview Tuning...`);
              const rbT0 = nowMs();
              const calLoaded = await withTimeout(
                loadEinkCalibrationPhotoFromBadge({
                  slot: uploadedSlot,
                  forceRefresh: true,
                  skipBusyGuard: true,
                  rethrow: true,
                }),
                Math.max(25000, renderTimeoutMs),
                "Badge photo read-back",
                abortSignal
              );
              const rbMs = Math.round(nowMs() - rbT0);
              ensureConnected();
              const calIndices = appState.einkCalIndices;
              const cachedAfter = getCachedBadgePhoto(uploadedSlot);
              if (
                !calLoaded ||
                !calIndices ||
                calIndices.length !== testIndices.length
              ) {
                readBackStatus = "FAIL";
                readBackDetail = `readback=FAIL(calLoaded=${calLoaded},len=${calIndices?.length})`;
              } else if (!cachedAfter) {
                readBackStatus = "FAIL";
                readBackDetail = "readback=FAIL(not_cached)";
              } else {
                let mismatchIdx = -1;
                for (let k = 0; k < testIndices.length; k++) {
                  if ((calIndices[k] & 3) !== (testIndices[k] & 3)) {
                    mismatchIdx = k;
                    break;
                  }
                }
                if (mismatchIdx >= 0) {
                  readBackStatus = "FAIL";
                  readBackDetail = `readback=FAIL(mismatch@${mismatchIdx}:got=${calIndices[mismatchIdx]},exp=${testIndices[mismatchIdx]})`;
                } else {
                  readBackStatus = "PASS";
                  readBackDetail = `readback=PASS(${rbMs}ms,${testIndices.length}px,cal=PASS)`;
                }
              }
              logStep(`Stage 5 calibration & photo read-back p_${uploadedSlot}.img: ${readBackDetail}`);
            } catch (rbErr) {
              if (abortSignal && abortSignal.aborted) throw rbErr;
              readBackStatus = "FAIL";
              readBackDetail = `readback=FAIL(${formatError(rbErr)})`;
              logStep(`Stage 5 calibration & photo read-back p_${uploadedSlot}.img: ${readBackDetail}`);
            } finally {
              if (!hadPrevCachedSlot) forgetCachedBadgePhoto(uploadedSlot);
              appState.einkCalIndices = prevCalIndices;
              appState.einkCalSlot = prevCalSlot;
              appState.einkCalSourceLabel = prevCalLabel;
              if ($("eink-cal-status")) $("eink-cal-status").textContent = prevCalStatus;
              renderEinkCalCanvas();
            }

            if (readBackStatus === "PASS" && uploadedNum !== null) {
              try {
                setStatus(`Self-test Stage 5/7: Verifying metadata-only update (keepPhoto=true) on #${uploadedNum}...`);
                const metaConsoleMark = Math.max(appState.consoleLineSeq, appState.consoleLines.length);
                const metaT0 = nowMs();
                const metaRes = await withTimeout(
                  transport.uploadGuestbookEntry({
                    name: "__SELFTEST__",
                    note: "Meta edit ok",
                    editNum: uploadedNum,
                    keepPhoto: true,
                  }),
                  Math.max(15000, probeTimeoutMs * 3),
                  "Metadata-only guestbook edit",
                  abortSignal
                );
                const metaMs = Math.round(nowMs() - metaT0);
                ensureConnected();
                expectedMinRenderCount = maxSeenRenderCount > 0 ? maxSeenRenderCount + 1 : 0;
                const wMeta = await waitForRenderComplete({
                  consoleMark: metaConsoleMark,
                  statusPrefix: "Self-test Stage 5/7",
                  firstPollDelayMs: 0,
                  checkRebootFlag: true,
                  requireIdleAfterStart: true,
                });
                const metaOk = Boolean(
                  metaRes &&
                    metaRes.ok !== false &&
                    metaRes.slot === uploadedSlot &&
                    !wMeta.fatalConsole &&
                    !wMeta.rebooted &&
                    wMeta.done
                );
                metaEditOk = metaOk;
                metaEditDetail = metaOk
                  ? ` metaEdit=PASS(${metaMs}ms)`
                  : ` metaEdit=FAIL(slot=${metaRes?.slot},done=${wMeta.done}${wMeta.fatalConsole ? `,fatal=${wMeta.fatalConsole}` : ""})`;
                logStep(`Stage 5 metadata-only edit #${uploadedNum}:${metaEditDetail}`);
              } catch (metaErr) {
                if (abortSignal && abortSignal.aborted) throw metaErr;
                metaEditOk = false;
                metaEditDetail = ` metaEdit=FAIL(${formatError(metaErr)})`;
                logStep(`Stage 5 metadata-only edit #${uploadedNum}:${metaEditDetail}`);
              }
            }
          }

          let delOk = false;
          if (uploadedNum !== null) {
            const delRes = await transport.rpc("del_guest", { num: uploadedNum, restoreTotal: 1, skipRender: 1 }, 15000);
            delOk = Boolean(!delRes || delRes.ok !== false);
            if (delRes && Array.isArray(delRes.guestbook)) {
              appState.guestbook = sanitizeGuestbookEntries(delRes.guestbook);
              if (isNonNegSafeInt(delRes.guestbookCount)) appState.guestbookCount = delRes.guestbookCount;
              if (isNonNegSafeInt(delRes.totalVisitors)) appState.totalVisitors = delRes.totalVisitors;
            } else {
              appState.guestbook = prevGuestbook;
              appState.guestbookCount = prevGuestbookCount;
              appState.totalVisitors = prevTotalVisitors;
            }
            renderGuestbookLog();
            updateTelemetryUi();
          }

          const readBackOk = readBackStatus === "PASS" || readBackStatus === "SKIP";
          const stage5Pass = Boolean(
            !fatalConsole5 &&
              !rebooted5 &&
              uploadedNum !== null &&
              (foundInRes || upRes?.ok !== false) &&
              renderDone5 &&
              (!hasRenderProbe || (lr5 && lr5.ok !== false)) &&
              readBackOk &&
              metaEditOk &&
              delOk
          );
          recordCheck(
            "Stage 5: Ephemeral Guestbook",
            stage5Pass ? "PASS" : "FAIL",
            `upload=${uploadMs}ms num=${uploadedNum ?? "n/a"} inList=${foundInRes} ${readBackDetail}${metaEditDetail} cleaned=${delOk}; ${lr5Text}`
          );
        }
      } catch (err) {
        if (abortSignal && abortSignal.aborted) {
          appState.guestbook = prevGuestbook;
          appState.guestbookCount = prevGuestbookCount;
          appState.totalVisitors = prevTotalVisitors;
          renderGuestbookLog();
          updateTelemetryUi();
          throw err;
        }
        if (uploadedNum !== null) {
          await transport.rpc("del_guest", { num: uploadedNum, restoreTotal: 1, skipRender: 1 }, 15000).catch(() => {});
        }
        appState.guestbook = prevGuestbook;
        appState.guestbookCount = prevGuestbookCount;
        appState.totalVisitors = prevTotalVisitors;
        renderGuestbookLog();
        updateTelemetryUi();
        if (uploadedNum === null && /no_free_ephemeral_slot/i.test(formatError(err))) {
          recordCheck("Stage 5: Ephemeral Guestbook", "SKIP", "SKIPPED (all 16 slots full)");
        } else {
          recordCheck("Stage 5: Ephemeral Guestbook", "FAIL", formatError(err));
        }
      }
    }

    // Stage 6/7: Live Gameplay Scenarios (Puffer Tac Toe & Don't Puff!)
    setStatus("Self-test Stage 6/7: Running live Puffer Tac Toe & Don't Puff! scenarios...");
    logStep("Stage 6/7: Live Gameplay Scenarios (Puffer Tac Toe & Don't Puff!)");
    if (
      typeof transport.snapshotBadgeScores !== "function" ||
      typeof transport.restoreBadgeScores !== "function"
    ) {
      recordCheck(
        "Stage 6: Live Gameplay Scenarios",
        "SKIP",
        "SKIPPED (snapshotBadgeScores/restoreBadgeScores unavailable)"
      );
    } else {
      let scoreSnap = null;
      let stage6Err = null;
      let restoreErr = null;
      let stage6Detail = "";
      let stage6Ok = false;
      try {
        ensureConnected();
        const beforeInfo = await transport.rpc("get_state");
        const prevState = beforeInfo && beforeInfo.state && typeof beforeInfo.state === "object" ? beforeInfo.state : {};
        const prevFuguWins = isNonNegSafeInt(prevState.fuguWins) ? prevState.fuguWins : 0;
        const prevHumanWins = isNonNegSafeInt(prevState.humanWins) ? prevState.humanWins : 0;
        const prevDraws = isNonNegSafeInt(prevState.draws) ? prevState.draws : 0;
        const prevBestPearls = isNonNegSafeInt(prevState.bestPearls) ? prevState.bestPearls : 0;
        const prevGbCount = isNonNegSafeInt(beforeInfo?.guestbookCount) ? beforeInfo.guestbookCount : null;
        const prevTotalVis = isNonNegSafeInt(beforeInfo?.totalVisitors) ? beforeInfo.totalVisitors : null;

        scoreSnap = await withTimeout(
          transport.snapshotBadgeScores(),
          15000,
          "Snapshot badge scores",
          abortSignal
        );
        ensureConnected();

        // 6A: Isolated Puffer Tac Toe match (forkWindowRate: 0)
        const simTtt = new TicTacToeGame({ forkWindowRate: 0 });
        await fireLedFx("new_match", { duration: 300 });
        let tttMoves = 0;
        while (simTtt.winner === null && tttMoves < 9) {
          ensureConnected();
          const cellIdx = simTtt.board.findIndex((v) => v === null);
          if (cellIdx < 0) break;
          const afterH = simTtt.playHumanOnly(cellIdx);
          tttMoves += 1;
          if (afterH.winner !== null) {
            const ocH = afterH.winner === "X" ? "human" : "draw";
            await fireLedFx("turn_human", { cell: cellIdx, outcome: ocH });
            break;
          }
          await fireLedFx("turn_human", { cell: cellIdx, outcome: null });
          const afterAi = simTtt.playFuguTurn();
          tttMoves += 1;
          const ocAi = afterAi.winner === "O" ? "fugu" : (afterAi.winner === "DRAW" ? "draw" : null);
          await fireLedFx("turn_fugu", { cell: afterAi.lastMove, outcome: ocAi });
        }
        if (simTtt.winner === null) {
          throw new Error("Simulated TicTacToeGame match did not reach a terminal outcome");
        }
        const tttOutcome = simTtt.winner === "O" ? "fugu" : (simTtt.winner === "X" ? "human" : "draw");
        const tttRec = await transport.rpc("record_score", {
          game: "ttt",
          outcome: tttOutcome,
          num: -1,
        });
        ensureConnected();
        if (!tttRec || tttRec.ok === false) {
          throw new Error("record_score(ttt) returned failure");
        }
        const tttSt = tttRec.state && typeof tttRec.state === "object" ? tttRec.state : {};
        const expFugu = prevFuguWins + (tttOutcome === "fugu" ? 1 : 0);
        const expHuman = prevHumanWins + (tttOutcome === "human" ? 1 : 0);
        const expDraws = prevDraws + (tttOutcome === "draw" ? 1 : 0);
        if (tttSt.fuguWins !== expFugu || tttSt.humanWins !== expHuman || tttSt.draws !== expDraws) {
          throw new Error(
            `TTT tally mismatch: got ${tttSt.fuguWins}-${tttSt.humanWins}-${tttSt.draws}, expected ${expFugu}-${expHuman}-${expDraws}`
          );
        }
        if (tttRec.entry !== null && tttRec.entry !== undefined) {
          throw new Error("record_score(ttt, num:-1) unexpectedly modified a guestbook entry");
        }

        // 6B: Isolated Don't Puff! pearl dive & bank
        const simDp = new DontPuffGame();
        simDp.tap(12);
        await fireLedFx("pearl", { pearls: simDp.pearls, outcome: "safe" });
        for (let step = 0; step < 2 && simDp.status === "playing"; step++) {
          const hint = simDp.getHint();
          if (!hint || !hint.available || hint.cell === null) break;
          simDp.tap(hint.cell);
          if (simDp.status === "playing") {
            await fireLedFx("pearl", { pearls: simDp.pearls, outcome: "safe" });
          }
        }
        if (simDp.status === "playing") {
          simDp.bankPearls("SelfTest");
        }
        const testPearls = simDp.pearls;
        if (testPearls <= 0) {
          throw new Error("Simulated DontPuffGame dive collected 0 pearls");
        }
        await fireLedFx("win_human", { pearls: testPearls, outcome: "banked" });
        const dpRec = await transport.rpc("record_score", {
          game: "dont-puff",
          outcome: "banked",
          pearls: testPearls,
          bestHolder: "SelfTest",
          num: -1,
        });
        ensureConnected();
        if (!dpRec || dpRec.ok === false) {
          throw new Error("record_score(dont-puff) returned failure");
        }
        const dpSt = dpRec.state && typeof dpRec.state === "object" ? dpRec.state : {};
        const expectedBest = Math.max(prevBestPearls, testPearls);
        if (dpSt.bestPearls !== expectedBest) {
          throw new Error(`Don't Puff! bestPearls mismatch: got ${dpSt.bestPearls}, expected ${expectedBest}`);
        }
        if (dpRec.entry !== null && dpRec.entry !== undefined) {
          throw new Error("record_score(dont-puff, num:-1) unexpectedly modified a guestbook entry");
        }

        // 6C: Confirm guestbook / archive counts did not change
        const afterInfo = await transport.rpc("get_state");
        if (prevGbCount !== null && isNonNegSafeInt(afterInfo?.guestbookCount) && afterInfo.guestbookCount !== prevGbCount) {
          throw new Error(`guestbookCount changed during Stage 6 (${prevGbCount} -> ${afterInfo.guestbookCount})`);
        }
        if (prevTotalVis !== null && isNonNegSafeInt(afterInfo?.totalVisitors) && afterInfo.totalVisitors !== prevTotalVis) {
          throw new Error(`totalVisitors changed during Stage 6 (${prevTotalVis} -> ${afterInfo.totalVisitors})`);
        }
        stage6Ok = true;
        stage6Detail = `ttt=${tttOutcome}(${tttMoves}m,tally=${expFugu}-${expHuman}-${expDraws}), dontPuff=${testPearls}p(best=${expectedBest}), gbUnchanged=true`;
      } catch (err) {
        if (abortSignal && abortSignal.aborted) throw err;
        stage6Err = err;
      } finally {
        if (!(abortSignal && abortSignal.aborted) && appState.transport === transport && transport.isConnected()) {
          await fireLedFx("off", { ms: 150 }).catch(() => {});
          await sleepMs(ledSettleMs);
          if (scoreSnap) {
            try {
              await withTimeout(
                transport.restoreBadgeScores(scoreSnap),
                20000,
                "Restore badge scores",
                abortSignal
              );
              const restoredInfo = await transport.rpc("get_state").catch(() => null);
              if (restoredInfo && restoredInfo.state) {
                applyBadgeStatePayload(restoredInfo);
              } else if (scoreSnap.data) {
                applyBadgeStatePayload({ state: scoreSnap.data });
              }
              updateTelemetryUi();
            } catch (rErr) {
              restoreErr = rErr;
            }
          }
        }
      }

      if (stage6Ok && !stage6Err && !restoreErr) {
        recordCheck("Stage 6: Live Gameplay Scenarios", "PASS", `${stage6Detail}, scoresRestored=true`);
      } else {
        const failParts = [];
        if (stage6Err) failParts.push(formatError(stage6Err));
        if (restoreErr) failParts.push(`restoreFailed=${formatError(restoreErr)}`);
        recordCheck("Stage 6: Live Gameplay Scenarios", "FAIL", failParts.join("; ") || "gameplay scenario failed");
      }
    }
    } // end if (!fatal1)

    // Stage 7/7: Warm Leak, Flash Log & Error-Flag Audit
    ensureConnected();
    setStatus("Self-test Stage 7/7: Checking warm RAM/flash deltas, error flags & flash log...");
    logStep("Stage 7/7: Warm Leak, Flash Log & Error-Flag Audit");
    const stage7ConsoleMark = Math.max(appState.consoleLineSeq, appState.consoleLines.length);
    const hasDiagProbe7 = typeof transport.probeDeviceDiagnostics === "function";
    let d7 = hasDiagProbe7
      ? await withTimeout(
          transport.probeDeviceDiagnostics(probeTimeoutMs),
          probeTimeoutMs + 1500,
          "Stage 7 diagnostics probe",
          abortSignal
        ).catch(() => null)
      : null;
    accumulateErrFlags(d7?.errFlags);
    if (d7 && d7.status && d7.status.renderBusy && !fatal1 && !findFatalConsoleError(stage7ConsoleMark)) {
      const w7 = await waitForRenderComplete({
        consoleMark: stage7ConsoleMark,
        initialProbe: d7,
        maxWaitMs: Math.min(3000, renderTimeoutMs),
        firstPollDelayMs: Math.min(300, pollIntervalMs),
      });
      if (w7.probe) {
        if (w7.probe.mem !== undefined || w7.probe.free !== undefined) {
          d7 = w7.probe;
        } else if (hasDiagProbe7) {
          const freshD7 = await withTimeout(
            transport.probeDeviceDiagnostics(probeTimeoutMs),
            probeTimeoutMs + 1500,
            "Stage 7 post-settle diagnostics probe",
            abortSignal
          ).catch(() => null);
          if (freshD7) {
            d7 = freshD7;
            accumulateErrFlags(d7.errFlags);
          } else {
            d7 = { ...d7, hasFugu: w7.probe.hasFugu, status: w7.probe.status, errFlags: w7.probe.errFlags };
          }
        }
      }
    }
    const allErrFlags = Array.from(seenErrFlags);
    if (d7) {
      appState.diagData = allErrFlags.length ? { ...d7, errFlags: allErrFlags } : d7;
      applyProbeMetadata(d7);
      renderDiagnosticsUi();
      updateTelemetryUi();
    }
    await withTimeout(fetchAndStoreDeviceLog(transport), 15000, "Flash log read", abortSignal).catch((logTimeoutErr) => {
      appState.deviceLogStatus = "error";
      appState.deviceLogError = formatError(logTimeoutErr);
      return null;
    });
    const finalMemFree = d7 && d7.mem && typeof d7.mem.free === "number" ? d7.mem.free : null;
    const finalFlashFree = d7 && typeof d7.free === "number" ? d7.free : null;
    const memDelta = baseMemFree !== null && finalMemFree !== null ? finalMemFree - baseMemFree : null;
    const flashDelta = baseFlashFree !== null && finalFlashFree !== null ? finalFlashFree - baseFlashFree : null;
    const lastFault = d7?.status?.lastFault || null;
    const renderStillActive = Boolean(d7 && d7.status && d7.status.renderBusy);
    const probeOk7 = !hasDiagProbe7 || Boolean(d7 && d7.status);
    const fatalConsoleAll = findFatalConsoleError(selfTestConsoleMark);
    const leakOk =
      probeOk7 &&
      !renderStillActive &&
      !lastFault &&
      !fatalConsoleAll &&
      allErrFlags.length === 0 &&
      (memDelta === null || memDelta >= -120) &&
      (flashDelta === null || flashDelta >= -4096);
    recordCheck(
      "Stage 7: Leak & Flash Log Check",
      leakOk ? "PASS" : "FAIL",
      `${probeOk7 ? "" : "probe=failed, "}${renderStillActive ? "renderStillActive=true, " : ""}memDelta=${memDelta === null ? "n/a" : `${memDelta >= 0 ? "+" : ""}${memDelta}`} vars, flashDelta=${flashDelta === null ? "n/a" : `${flashDelta >= 0 ? "+" : ""}${flashDelta}`} B, logStatus=${appState.deviceLogStatus || "unknown"}, errFlags=${allErrFlags.length ? allErrFlags.join(",") : "none"}, lastFault=${lastFault || "none"}${fatalConsoleAll ? `, fatalConsole=${fatalConsoleAll}` : ""}`
    );
  } catch (fatalErr) {
    recordCheck("Self-Test Runner", "FAIL", formatError(fatalErr));
  } finally {
    if (!abortSignal || !abortSignal.aborted) {
      appState.diagBusy = false;
      setTransferUiBusy(appState.gbBusy || appState.installBusy);
    }
  }

  if (abortSignal && abortSignal.aborted) {
    return {
      ok: false,
      error: "aborted",
      passed: 0,
      total: 0,
      skipped: 0,
      checks,
      report: reportLines.join("\n"),
      autoInstalled,
    };
  }

  const passed = checks.filter((c) => c.status === "PASS").length;
  const skipped = checks.filter((c) => c.status === "SKIP").length;
  const failed = checks.filter((c) => c.status === "FAIL").length;
  const executed = checks.length - skipped;
  const summaryHeader = `Self-test summary: ${passed}/${executed} checks passed${skipped ? ` (${skipped} skipped)` : ""}`;
  reportLines.push(summaryHeader);
  appState.selfTestReport = reportLines.join("\n");

  setStatus(
    `Self-test complete: ${passed}/${executed} checks passed${skipped ? ` (${skipped} skipped)` : ""}. Click Copy Diagnostics to share the full timing report.`
  );
  announce(`Device self-test complete: ${passed} of ${executed} checks passed`);
  const result = {
    ok: failed === 0,
    passed,
    total: executed,
    skipped,
    checks,
    report: appState.selfTestReport,
    autoInstalled,
  };
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
    window.dispatchEvent(new CustomEvent("fugu-selftest-complete", { detail: { ...result, summary: summaryHeader } }));
  }
  return result;
}

function wireEvents() {
  window.addEventListener("hashchange", () => {
    const raw = (window.location.hash || "").replace(/^#/, "");
    if (raw === "main-heading") {
      const heading = $("main-heading");
      if (heading) heading.focus();
      return;
    }
    applyRoute(getActiveRouteFromHash(), true);
  });

  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) stopCameraStream();
    });
  }
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", () => {
      stopCameraStream();
    });
  }

  const skipLink = document.querySelector(".skip-link");
  if (skipLink) {
    skipLink.addEventListener("click", (ev) => {
      ev.preventDefault();
      const heading = $("main-heading");
      if (heading) heading.focus();
    });
  }

  $("btn-connect-ble").addEventListener("click", async () => {
    if (appState.transport && appState.transport.isConnected() && appState.transport.getMode?.() === "ble") {
      appState.connectSeq += 1;
      await disconnectActiveTransport();
      renderGuestbookLog();
      announce("Disconnected from badge");
      return;
    }
    await connectPhysical("ble");
  });
  $("btn-connect-serial").addEventListener("click", async () => {
    if (appState.transport && appState.transport.isConnected() && appState.transport.getMode?.() === "serial") {
      appState.connectSeq += 1;
      await disconnectActiveTransport();
      renderGuestbookLog();
      announce("Disconnected from badge");
      return;
    }
    await connectPhysical("serial");
  });

  document.querySelectorAll("[data-screen]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const screen = btn.dataset.screen;
      const stage = btn.dataset.stage !== undefined ? Number(btn.dataset.stage) : 0;
      if (appState.transport && appState.transport.isConnected()) {
        await appState.transport.rpc("set_pose", { screen, stage }).catch(() => {});
        announce(`Badge screen switched to ${btn.textContent}`);
      } else {
        announce("Connect BLE or USB-C Serial to preview screens");
      }
    });
  });

  // Guestbook
  $("btn-mode-camera").addEventListener("click", () => setPortraitMode("camera"));
  $("btn-mode-sticker").addEventListener("click", () => setPortraitMode("sticker"));
  $("btn-start-camera").addEventListener("click", () => {
    if (appState.cameraStream) {
      stopCameraStream();
      $("gb-status").textContent = "Camera turned off.";
    } else {
      startCamera();
    }
  });
  const overlayCameraBtn = $("btn-overlay-camera");
  if (overlayCameraBtn) overlayCameraBtn.addEventListener("click", () => startCamera());
  const camSel = $("gb-camera-select");
  if (camSel) {
    camSel.addEventListener("change", () => {
      saveStoredCameraId(camSel.value);
      if (appState.portraitMode === "camera") {
        startCamera({ deviceId: camSel.value });
      }
    });
  }
  const camMirror = $("gb-camera-mirror");
  if (camMirror) {
    camMirror.checked = appState.cameraMirrored;
    camMirror.addEventListener("change", () => {
      appState.cameraMirrored = Boolean(camMirror.checked);
      applyLiveVideoTransform();
    });
  }
  const videoPlaceholderEl = $("video-placeholder");
  if (videoPlaceholderEl) {
    videoPlaceholderEl.addEventListener("click", (ev) => {
      if (!ev.target || !ev.target.closest("button, a, input, select, textarea, label")) {
        startCamera();
      }
    });
  }
  $("btn-snap-selfie").addEventListener("click", () => {
    if (!appState.cameraStream) {
      appState.portraitPresetIdx += 1;
      appState.photoCaptured = false;
      appState.photoNeedsUpload = false;
      drawSimulatedPreset(appState.portraitPresetIdx);
      $("gb-status").textContent = "Simulated Reef visitor portrait updated (click Turn on Camera or Upload Photo before sending a real photo).";
    } else if (captureLiveVideoToRaw()) {
      appState.cameraFrozen = true;
      appState.photoCaptured = true;
      appState.photoNeedsUpload = true;
      if ($("gb-keep-photo")) $("gb-keep-photo").checked = false;
      $("gb-status").textContent = "Snapshot captured! Camera stays on; click Snap Photo again to retake, or Send to Badge.";
    }
  });
  $("gb-file-input").addEventListener("change", (ev) => {
    const file = ev.target.files && ev.target.files[0];
    if (!file) return;
    appState.cameraFrozen = true;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      appState.cameraFrozen = true;
      appState.photoCaptured = true;
      appState.photoNeedsUpload = true;
      if ($("gb-keep-photo")) $("gb-keep-photo").checked = false;
      const s = Math.min(img.width, img.height);
      const sx = (img.width - s) / 2;
      const sy = (img.height - s) / 2;
      rawCtx.clearRect(0, 0, rawCanvas.width, rawCanvas.height);
      rawCtx.drawImage(img, sx, sy, s, s, 0, 0, rawCanvas.width, rawCanvas.height);
      URL.revokeObjectURL(url);
      appState.cropZoom = 1;
      appState.cropPanX = 0;
      appState.cropPanY = 0;
      syncCropSliderUi();
      renderCroppedRawToPreview();
      $("gb-status").textContent = "Loaded and dithered uploaded photo.";
    };
    img.src = url;
  });

  attachCropGestures($("video-frame"));
  const previewCanvas = $("gb-preview-canvas");
  attachCropGestures(previewCanvas);
  if (previewCanvas) {
    previewCanvas.addEventListener("keydown", (ev) => {
      if (appState.portraitMode !== "camera") return;
      if (ev.key === "+" || ev.key === "=") {
        ev.preventDefault();
        setCropZoom(appState.cropZoom + 0.15);
      } else if (ev.key === "-" || ev.key === "_") {
        ev.preventDefault();
        setCropZoom(appState.cropZoom - 0.15);
      } else if (ev.key === "0") {
        ev.preventDefault();
        setCropZoom(1);
      } else if (
        appState.cropZoom > 1 &&
        (ev.key === "ArrowLeft" || ev.key === "ArrowRight" || ev.key === "ArrowUp" || ev.key === "ArrowDown")
      ) {
        ev.preventDefault();
        if (ev.key === "ArrowLeft") appState.cropPanX = clampCropVal(appState.cropPanX + 0.12, -1, 1);
        if (ev.key === "ArrowRight") appState.cropPanX = clampCropVal(appState.cropPanX - 0.12, -1, 1);
        if (ev.key === "ArrowUp") appState.cropPanY = clampCropVal(appState.cropPanY + 0.12, -1, 1);
        if (ev.key === "ArrowDown") appState.cropPanY = clampCropVal(appState.cropPanY - 0.12, -1, 1);
        uncheckKeepPhotoIfCaptured();
        applyLiveVideoTransform();
        renderCroppedRawToPreview();
      }
    });
  }

  const zoomInput = $("gb-zoom");
  if (zoomInput) {
    zoomInput.addEventListener("input", () => {
      setCropZoom((Number(zoomInput.value) || 100) / 100);
    });
  }
  const resetCropBtn = $("btn-reset-crop");
  if (resetCropBtn) resetCropBtn.addEventListener("click", resetCropAndContrast);
  const brightInput = $("gb-brightness");
  if (brightInput) {
    brightInput.addEventListener("input", () => {
      uncheckKeepPhotoIfCaptured();
      applyCircularPortholeDither();
    });
  }
  const contrastInput = $("gb-contrast");
  if (contrastInput) {
    contrastInput.addEventListener("input", () => {
      uncheckKeepPhotoIfCaptured();
      applyCircularPortholeDither();
    });
  }
  $("gb-note").addEventListener("input", () => {
    $("gb-note-count").textContent = String($("gb-note").value.length);
  });

  const handleLogout = () => {
    const prevProf = appState.activeProfile;
    setActiveProfile(null, null);
    if ($("gb-name") && prevProf && $("gb-name").value.trim() === prevProf.name) {
      $("gb-name").value = "";
      if ($("gb-note")) $("gb-note").value = "";
      if ($("gb-note-count")) $("gb-note-count").textContent = "0";
    }
    if (appState.photoCaptured) {
      if ($("gb-status")) {
        $("gb-status").textContent = "Logged out; your captured photo is still ready to send.";
      }
    } else {
      if (appState.portraitMode === "camera" && !appState.cameraStream) {
        drawSimulatedPreset(appState.portraitPresetIdx);
      }
      if ($("gb-status")) {
        $("gb-status").textContent = "Logged out; next submission signs as a new visitor.";
      }
    }
    announce("Logged out of guestbook profile");
  };
  const logoutBtn = $("btn-profile-logout");
  if (logoutBtn) logoutBtn.addEventListener("click", handleLogout);
  const topLogoutBtn = $("btn-top-logout");
  if (topLogoutBtn) topLogoutBtn.addEventListener("click", handleLogout);
  const goToGuestbookSignIn = () => {
    if (typeof window !== "undefined" && window.location) {
      window.location.hash = "#guestbook";
    }
    applyRoute("guestbook", false);
    $("gb-name")?.focus?.();
  };
  const topSigninBtn = $("btn-top-signin");
  if (topSigninBtn) topSigninBtn.addEventListener("click", goToGuestbookSignIn);
  const topProfileBtn = $("btn-top-profile");
  if (topProfileBtn) topProfileBtn.addEventListener("click", goToGuestbookSignIn);

  const randomPairBtn = $("btn-gb-random-pair");
  if (randomPairBtn) {
    randomPairBtn.addEventListener("click", async () => {
      const transport = appState.transport;
      if (!transport || !transport.isConnected()) {
        $("gb-status").textContent = "Connect BLE or USB-C Serial first to display guests on the badge.";
        return;
      }
      await transport.rpc("show_guest", { random: true }).catch(() => {});
      $("gb-status").textContent = "Displayed 2 random Reef guests on the badge!";
      announce("Displayed 2 random guests on the badge");
    });
  }

  const gbRefreshBtn = $("btn-gb-refresh");
  if (gbRefreshBtn) {
    gbRefreshBtn.addEventListener("click", async () => {
      const transport = appState.transport;
      if (!transport || !transport.isConnected()) {
        if ($("gb-status")) $("gb-status").textContent = "Connect BLE or USB-C Serial first to sync visitors from badge flash.";
        return;
      }
      if (isBadgeBusy(transport)) {
        if ($("gb-status")) $("gb-status").textContent = "Another badge transfer is already in progress.";
        return;
      }
      if ($("gb-status")) $("gb-status").textContent = "Syncing guestbook entries from badge flash...";
      const ok = await syncFromBadge();
      if ($("gb-status")) {
        $("gb-status").textContent = ok
          ? `Synced ${appState.guestbook.length} of ${appState.guestbookCount} guestbook visitor(s) from badge flash.`
          : "Could not read guestbook entries from badge flash; check Diagnostics for details.";
      }
    });
  }

  $("gb-form").addEventListener("submit", handleGuestbookSubmit);
  const gbCopyDiagBtn = $("btn-gb-copy-diag");
  if (gbCopyDiagBtn) {
    gbCopyDiagBtn.addEventListener("click", () => {
      copyDiagnosticsReport($("gb-copy-status"));
    });
  }

  $("btn-gb-more").addEventListener("click", async () => {
    const transport = appState.transport;
    if (!transport || !transport.isConnected() || isBadgeBusy(transport)) return;
    appState.gbBusy = true;
    setTransferUiBusy(true);
    try {
      const res = await transport.rpc("get_guestbook", {
        offset: appState.guestbook.length,
        limit: 24,
      });
      if (appState.transport !== transport) return;
      const incoming = sanitizeGuestbookEntries(res && res.entries);
      const seen = new Set(appState.guestbook.map((e) => e.num));
      for (const item of incoming) {
        if (!seen.has(item.num)) {
          seen.add(item.num);
          appState.guestbook.push(item);
        }
      }
      if (isNonNegSafeInt(res && res.guestbookCount)) appState.guestbookCount = res.guestbookCount;
      if (isNonNegSafeInt(res && res.totalVisitors)) appState.totalVisitors = res.totalVisitors;
      renderGuestbookLog();
      updateTelemetryUi();
    } catch (err) {
      if (appState.transport === transport) {
        $("gb-status").textContent = `Could not load older visitors: ${formatError(err)}`;
      }
    } finally {
      appState.gbBusy = false;
      setTransferUiBusy(appState.installBusy || appState.diagBusy);
    }
  });

  // Tic Tac Toe
  $("btn-ttt-reset").addEventListener("click", () => {
    if (appState.tttAiTimer) {
      clearTimeout(appState.tttAiTimer);
      appState.tttAiTimer = null;
    }
    appState.tttThinking = false;
    appState.tttMatchToken += 1;
    appState.tttGame.reset();
    if (appState.transport && appState.transport.isConnected()) {
      appState.tttSyncedStart = true;
      fireLedFx("new_match");
    } else {
      appState.tttSyncedStart = false;
    }
    renderTicTacToe();
    announce("Started fresh Puffer Tac Toe match");
  });

  // Don't Puff
  $("btn-dp-hint").addEventListener("click", () => {
    const hint = appState.dpGame.getHint();
    if (!hint) return;
    if (hint.cell !== null) {
      appState.dpHintIdx = hint.cell;
      appState.dpHintReason = hint.reason;
    } else {
      appState.dpHintIdx = null;
      appState.dpHintReason = hint.reason;
      $("dp-explanation").textContent = hint.reason;
    }
    renderDontPuff();
  });

  $("btn-dp-flag").addEventListener("click", () => {
    appState.dpFlagMode = !appState.dpFlagMode;
    renderDontPuff();
  });

  $("btn-dp-bank").addEventListener("click", async () => {
    const holder = getActivePlayerName();
    const res = appState.dpGame.bankPearls(holder);
    renderDontPuff();
    if (res.status === "banked") {
      await syncDpResultToBadge("banked", res.pearls);
      announce(`Banked ${res.pearls} pearls`);
    }
  });

  $("btn-dp-reset").addEventListener("click", () => {
    appState.dpGame.reset();
    if (appState.transport && appState.transport.isConnected()) {
      appState.dpSyncedStart = true;
      fireLedFx("new_match");
    } else {
      appState.dpSyncedStart = false;
    }
    appState.dpHintIdx = null;
    appState.dpHintReason = "";
    renderDontPuff();
    announce("Started new Don't Puff dive");
  });

  // Installer & Diagnostics
  $("btn-install-start").addEventListener("click", async () => {
    const statusEl = $("install-status");
    const prog = $("install-progress");
    const errBanner = $("install-error-banner");
    const errDetail = $("install-error-detail");
    const copyStatus = $("install-copy-status");
    if (isBadgeBusy()) {
      statusEl.textContent = "Another badge transfer is already in progress.";
      return;
    }
    const transport = appState.transport;
    if (!transport || !transport.isConnected()) {
      statusEl.textContent = "Connect a badge over BLE or USB-C Serial first before provisioning.";
      return;
    }
    const preserveGuestbook = $("inst-preserve").checked;
    if (!preserveGuestbook) {
      const okErase = await showConfirmDialog({
        title: "Erase Badge Guestbook & Scores?",
        message: "Erase existing guestbook photos and game scores in badge flash before installing?",
        confirmLabel: "Erase & Install",
        cancelLabel: "Cancel",
      });
      if (!okErase) {
        statusEl.textContent = "Install cancelled before erasing flash.";
        return;
      }
    }
    errBanner.hidden = true;
    errDetail.textContent = "";
    copyStatus.textContent = "";
    appState.installBusy = true;
    setTransferUiBusy(true);
    prog.hidden = false;
    prog.value = 0;
    statusEl.textContent = "Building 11-entry FGSP sprite pack and streaming firmware chunks...";
    try {
      const [bootCode, polyfillCode, spritesPackBytes] = await Promise.all([
        fetchBootCode(),
        fetchPolyfillCode(),
        getSpritesPack(),
      ]);
      if (appState.transport !== transport || !transport.isConnected()) {
        throw new Error("Badge disconnected");
      }
      const res = await transport.installBadgeApp({
        bootCode,
        polyfillCode,
        spritesPackBytes,
        preserveGuestbook,
        onProgress(done, total, phase) {
          prog.value = total ? Math.round((done / total) * 100) : 100;
          if (phase) statusEl.textContent = phase;
        },
      });
      if (appState.transport !== transport) {
        statusEl.textContent = "Install aborted: active badge connection changed.";
        return;
      }
      applyProbeMetadata(res.probe);
      appState.hasFugu = true;
      if (res.installedPolyfill) {
        appState.hasBadge = true;
        appState.hasPolyfill = true;
      }
      applyBadgeStatePayload(res.state);
      renderGuestbookLog();
      updateTelemetryUi();
      refreshInstallNotice();
      renderDiagnosticsUi();
      errBanner.hidden = true;
      const extraBoot0 = res.polyfillBytes ? ` + ${res.polyfillBytes} B (.boot0)` : "";
      const spritesPart = res.spritesSkipped
        ? " + fugu_sprites.bin (cached CRC)"
        : ` + ${res.spritesBytes} B (fugu_sprites.bin)`;
      const totalBytes = res.bootBytes + res.spritesBytes + (res.polyfillBytes || 0);
      const totalKb = (totalBytes / 1024).toFixed(1);
      statusEl.textContent =
        `Provisioned! Wrote ${res.bootBytes} B (.bootcde)${extraBoot0}${spritesPart} [${totalKb} KB total]. Drawing Guestbook Idle (~12s e-ink refresh).`;
      announce("Badge installation complete");
    } catch (err) {
      statusEl.textContent = `Install error: ${formatError(err)}`;
      errDetail.textContent = `Badge update did not verify cleanly: ${formatError(err)}`;
      errBanner.hidden = false;
      $("install-diag-details").open = true;
      await refreshLiveDiagnosticsSnapshot(transport);
    } finally {
      appState.installBusy = false;
      setTransferUiBusy(appState.gbBusy || appState.diagBusy);
      setTimeout(() => {
        prog.hidden = true;
      }, 600);
    }
  });

  $("btn-install-copy-diag").addEventListener("click", () => {
    copyDiagnosticsReport($("install-copy-status"));
  });

  $("btn-install-hello").addEventListener("click", async () => {
    const statusEl = $("install-status");
    const transport = appState.transport;
    if (isBadgeBusy(transport)) {
      statusEl.textContent = "Another badge transfer is already in progress.";
      return;
    }
    if (!transport || !transport.isConnected()) {
      statusEl.textContent = "Connect a badge over BLE or USB-C Serial first to test display.";
      return;
    }
    try {
      await transport.runFactoryHelloWorld();
      if (appState.transport !== transport) return;
      statusEl.textContent = "Sent basic 4-color test page to badge (~12s e-ink refresh).";
    } catch (err) {
      if (appState.transport !== transport) return;
      statusEl.textContent = `Display test failed: ${formatError(err)}`;
    }
  });

  $("btn-diag-read").addEventListener("click", async () => {
    const transport = appState.transport;
    const sumEl = $("diag-summary");
    if (!transport || !transport.isConnected()) {
      sumEl.textContent = "Connect a badge over BLE or USB-C Serial first to read diagnostics.";
      return;
    }
    if (isBadgeBusy(transport)) {
      sumEl.textContent = "Transfer in progress; try reading diagnostics when idle.";
      return;
    }
    appState.diagBusy = true;
    setTransferUiBusy(true);
    sumEl.textContent = "Reading RAM/flash diagnostics from badge...";
    try {
      const diag = await transport.probeDeviceDiagnostics();
      if (appState.transport !== transport) return;
      appState.diagData = diag;
      applyProbeMetadata(diag);
      const logRes = await fetchAndStoreDeviceLog(transport, { checkCurrent: true, clearOnError: true });
      if (logRes && Array.isArray(logRes.lines)) {
        for (const line of logRes.lines.slice(-30)) {
          appendConsoleLine(`[flog] ${line}`);
        }
      }
      updateTelemetryUi();
      refreshInstallNotice();
      renderDiagnosticsUi();
      appendConsoleLine(`[diag] ${JSON.stringify({ board: diag.board, fw: diag.fw, free: diag.free, cause: diag.cause, pin: diag.pin, status: diag.status })}`);
      announce("Badge diagnostics updated");
    } catch (err) {
      if (appState.transport !== transport) return;
      sumEl.textContent = `Diagnostics probe failed: ${formatError(err)}`;
    } finally {
      appState.diagBusy = false;
      setTransferUiBusy(appState.gbBusy || appState.installBusy);
    }
  });

  const selfTestBtn = $("btn-diag-selftest");
  if (selfTestBtn) {
    selfTestBtn.addEventListener("click", () => {
      runConnectedSelfTest();
    });
  }

  $("btn-diag-clear").addEventListener("click", () => {
    appState.consoleLines = [];
    appState.browserLogs = [];
    const pre = $("diag-console");
    if (pre) pre.textContent = "";
    const bpre = $("diag-browser-console");
    if (bpre) bpre.textContent = "";
    const status = $("diag-copy-status");
    if (status) status.textContent = "";
  });

  $("btn-diag-copy").addEventListener("click", () => {
    copyDiagnosticsReport($("diag-copy-status"));
  });

  const probeLedsBtn = $("btn-diag-probe-leds");
  if (probeLedsBtn) {
    probeLedsBtn.addEventListener("click", async () => {
      const transport = appState.transport;
      const sumEl = $("diag-summary");
      if (!transport || !transport.isConnected()) {
        if (sumEl) sumEl.textContent = "Connect a badge over BLE or USB-C Serial first to probe LED strip indices.";
        return;
      }
      if (isBadgeBusy(transport)) {
        if (sumEl) sumEl.textContent = "Transfer in progress; try probing LED strip when idle.";
        return;
      }
      const idx = appState.diagProbeIdx % 10;
      appState.diagProbeIdx = (idx + 1) % 10;
      try {
        await transport.rpc("led_fx", { kind: "probe_idx", idx });
        const msg = `Probing physical NeoPixel index ${idx} (0..9) for ~1.8s. Click again for index ${appState.diagProbeIdx}.`;
        if (sumEl) sumEl.textContent = msg;
        appendConsoleLine(`[led_probe] idx=${idx}`);
        announce(`Probing LED index ${idx}`);
      } catch (err) {
        if (sumEl) sumEl.textContent = `LED probe failed: ${formatError(err)}`;
      }
    });
  }

  $("diag-repl-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const input = $("diag-repl-input");
    const expr = String(input?.value || "").trim();
    const transport = appState.transport;
    if (!expr) return;
    if (!transport || !transport.isConnected()) {
      appendConsoleLine("! Connect a badge before sending console commands.");
      return;
    }
    if (isBadgeBusy(transport)) {
      appendConsoleLine("! Busy with flash transfer; wait a moment before sending console commands.");
      return;
    }
    appendConsoleLine(`> ${expr}`);
    input.value = "";
    try {
      await transport.rawWrite(`${expr}\n`);
    } catch (err) {
      appendConsoleLine(`! Write error: ${formatError(err)}`);
    }
  });

  // Diagnostics E-Ink Screen Preview Tuning
  const readEinkTuningFromInputs = () => ({
    enabled: $("eink-sim-toggle") ? Boolean($("eink-sim-toggle").checked) : appState.einkTuning.enabled,
    black: $("eink-color-black")?.value || appState.einkTuning.black,
    white: $("eink-color-white")?.value || appState.einkTuning.white,
    yellow: $("eink-color-yellow")?.value || appState.einkTuning.yellow,
    red: $("eink-color-red")?.value || appState.einkTuning.red,
    contrast: $("eink-contrast") ? Number($("eink-contrast").value) : appState.einkTuning.contrast,
    warmth: $("eink-warmth") ? Number($("eink-warmth").value) : appState.einkTuning.warmth,
  });
  const einkSimToggle = $("eink-sim-toggle");
  if (einkSimToggle) {
    einkSimToggle.addEventListener("change", () => {
      applyEinkPreviewTuningUpdate(readEinkTuningFromInputs());
    });
  }
  for (const id of [
    "eink-color-black",
    "eink-color-white",
    "eink-color-yellow",
    "eink-color-red",
    "eink-contrast",
    "eink-warmth",
  ]) {
    const el = $(id);
    if (el) {
      el.addEventListener("input", () => {
        applyEinkPreviewTuningUpdate(readEinkTuningFromInputs());
      });
    }
  }
  const einkCalSlotSel = $("eink-cal-slot");
  if (einkCalSlotSel) {
    einkCalSlotSel.addEventListener("change", () => {
      const slot = parseInt(einkCalSlotSel.value, 10);
      const cached = getCachedBadgePhoto(slot);
      if (cached) {
        appState.einkCalIndices = cached.indices;
        appState.einkCalSlot = slot;
        appState.einkCalSourceLabel = `p_${slot}.img`;
        renderEinkCalCanvas();
        renderEinkCalCacheList();
        const statusEl = $("eink-cal-status");
        if (statusEl) {
          statusEl.textContent = `Showing remembered 352x352 photo from p_${slot}.img${cached.name ? ` (${cached.name})` : ""}. Click Read Photo from Badge to re-read live flash.`;
        }
      }
    });
  }
  const einkCalLoadBtn = $("eink-cal-load-btn");
  if (einkCalLoadBtn) {
    einkCalLoadBtn.addEventListener("click", () => {
      loadEinkCalibrationPhotoFromBadge({ forceRefresh: true });
    });
  }
  for (const presetBtn of document.querySelectorAll(".preview-size-preset")) {
    presetBtn.addEventListener("click", () => {
      applyPreviewDisplaySize(Number(presetBtn.dataset?.previewSize));
    });
  }
  const einkCalResetBtn = $("eink-cal-reset-btn");
  if (einkCalResetBtn) {
    einkCalResetBtn.addEventListener("click", () => {
      applyEinkPreviewTuningUpdate({ ...DEFAULT_EINK_PREVIEW_PALETTE });
      setRepeatStatus($("eink-cal-status"), "Reset E-Ink preview tuning to defaults.");
    });
  }
  const einkCalCopyBtn = $("eink-cal-copy-btn");
  if (einkCalCopyBtn) {
    einkCalCopyBtn.addEventListener("click", () => {
      copyEinkTuningJson();
    });
  }

  wireMemoryEvents();
}

// -------------------------------------------------------------------------
// Reef Memory (Interactive Badge LED Sequence Game & Simulator Bridge)
// -------------------------------------------------------------------------
const MEMORY_CORNER_POS = Object.freeze(
  Object.fromEntries(
    Object.entries(MEMORY_STAGE_CORNER_COORDS).map(([k, pt]) => [
      k,
      Object.freeze({
        pctX: Number(((pt.x / 800) * 100).toFixed(2)),
        pctY: Number(((pt.y / 480) * 100).toFixed(2)),
        svgX: pt.x,
        svgY: pt.y,
      }),
    ])
  )
);
const MEMORY_MOUTH_POS = Object.freeze({ pctX: 54, pctY: 54 });
const MEMORY_START_DELAY_MS = 1500;
const MEMORY_ROUND_DELAY_MS = 950;

function applyMemoryPaletteToDom() {
  if (typeof document === "undefined") return;
  for (const [corner, col] of Object.entries(MEMORY_CORNER_COLORS)) {
    const btn = $(`mem-corner-${corner}`);
    if (btn && btn.style && typeof btn.style.setProperty === "function") {
      btn.style.setProperty("--orb-color", col.hex);
      btn.style.setProperty("--orb-rgb", col.rgb.join(", "));
    }
  }
  if (typeof document.querySelectorAll === "function") {
    for (const swBtn of document.querySelectorAll(".mem-swipe-btn")) {
      const fromCol = MEMORY_CORNER_COLORS[Number(swBtn.dataset?.swipeFrom)];
      const toCol = MEMORY_CORNER_COLORS[Number(swBtn.dataset?.swipeTo)];
      const dots = typeof swBtn.querySelectorAll === "function" ? swBtn.querySelectorAll(".mem-dot") : [];
      if (fromCol && dots[0]?.style?.setProperty) dots[0].style.setProperty("--dot", fromCol.hex);
      if (toCol && dots[1]?.style?.setProperty) dots[1].style.setProperty("--dot", toCol.hex);
    }
  }
}

function formatMemoryBlockerPhrase(creature) {
  const clean = String(creature || "sea creature").trim();
  const article = /^[aeiou]/i.test(clean) ? "An" : "A";
  return `${article} ${clean}`;
}

function clearMemoryLocalTimers() {
  for (const tid of appState.memLocalPlayTimers) {
    clearTimeout(tid);
  }
  appState.memLocalPlayTimers = [];
}

function cancelMemoryPlayback() {
  appState.memSessionToken += 1;
  appState.memActiveSeqId = null;
  if (appState.memStartDelayTimer) {
    clearTimeout(appState.memStartDelayTimer);
    appState.memStartDelayTimer = null;
  }
  if (appState.memFallbackTimer) {
    clearTimeout(appState.memFallbackTimer);
    appState.memFallbackTimer = null;
  }
  if (appState.memRoundTimer) {
    clearTimeout(appState.memRoundTimer);
    appState.memRoundTimer = null;
  }
  if (appState.memTrailTimer) {
    clearTimeout(appState.memTrailTimer);
    appState.memTrailTimer = null;
  }
  clearMemoryLocalTimers();
}

function setMemoryCornerLit(corner, lit) {
  const btn = $(`mem-corner-${corner}`);
  if (btn && btn.classList) btn.classList.toggle("is-lit", Boolean(lit));
}

function clearMemoryCornerLights() {
  for (const c of [0, 3, 6, 9]) {
    const btn = $(`mem-corner-${c}`);
    if (btn && btn.classList) {
      btn.classList.remove("is-lit");
      btn.classList.remove("is-dragging");
    }
  }
  const trail = $("mem-swipe-trail");
  if (trail && trail.classList) trail.classList.remove("is-visible");
}

function clearMemoryVisualFx() {
  clearMemoryCornerLights();
  const fx = $("mem-fx-layer");
  if (fx) fx.textContent = "";
  const blocker = $("mem-blocker-wrap");
  if (blocker) {
    blocker.hidden = true;
    blocker.textContent = "";
    blocker.classList?.remove("is-blocking");
  }
  const fuguWrap = $("mem-fugu-wrap");
  if (fuguWrap && fuguWrap.classList) {
    fuguWrap.classList.remove("is-nibbling");
    fuguWrap.classList.remove("is-pushed-right");
  }
}

function showMemorySwipeTrail(from, to, durationMs = 420) {
  const pA = MEMORY_CORNER_POS[from];
  const pB = MEMORY_CORNER_POS[to];
  const cA = MEMORY_CORNER_COLORS[from];
  const cB = MEMORY_CORNER_COLORS[to];
  const trail = $("mem-swipe-trail");
  const grad = $("mem-swipe-grad");
  const stopA = $("mem-grad-start");
  const stopB = $("mem-grad-end");
  if (!pA || !pB || !cA || !cB || !trail) return;
  trail.setAttribute?.("x1", String(pA.svgX));
  trail.setAttribute?.("y1", String(pA.svgY));
  trail.setAttribute?.("x2", String(pB.svgX));
  trail.setAttribute?.("y2", String(pB.svgY));
  if (grad) {
    grad.setAttribute?.("x1", String(pA.svgX));
    grad.setAttribute?.("y1", String(pA.svgY));
    grad.setAttribute?.("x2", String(pB.svgX));
    grad.setAttribute?.("y2", String(pB.svgY));
  }
  if (stopA) stopA.setAttribute?.("stop-color", cA.hex);
  if (stopB) stopB.setAttribute?.("stop-color", cB.hex);
  trail.classList?.add("is-visible");
  if (appState.memTrailTimer) {
    clearTimeout(appState.memTrailTimer);
    appState.memTrailTimer = null;
  }
  if (durationMs > 0) {
    appState.memTrailTimer = setTimeout(() => {
      appState.memTrailTimer = null;
      trail.classList?.remove("is-visible");
    }, durationMs);
  }
}

const MEMORY_INVALID_SWIPE_MSG =
  "Swipes only follow the left edge between neighboring corners, never across the open side. Try again!";

function isMemoryBadgeActive(transport = appState.transport) {
  return Boolean(transport && transport.isConnected() && !isBadgeBusy(transport));
}

function updateMemoryConnectionUi(isConn = Boolean(appState.transport && appState.transport.isConnected())) {
  const note = $("mem-mode-note");
  if (note) {
    note.textContent = isConn
      ? "Connected to badge: watch the physical LEDs on the badge (the web stage stays dark while the badge flashes)."
      : "Standalone preview mode: no badge connected, so the pattern flashes on this stage. Connect a badge above to watch the physical badge LEDs instead.";
  }
}

function updateMemoryLookOverlay(visible, subtitle = "Watch the LEDs blink...") {
  const overlay = $("mem-look-overlay");
  if (overlay) overlay.hidden = !visible;
  const sub = $("mem-look-sub");
  if (sub && subtitle) sub.textContent = subtitle;
}

function renderMemoryUi() {
  const snap = appState.memGame.getSnapshot();
  const rawConn = Boolean(appState.transport && appState.transport.isConnected());
  const isConn = isMemoryBadgeActive();
  const chip = $("mem-score-chip");
  if (chip) chip.textContent = `Round ${snap.round} * Best ${snap.bestScore}`;

  const startBtn = $("btn-mem-start");
  if (startBtn) {
    startBtn.textContent =
      snap.status === "missed" ? "Play Again" : (snap.status === "idle" ? "Start Game" : "Restart Game");
  }

  const stage = $("mem-stage");
  if (stage && stage.dataset) {
    if (snap.status === "showing") {
      stage.dataset.phase = isConn ? "watching-badge" : "watching-local";
    } else {
      stage.dataset.phase = snap.status;
    }
  }
  updateMemoryLookOverlay(
    snap.status === "showing" && isConn,
    appState.memStartDelayTimer ? "Get ready..." : "Watch the LEDs blink..."
  );

  const inputOpen = snap.status === "awaiting_input";
  if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
    for (const btn of document.querySelectorAll(".mem-swipe-btn")) {
      btn.disabled = !inputOpen;
    }
    for (const cBtn of document.querySelectorAll(".mem-corner-btn")) {
      cBtn.setAttribute?.("aria-disabled", inputOpen ? "false" : "true");
    }
  }

  const statusEl = $("mem-status");
  if (statusEl) {
    if (snap.status === "idle") {
      statusEl.textContent = "Press Start Game when ready! Watch the badge LEDs, then repeat the pattern below.";
    } else if (snap.status === "showing") {
      statusEl.textContent = isConn
        ? `Round ${snap.round}: Watch the badge LEDs blink (${snap.sequenceLength} move${snap.sequenceLength === 1 ? "" : "s"})...`
        : `Round ${snap.round}: Watch the glowing reef lights (${snap.sequenceLength} move${snap.sequenceLength === 1 ? "" : "s"})...`;
    } else if (snap.status === "awaiting_input") {
      statusEl.textContent = `Your turn! Replicate move ${snap.stepIndex + 1} of ${snap.sequenceLength} (tap a glowing corner or swipe along the left edge).`;
    } else if (snap.status === "round_clear") {
      statusEl.textContent = `Round ${snap.round} clear! Fugu ate every glowing bite. Preparing round ${snap.round + 1}...`;
    } else if (snap.status === "missed" && snap.lastMiss) {
      statusEl.textContent = `${formatMemoryBlockerPhrase(snap.lastMiss.creature)} blocked Fugu on round ${snap.round}. Final score: ${snap.score}. Press Play Again to retry!`;
    }
  }
  updateMemoryConnectionUi(rawConn);
}

function animateMemoryEat(move) {
  const stage = $("mem-stage");
  const fx = $("mem-fx-layer");
  if (!stage || !fx || typeof document === "undefined" || typeof document.createElement !== "function") return;
  const pFrom = MEMORY_CORNER_POS[move.from];
  const pTo = MEMORY_CORNER_POS[move.to];
  const cFrom = MEMORY_CORNER_COLORS[move.from];
  const cTo = MEMORY_CORNER_COLORS[move.to];
  if (!pFrom || !pTo || !cFrom || !cTo) return;

  const isSwipe = move.type === "swipe" && move.from !== move.to;
  if (isSwipe) {
    showMemorySwipeTrail(move.from, move.to, 420);
  }
  setMemoryCornerLit(move.to, true);
  setTimeout(() => setMemoryCornerLit(move.to, false), 260);

  const stageW = stage.clientWidth || 800;
  const stageH = stage.clientHeight || 480;
  const startPctX = isSwipe ? (pFrom.pctX + pTo.pctX) / 2 : pFrom.pctX;
  const startPctY = isSwipe ? (pFrom.pctY + pTo.pctY) / 2 : pFrom.pctY;
  const dx = ((MEMORY_MOUTH_POS.pctX - startPctX) / 100) * stageW;
  const dy = ((MEMORY_MOUTH_POS.pctY - startPctY) / 100) * stageH;

  const orb = document.createElement("span");
  orb.className = "mem-food-orb is-eating";
  orb.style?.setProperty("--from-x", `${startPctX}%`);
  orb.style?.setProperty("--from-y", `${startPctY}%`);
  orb.style?.setProperty("--dx", `${Math.round(dx)}px`);
  orb.style?.setProperty("--dy", `${Math.round(dy)}px`);
  orb.style?.setProperty("--orb-a", cFrom.hex);
  orb.style?.setProperty("--orb-b", cTo.hex);
  fx.appendChild(orb);
  setTimeout(() => {
    orb.remove?.();
  }, 600);

  const fuguWrap = $("mem-fugu-wrap");
  if (fuguWrap && fuguWrap.classList) {
    fuguWrap.classList.remove("is-nibbling");
    void fuguWrap.offsetWidth;
    fuguWrap.classList.add("is-nibbling");
  }
}

function animateMemoryMiss(expectedOrActual, missColor, missCreature) {
  const stage = $("mem-stage");
  const fx = $("mem-fx-layer");
  const blocker = $("mem-blocker-wrap");
  const fuguWrap = $("mem-fugu-wrap");
  const cornerIdx = expectedOrActual && MEMORY_CORNER_POS[expectedOrActual.from] ? expectedOrActual.from : 3;
  const pStart = MEMORY_CORNER_POS[cornerIdx];
  const cFood = MEMORY_CORNER_COLORS[cornerIdx] || MEMORY_CORNER_COLORS[0];

  if (stage && fx && pStart && typeof document !== "undefined" && typeof document.createElement === "function") {
    const stageW = stage.clientWidth || 800;
    const orb = document.createElement("span");
    orb.className = "mem-food-orb is-missed-drift";
    orb.style?.setProperty("--from-x", `${pStart.pctX}%`);
    orb.style?.setProperty("--from-y", `${pStart.pctY}%`);
    orb.style?.setProperty("--dx", `${Math.round(stageW * 1.08)}px`);
    orb.style?.setProperty("--dy", "-28px");
    orb.style?.setProperty("--orb-a", cFood.hex);
    orb.style?.setProperty("--orb-b", cFood.hex);
    fx.appendChild(orb);
    setTimeout(() => orb.remove?.(), 1050);
  }

  if (blocker) {
    blocker.innerHTML = getMemoryBlockerSvg(missCreature, missColor.hex);
    blocker.style?.setProperty("--blocker-glow", missColor.hex);
    blocker.hidden = false;
    blocker.classList?.remove("is-blocking");
    void blocker.offsetWidth;
    blocker.classList?.add("is-blocking");
  }
  if (fuguWrap && fuguWrap.classList) {
    fuguWrap.classList.remove("is-nibbling");
    fuguWrap.classList.remove("is-pushed-right");
    void fuguWrap.offsetWidth;
    fuguWrap.classList.add("is-pushed-right");
  }
}

function finishMemoryPlayback(token) {
  if (token !== appState.memSessionToken) return;
  clearMemoryCornerLights();
  if (appState.memFallbackTimer) {
    clearTimeout(appState.memFallbackTimer);
    appState.memFallbackTimer = null;
  }
  appState.memActiveSeqId = null;
  appState.memGame.markReadyForInput();
  renderMemoryUi();
  announce("Your turn! Replicate the sequence.");
}

function handleMemoryBadgeDone(seq) {
  if (appState.memActiveSeqId === null || Number(seq) !== appState.memActiveSeqId) return;
  finishMemoryPlayback(appState.memSessionToken);
}

function playMemoryRound(token, { startDelayMs = 0, sendSwimPose = false } = {}) {
  if (token !== appState.memSessionToken) return;
  clearMemoryLocalTimers();
  clearMemoryCornerLights();
  if (appState.memStartDelayTimer) {
    clearTimeout(appState.memStartDelayTimer);
    appState.memStartDelayTimer = null;
  }
  if (appState.memFallbackTimer) {
    clearTimeout(appState.memFallbackTimer);
    appState.memFallbackTimer = null;
  }

  const encoded = appState.memGame.encodeForBadge();
  const snap = appState.memGame.getSnapshot();
  const transport = appState.transport;
  const isConn = isMemoryBadgeActive(transport);
  const delayMs = Math.max(0, Number(startDelayMs) || 0);

  if (isConn) {
    // Connected badge mode: keep web app quiet while badge LEDs flash!
    // Fire swim e-ink pose non-blocking on round 1 using compact single-write RPC (<= 100 B).
    if (sendSwimPose) {
      transport
        .rpc("set_pose", { screen: "swim", keepLeds: 1, ifChanged: 1 }, 2500, {
          compact: Boolean(appState.hasFugu),
        })
        .catch(() => {});
    }
    const dispatchSeq = () => {
      if (token !== appState.memSessionToken || appState.transport !== transport || !isMemoryBadgeActive(transport)) {
        if (token === appState.memSessionToken && appState.memGame.status === "showing") {
          cancelMemoryPlayback();
          appState.memGame.reset();
          renderMemoryUi();
        }
        return;
      }
      renderMemoryUi();
      const seqId = ++appState.memSeqId;
      appState.memActiveSeqId = seqId;
      // Send compact non-coalescing FUGU.fx("mem_seq", ...) so transient cues cannot overwrite it.
      void fireLedFx("mem_seq", { s: encoded.s, seq: seqId }, { coalesce: false });
      const fallbackMs = encoded.durationMs + 500;
      appState.memFallbackTimer = setTimeout(() => {
        appState.memFallbackTimer = null;
        handleMemoryBadgeDone(seqId);
      }, fallbackMs);
    };
    if (delayMs > 0) {
      appState.memStartDelayTimer = setTimeout(() => {
        appState.memStartDelayTimer = null;
        dispatchSeq();
      }, delayMs);
      renderMemoryUi();
    } else {
      dispatchSeq();
    }
    return;
  }

  renderMemoryUi();

  // Disconnected standalone preview mode: animate on web stage (500ms tap / 750ms swipe + 500ms OFF).
  let cursor = delayMs;
  snap.sequence.forEach((step) => {
    const isSwipe = step.type === "swipe" && step.from !== step.to;
    const onMs = isSwipe ? MEMORY_SWIPE_STEP_MS : MEMORY_STEP_MS;
    const startAt = cursor;
    cursor += onMs + MEMORY_GAP_MS;
    const tOn = setTimeout(() => {
      if (token !== appState.memSessionToken) return;
      clearMemoryCornerLights();
      if (isSwipe) {
        setMemoryCornerLit(step.from, true);
        setMemoryCornerLit(step.to, true);
        showMemorySwipeTrail(step.from, step.to, onMs);
      } else {
        setMemoryCornerLit(step.from, true);
      }
    }, startAt);
    const tOff = setTimeout(() => {
      if (token !== appState.memSessionToken) return;
      clearMemoryCornerLights();
    }, startAt + onMs);
    appState.memLocalPlayTimers.push(tOn, tOff);
  });
  const tDone = setTimeout(() => {
    if (token !== appState.memSessionToken) return;
    finishMemoryPlayback(token);
  }, cursor);
  appState.memLocalPlayTimers.push(tDone);
}

function startMemoryGame() {
  cancelMemoryPlayback();
  clearMemoryVisualFx();
  const token = appState.memSessionToken;
  appState.memGame.start();
  announce(
    isMemoryBadgeActive()
      ? "Reef Memory started. Look at the badge!"
      : "Reef Memory started. Watch the glowing reef lights."
  );
  playMemoryRound(token, { startDelayMs: MEMORY_START_DELAY_MS, sendSwimPose: true });
}

function handleMemoryInput(move) {
  if (appState.memGame.status !== "awaiting_input") return null;
  const res = appState.memGame.submitInput(move);
  if (!res.accepted) {
    if (res.result === "invalid" && $("mem-status")) {
      $("mem-status").textContent = MEMORY_INVALID_SWIPE_MSG;
    }
    return res;
  }
  const token = appState.memSessionToken;
  if (res.result === "step_ok" || res.result === "round_clear") {
    animateMemoryEat(res.move);
    fireLedFx("mem_tap", { s: encodeMemoryStep(res.move) });
    renderMemoryUi();
    if (res.result === "round_clear") {
      announce(`Round ${res.snapshot.round} complete!`);
      appState.memRoundTimer = setTimeout(() => {
        appState.memRoundTimer = null;
        if (token !== appState.memSessionToken) return;
        appState.memGame.nextRound();
        void playMemoryRound(token, { startDelayMs: MEMORY_ROUND_DELAY_MS });
      }, 850);
    }
    return res;
  }
  if (res.result === "miss") {
    animateMemoryMiss(res.expected || res.actual, res.missColor, res.missCreature);
    const [r, g, b] = res.missColor.rgb;
    fireLedFx("mem_err", { r, g, b });
    renderMemoryUi();
    announce(`${formatMemoryBlockerPhrase(res.missCreature)} blocked Fugu on round ${res.snapshot.round}. Score ${res.snapshot.score}.`);
    return res;
  }
  return res;
}

function resolveDirectionalSwipeTarget(fromCorner, dx, dy) {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  const horizontal = absX >= absY;
  if (fromCorner === 0) return horizontal && dx < 0 ? 3 : null;
  if (fromCorner === 3) return horizontal ? (dx > 0 ? 0 : null) : (dy < 0 ? 6 : null);
  if (fromCorner === 6) return horizontal ? (dx > 0 ? 9 : null) : (dy > 0 ? 3 : null);
  if (fromCorner === 9) return horizontal && dx < 0 ? 6 : null;
  return null;
}

function wireMemoryEvents() {
  applyMemoryPaletteToDom();
  const startBtn = $("btn-mem-start");
  if (startBtn) {
    startBtn.addEventListener("click", () => startMemoryGame());
  }

  if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
    for (const btn of document.querySelectorAll(".mem-swipe-btn")) {
      btn.addEventListener("click", () => {
        const from = Number(btn.dataset?.swipeFrom);
        const to = Number(btn.dataset?.swipeTo);
        handleMemoryInput({ type: "swipe", from, to });
      });
    }
    for (const cBtn of document.querySelectorAll(".mem-corner-btn")) {
      cBtn.addEventListener("click", (ev) => {
        // Keyboard Enter/Space activation (ev.detail === 0); pointer gestures handle mouse/touch.
        if (ev.detail === 0) {
          const c = Number(cBtn.dataset?.corner);
          handleMemoryInput({ type: "tap", from: c, to: c });
        }
      });
    }
  }

  const stage = $("mem-stage");
  if (!stage) return;
  let drag = null;
  const SWIPE_MIN_PX = 36;

  const findStageCornerAtClient = (clientX, clientY) => {
    if (typeof stage.getBoundingClientRect !== "function") return null;
    const rect = stage.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    const sx = ((clientX - rect.left) / rect.width) * 800;
    const sy = ((clientY - rect.top) / rect.height) * 480;
    return findNearestMemoryCorner(sx, sy);
  };

  const findCornerUnderPoint = (clientX, clientY) => {
    if (typeof document !== "undefined" && typeof document.elementFromPoint === "function") {
      const hit = document.elementFromPoint(clientX, clientY);
      const cornerEl = hit?.closest?.(".mem-corner-btn");
      if (cornerEl) {
        const val = Number(cornerEl.dataset?.corner);
        if (Number.isInteger(val)) return val;
      }
    }
    return findStageCornerAtClient(clientX, clientY);
  };

  stage.addEventListener("pointerdown", (ev) => {
    if (appState.memGame.status !== "awaiting_input") return;
    if (ev.pointerType === "mouse" && ev.button !== 0) return;
    const cornerEl = ev.target?.closest?.(".mem-corner-btn");
    let from = cornerEl ? Number(cornerEl.dataset?.corner) : NaN;
    if (!Number.isInteger(from)) {
      const snapped = findStageCornerAtClient(ev.clientX, ev.clientY);
      if (snapped === null) return;
      from = snapped;
    }
    drag = {
      pointerId: ev.pointerId,
      from,
      startX: ev.clientX,
      startY: ev.clientY,
      previewTo: null,
    };
    const activeBtn = $(`mem-corner-${from}`);
    activeBtn?.classList?.add("is-dragging");
    if (typeof stage.setPointerCapture === "function") {
      try { stage.setPointerCapture(ev.pointerId); } catch {}
    }
  });

  stage.addEventListener("pointermove", (ev) => {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    const dx = ev.clientX - drag.startX;
    const dy = ev.clientY - drag.startY;
    const dist = Math.hypot(dx, dy);
    let target = null;
    if (dist >= SWIPE_MIN_PX) {
      const over = findCornerUnderPoint(ev.clientX, ev.clientY);
      if (over !== null && over !== drag.from && isValidMemorySwipe(drag.from, over)) {
        target = over;
      } else {
        target = resolveDirectionalSwipeTarget(drag.from, dx, dy);
      }
    }
    if (target !== drag.previewTo) {
      if (drag.previewTo !== null) setMemoryCornerLit(drag.previewTo, false);
      drag.previewTo = target;
      if (target !== null) {
        setMemoryCornerLit(target, true);
        showMemorySwipeTrail(drag.from, target, 0);
      } else {
        $("mem-swipe-trail")?.classList?.remove("is-visible");
      }
    }
  });

  const finishDrag = (ev, cancelled) => {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    const active = drag;
    drag = null;
    clearMemoryCornerLights();
    if (cancelled) return;
    const dx = ev.clientX - active.startX;
    const dy = ev.clientY - active.startY;
    const dist = Math.hypot(dx, dy);
    if (dist >= SWIPE_MIN_PX) {
      const over = findCornerUnderPoint(ev.clientX, ev.clientY);
      if (over !== null && over !== active.from) {
        handleMemoryInput({ type: "swipe", from: active.from, to: over });
        return;
      }
      const target = resolveDirectionalSwipeTarget(active.from, dx, dy);
      if (target !== null) {
        handleMemoryInput({ type: "swipe", from: active.from, to: target });
      } else if ($("mem-status")) {
        $("mem-status").textContent = MEMORY_INVALID_SWIPE_MSG;
      }
      return;
    }
    handleMemoryInput({ type: "tap", from: active.from, to: active.from });
  };

  stage.addEventListener("pointerup", (ev) => finishDrag(ev, false));
  stage.addEventListener("pointercancel", (ev) => finishDrag(ev, true));
}

function isEmbeddedSimulatorMode() {
  try {
    const search =
      typeof window !== "undefined" && window.location && typeof window.location.search === "string"
        ? window.location.search
        : "";
    if (!search) return false;
    const params = new URLSearchParams(search);
    return params.get("sim") === "1" && Boolean(window.parent && window.parent !== window);
  } catch {
    return false;
  }
}

function initEmbeddedSimulatorBridge() {
  if (!isEmbeddedSimulatorMode()) return null;
  const origin =
    typeof window !== "undefined" && window.location && typeof window.location.origin === "string"
      ? window.location.origin
      : "";
  if (!origin || origin === "null") return null;

  appState.memEmbeddedSim = true;
  document.body?.classList?.add("sim-embedded");

  let activeConn = null;
  let syncTimer = null;

  const makeBridgeConnection = () => {
    const listeners = { data: new Set(), close: new Set() };
    const conn = {
      isOpen: true,
      on(ev, fn) {
        if (listeners[ev]) listeners[ev].add(fn);
      },
      off(ev, fn) {
        if (listeners[ev]) listeners[ev].delete(fn);
      },
      _emitData(payload) {
        if (!conn.isOpen) return;
        for (const fn of listeners.data) fn(payload);
      },
      write(data, cb) {
        if (conn === activeConn && conn.isOpen) {
          try {
            window.parent.postMessage({ type: "fugu-sim-tx", payload: String(data) }, origin);
          } catch {
            // Ignore postMessage failure if parent closed.
          }
        }
        if (cb) cb();
        return Promise.resolve();
      },
      close() {
        if (!conn.isOpen) return;
        conn.isOpen = false;
        const wasActive = conn === activeConn;
        if (wasActive) {
          activeConn = null;
          try {
            window.parent.postMessage({ type: "fugu-sim-detach" }, origin);
          } catch {
            // Ignore postMessage failure on teardown.
          }
        }
        for (const fn of listeners.close) fn();
        listeners.data.clear();
        listeners.close.clear();
      },
    };
    return conn;
  };

  const onParentMessage = (ev) => {
    if (ev.origin !== origin || ev.origin === "null" || ev.source !== window.parent) return;
    const data = ev.data;
    if (!data || typeof data !== "object") return;
    if (data.type === "fugu-sim-rx" && typeof data.payload === "string") {
      activeConn?._emitData(data.payload);
      return;
    }
    if (data.type === "fugu-sim-attached") {
      const nextConn = makeBridgeConnection();
      activeConn = nextConn;
      const transport = createBadgeTransport({ customConnection: nextConn });
      attachTransport(transport, "Simulator Bridge");
      if (syncTimer) clearTimeout(syncTimer);
      syncTimer = setTimeout(() => {
        syncTimer = null;
        if (appState.transport === transport && transport.isConnected()) {
          syncFromBadge().catch(() => {});
        }
      }, 180);
    }
  };

  const winRef = window;
  winRef.addEventListener("message", onParentMessage);
  try {
    winRef.parent.postMessage({ type: "fugu-sim-ready" }, origin);
  } catch {
    // Ignore if parent frame is unavailable.
  }

  const handle = {
    get connection() {
      return activeConn;
    },
    destroy() {
      if (syncTimer) {
        clearTimeout(syncTimer);
        syncTimer = null;
      }
      winRef?.removeEventListener?.("message", onParentMessage);
      activeConn?.close();
    },
  };
  appState.memSimBridge = handle;
  return handle;
}

function initIconsAndStickers() {
  $("header-fugu-icon").innerHTML = getFuguSvg("cruising", { noBubbles: true });
  $("hub-fugu-stage").innerHTML = getFuguSvg("cruising", {});
  $("ttt-fugu-avatar").innerHTML = getFuguSvg("champion", {});
  $("dp-fugu-avatar").innerHTML = getFuguSvg("professor", { flipX: true });
  if ($("mem-fugu-avatar")) {
    $("mem-fugu-avatar").innerHTML = getFuguSvg("cruising", { noBubbles: true });
  }
  applyMemoryPaletteToDom();

  const stickerGrid = $("sticker-grid");
  for (const st of REEF_STICKERS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-secondary sticker-btn";
    btn.dataset.sticker = st.id;
    btn.setAttribute("aria-pressed", st.id === appState.selectedSticker ? "true" : "false");

    const mini = document.createElement("canvas");
    mini.width = 56;
    mini.height = 56;
    const mCtx = mini.getContext("2d");
    if (mCtx && typeof mCtx.beginPath === "function") {
      drawReefSticker(mCtx, st.id, 56, 56);
    }
    btn.appendChild(mini);

    const span = document.createElement("span");
    span.textContent = st.label;
    btn.appendChild(span);

    btn.addEventListener("click", () => {
      appState.selectedSticker = st.id;
      for (const b of stickerGrid.querySelectorAll(".sticker-btn")) {
        b.setAttribute("aria-pressed", b.dataset.sticker === st.id ? "true" : "false");
      }
      drawActiveStickerPreview();
    });
    stickerGrid.appendChild(btn);
  }
}

async function init() {
  window.__FUGU_APP__ = appState;
  installBrowserConsoleMonitor();
  clearStoredProfile();
  appState.activeProfile = null;
  appState.editingEntry = null;
  appState.activeProfilePhoto = null;
  appState.activeProfileCanvas = null;
  loadBadgePhotoCacheFromStorage();
  updateProfileUi();
  if (typeof navigator !== "undefined" && !("bluetooth" in navigator)) {
    if ($("ios-ble-banner")) $("ios-ble-banner").hidden = false;
  }
  appState.photoCacheReadyPromise = loadBadgePhotoCacheFromDb().catch(() => 0);
  renderTopSessionAvatar();
  renderGuestbookLog();
  renderTicTacToe();
  renderDontPuff();
  renderMemoryUi();
  syncEinkTuningControlsUi();
  syncEinkCalSlotOptions();
  renderEinkCalCacheList();
  applyPreviewDisplaySize(loadStoredPreviewDisplaySize());
  renderEinkCalCanvas();
  updateTelemetryUi();
  wireEvents();
  initEmbeddedSimulatorBridge();
  applyRoute(getActiveRouteFromHash(), false);

  try {
    await Promise.all([
      loadFuguSprite("cruising", { noBubbles: true }),
      loadFuguSprite("puffed", {}),
    ]);
  } catch {
    // Non-fatal if image decode unavailable during unit import.
  }
  initIconsAndStickers();
  drawSimulatedPreset(0);
  refreshCameraDevices().catch(() => {});
  return appState.photoCacheReadyPromise;
}

if (typeof document !== "undefined" && !globalThis.__FUGU_SKIP_AUTO_INIT__) {
  installBrowserConsoleMonitor();
  init();
}

async function fetchAndStoreDeviceLog(transport, { checkCurrent = false, clearOnError = false } = {}) {
  if (!transport || typeof transport.fetchDeviceLog !== "function") return null;
  if (checkCurrent && appState.transport !== transport) return null;
  try {
    const logRes = await transport.fetchDeviceLog();
    if (checkCurrent && appState.transport !== transport) return null;
    if (logRes) {
      appState.deviceLogText = logRes.text || "";
      appState.deviceLogStatus =
        logRes.logStatus ||
        (appState.deviceLogText.trim() || (Array.isArray(logRes.lines) && logRes.lines.length) ? "ok" : "empty");
      appState.deviceLogError = logRes.error ? String(logRes.error) : "";
    }
    return logRes || null;
  } catch (logErr) {
    if (checkCurrent && appState.transport !== transport) return null;
    if (clearOnError) appState.deviceLogText = "";
    appState.deviceLogStatus = "error";
    appState.deviceLogError = formatError(logErr);
    return { ok: false, error: appState.deviceLogError };
  }
}

export {
  BADGE_PHOTO_CACHE_MAX,
  BADGE_PHOTO_IDB_NAME,
  BADGE_PHOTO_IDB_STORE,
  appState,
  appendConsoleLine,
  applyCircularPortholeDither,
  applyEinkPreviewTuningUpdate,
  applyLiveVideoTransform,
  applyPreviewDisplaySize,
  applyRoute,
  buildCalibrationSwatchIndices,
  buildDiagnosticsPayload,
  cancelMemoryPlayback,
  captureLiveVideoToRaw,
  clearStoredProfile,
  connectPhysical,
  copyDiagnosticsReport,
  copyEinkTuningJson,
  createNauticalBuoySvg,
  deleteBadgePhotoFromDb,
  disconnectActiveTransport,
  findFatalConsoleError,
  fireLedFx,
  forgetCachedBadgePhoto,
  formatError,
  getCachedBadgePhoto,
  handleDpCellClick,
  handleGuestbookSubmit,
  handleMemoryBadgeDone,
  handleMemoryInput,
  handleTttMove,
  init,
  initEmbeddedSimulatorBridge,
  installBrowserConsoleMonitor,
  legacyCopyText,
  listCachedBadgePhotos,
  loadBadgePhotoCacheFromDb,
  loadBadgePhotoCacheFromStorage,
  loadEinkCalibrationPhotoFromBadge,
  loadGuestbookEntryPhoto,
  loadStoredPreviewDisplaySize,
  loginGuestbookEntry,
  openBadgePhotoDb,
  previewSmoothRadiusForSize,
  putBadgePhotoInDb,
  refreshLiveDiagnosticsSnapshot,
  rememberBadgePhoto,
  renderDiagnosticsUi,
  renderDontPuff,
  renderEinkCalCacheList,
  renderEinkCalCanvas,
  renderGuestbookLog,
  renderGuestbookPreviewFromLatestIndices,
  renderMemoryUi,
  renderTicTacToe,
  renderTopSessionAvatar,
  runConnectedSelfTest,
  setActiveProfile,
  setActiveProfilePhoto,
  setPortraitMode,
  setTransferUiBusy,
  showChoiceDialog,
  startCamera,
  startMemoryGame,
  stopCameraStream,
  syncEinkCalSlotOptions,
  syncEinkTuningControlsUi,
  syncFromBadge,
  syncGameScoreToBadge,
  updateProfileUi,
  wireEvents,
  withTimeout,
};
