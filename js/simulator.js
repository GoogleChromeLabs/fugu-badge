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
 * Real-firmware interactive simulator for the Project Fugu Espruino ePaper Badge.
 *
 * Runs the unmodified `badge/epaper_badge_polyfill.js` and `badge/fugu_badge_app.js`
 * inside `createMockBadgeRuntime` with authentic Espruino Vector stroke font
 * rendering, live 8-LED C-arc visualization, physical BTN1 press-and-hold / BTN2
 * controls, KX022 shake polling, upload progress LED throb demo, and cross-tab
 * perceptual e-ink palette sync (`fugu_eink_preview_tuning_v1`).
 */

import { MAX_CHUNK_RAW, toBase64 } from "./ble_transport.js";
import { createMockBadgeRuntime } from "./mock_badge_runtime.js";
import { createVectorFontRenderer } from "./espruino_vector_font.js";
import {
  PORTHOLE_SIZE,
  PORTHOLE_BYTES,
  EINK_PREVIEW_TUNING_KEY,
  DEFAULT_EINK_PREVIEW_PALETTE,
  normalizeEinkPreviewPalette,
  loadEinkPreviewTuning,
  renderIndicesToRgba,
  generateBrowserSpritesPack,
  composeVictorianPorthole352,
  packEspruinoImage2Bit,
  drawVisitorPortrait,
} from "./epaper.js";

const SCREEN_W = 800;
const SCREEN_H = 480;
const LED_COUNT = 10;
const BTN1_LONG_MS = 1000;
const UPLOAD_CHUNK_DELAY_MS = 48;
const MAX_UART_LINES = 100;
const REALISTIC_EPD_DELAY_MS = 4000;

const SAMPLE_VISITORS = Object.freeze([
  Object.freeze({
    num: 1,
    name: "Maya",
    note: "Love Web Bluetooth!",
    slot: 0,
    styleId: "maya",
    tttWins: 3,
    tttDraws: 1,
    tttLosses: 2,
    bestPearls: 18,
  }),
  Object.freeze({
    num: 2,
    name: "Alex",
    note: "Fugu rules the reef!",
    slot: 1,
    styleId: "alex",
    tttWins: 2,
    tttDraws: 1,
    tttLosses: 2,
    bestPearls: 14,
  }),
  Object.freeze({
    num: 3,
    name: "Sam",
    note: "Zero install hardware!",
    slot: 2,
    styleId: "sam",
    tttWins: 1,
    tttDraws: 0,
    tttLosses: 1,
    bestPearls: 11,
  }),
]);

const INITIAL_STATE_BASE = Object.freeze({
  ambientPose: 0,
  ambientRemaining: 8,
  shakeCount: 0,
  fuguWins: 5,
  humanWins: 6,
  draws: 2,
  bestPearls: 18,
  bestHolder: "Maya",
  pairDeck: [],
  singleDeck: [],
  lastPair: [],
});

const simState = {
  runtime: null,
  polyfillCode: "",
  bootCode: "",
  spritesPack: null,
  samplePhotos: [],
  guestCount: 3,
  displayMode: "eink", // "eink" | "rgb"
  einkPalette: normalizeEinkPreviewPalette(DEFAULT_EINK_PREVIEW_PALETTE),
  lastFramebuffer: null,
  lastRenderInfo: null,
  lastScreenLabel: "--",
  rpcId: 1,
  ledOn: false,
  targetLeds: new Float32Array(30),
  displayLeds: new Float32Array(30),
  ledRafId: 0,
  epdUpdateDelayMs: 0,
  splitOpen: false,
  iframeReady: false,
  iframeBridgeDataFn: null,
  iframeBridgeRuntime: null,
  accel: [0, 0, 1],
  shakeResetTimer: 0,
  shakeAnimTimer: 0,
  btn1Held: false,
  btn1AutoHoldActive: false,
  btn1DownAt: 0,
  btn1HoldRafId: 0,
  btn1VisualTimer: 0,
  uploadDemo: null,
  uartBuf: "",
  uartLines: [],
  telemetryTimer: 0,
};

function $(id) {
  return document.getElementById(id);
}

function announce(msg) {
  const el = $("sim-announcer");
  if (!el) return;
  el.textContent = "";
  requestAnimationFrame(() => {
    el.textContent = String(msg || "");
  });
}

function setStatusBanner(msg) {
  const el = $("sim-status-banner");
  if (el) el.textContent = String(msg || "");
}

function nextRpcId() {
  simState.rpcId += 1;
  return simState.rpcId;
}

function readEinkTuningSafe() {
  try {
    return loadEinkPreviewTuning();
  } catch {
    return normalizeEinkPreviewPalette(DEFAULT_EINK_PREVIEW_PALETTE);
  }
}

function buildSamplePortholeBytes(styleId) {
  const c = document.createElement("canvas");
  c.width = PORTHOLE_SIZE;
  c.height = PORTHOLE_SIZE;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.save();
  ctx.scale(PORTHOLE_SIZE / 250, PORTHOLE_SIZE / 250);
  drawVisitorPortrait(ctx, styleId, 250, 250);
  ctx.restore();
  const imgData = ctx.getImageData(0, 0, PORTHOLE_SIZE, PORTHOLE_SIZE);
  const indices = composeVictorianPorthole352(imgData.data, PORTHOLE_SIZE, PORTHOLE_SIZE, {
    contrast: 24,
  });
  return packEspruinoImage2Bit(indices, PORTHOLE_SIZE, PORTHOLE_SIZE);
}

function appendUartLine(line) {
  const text = String(line || "").trim();
  if (!text) return;
  simState.uartLines.push(text);
  if (simState.uartLines.length > MAX_UART_LINES) {
    simState.uartLines.splice(0, simState.uartLines.length - MAX_UART_LINES);
  }
  const el = $("sim-uart-log");
  if (el) {
    el.textContent = simState.uartLines.join("\n");
    el.scrollTop = el.scrollHeight;
  }
}

function handleUartData(chunk) {
  simState.uartBuf += String(chunk || "");
  let nlIdx = simState.uartBuf.indexOf("\n");
  while (nlIdx >= 0) {
    const rawLine = simState.uartBuf.slice(0, nlIdx).replace(/\r/g, "");
    simState.uartBuf = simState.uartBuf.slice(nlIdx + 1);
    const stx = rawLine.indexOf("\x02");
    const etx = rawLine.lastIndexOf("\x03");
    if (stx >= 0 && etx > stx) {
      const jsonStr = rawLine.slice(stx + 1, etx);
      try {
        const parsed = JSON.parse(jsonStr);
        const summary = [];
        if (parsed.screen) summary.push("screen=" + parsed.screen);
        if (typeof parsed.stage === "number") summary.push("stage=" + parsed.stage);
        if (parsed.kind) summary.push("led=" + parsed.kind);
        if (typeof parsed.slot === "number") summary.push("slot=" + parsed.slot);
        if (parsed.error) summary.push("err=" + parsed.error);
        appendUartLine("[RPC #" + (parsed.id || 0) + "] " + (parsed.ok ? "ok" : "ERR") + (summary.length ? " " + summary.join(" ") : ""));
      } catch {
        appendUartLine("[RPC] " + jsonStr);
      }
    } else if (rawLine.trim()) {
      appendUartLine(rawLine.trim());
    }
    nlIdx = simState.uartBuf.indexOf("\n");
  }
}

function activePaletteConfig() {
  if (simState.displayMode === "rgb") {
    return { enabled: false };
  }
  return { ...simState.einkPalette, enabled: true };
}

function renderFramebufferToCanvas() {
  const fb =
    simState.lastFramebuffer ||
    (simState.runtime && typeof simState.runtime.getLastFramebuffer === "function"
      ? simState.runtime.getLastFramebuffer()
      : null);
  const canvas = $("sim-epaper");
  if (!canvas || !fb || fb.length < SCREEN_W * SCREEN_H) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const rgba = renderIndicesToRgba(fb, SCREEN_W, SCREEN_H, activePaletteConfig());
  const imgData = new ImageData(rgba, SCREEN_W, SCREEN_H);
  ctx.putImageData(imgData, 0, 0);
}

function inferScreenLabel(frame) {
  const rt = simState.runtime;
  const status = rt && rt.sandbox && rt.sandbox.FUGU && typeof rt.sandbox.FUGU._status === "function"
    ? rt.sandbox.FUGU._status()
    : null;
  if (status && status.lastRender && status.lastRender.screen) {
    return status.lastRender.screen;
  }
  if (status && status.curRender && status.curRender.screen) {
    return status.curRender.screen;
  }
  const texts = frame && Array.isArray(frame.textEntries)
    ? frame.textEntries.map((t) => String(t && t.text ? t.text : "")).join(" ")
    : "";
  if (texts.includes("GAME LEADERBOARD")) return "leaderboard";
  if (texts.includes("DON'T TAP THE GLASS")) return "puff";
  if (texts.includes("FUGU'S REEF GUESTBOOK")) return "pair";
  if (texts.includes("Scan to open Web App")) return "sleep";
  if (texts.includes("CAPABILITIES")) return "idle (stage 1)";
  if (texts.includes("REEF LEADERBOARD")) return "idle (stage 2)";
  if (texts.includes("REEF BADGE")) return "idle (stage 0)";
  return "rendered";
}

function handleRenderFrame(frame) {
  if (!frame || !frame.framebuffer) return;
  simState.lastFramebuffer = new Uint8Array(frame.framebuffer);
  simState.lastRenderInfo = {
    width: frame.width || SCREEN_W,
    height: frame.height || SCREEN_H,
    opsCount: Array.isArray(frame.ops) ? frame.ops.length : 0,
    textCount: Array.isArray(frame.textEntries) ? frame.textEntries.length : 0,
    imageCount: Array.isArray(frame.imageEntries) ? frame.imageEntries.length : 0,
  };
  simState.lastScreenLabel = inferScreenLabel(frame);
  renderFramebufferToCanvas();
  refreshTelemetry();
}

function paintLedElement(i, r, g, b) {
  const el = $("sim-led-" + i);
  if (!el) return;
  const rr = Math.round(r);
  const gg = Math.round(g);
  const bb = Math.round(b);
  const peak = Math.max(rr, gg, bb);
  if (peak < 3) {
    el.style.background = "";
    el.style.boxShadow = "";
    el.style.borderColor = "";
    el.style.transform = "";
    return;
  }
  const boost = Math.min(1, peak / 180);
  const coreR = Math.min(255, Math.round(rr + (255 - rr) * 0.28 * boost));
  const coreG = Math.min(255, Math.round(gg + (255 - gg) * 0.28 * boost));
  const coreB = Math.min(255, Math.round(bb + (255 - bb) * 0.28 * boost));
  const glowA1 = (0.45 + 0.5 * boost).toFixed(2);
  const glowA2 = (0.25 + 0.45 * boost).toFixed(2);
  const rad1 = Math.round(8 + 10 * boost);
  const rad2 = Math.round(18 + 20 * boost);
  el.style.background = `radial-gradient(circle at 38% 35%, rgb(${coreR}, ${coreG}, ${coreB}) 0%, rgb(${rr}, ${gg}, ${bb}) 72%, rgba(${rr}, ${gg}, ${bb}, 0.9) 100%)`;
  el.style.borderColor = `rgb(${Math.max(40, rr)}, ${Math.max(40, gg)}, ${Math.max(40, bb)})`;
  el.style.boxShadow = `0 0 ${rad1}px rgba(${rr}, ${gg}, ${bb}, ${glowA1}), 0 0 ${rad2}px rgba(${rr}, ${gg}, ${bb}, ${glowA2})`;
  el.style.transform = `scale(${(1 + 0.08 * boost).toFixed(3)})`;
}

function stepLedRaf() {
  simState.ledRafId = 0;
  let moving = false;
  const tgt = simState.targetLeds;
  const cur = simState.displayLeds;
  for (let i = 0; i < LED_COUNT; i++) {
    const base = i * 3;
    let changed = false;
    for (let c = 0; c < 3; c++) {
      const idx = base + c;
      const diff = tgt[idx] - cur[idx];
      if (Math.abs(diff) <= 0.6) {
        if (cur[idx] !== tgt[idx]) {
          cur[idx] = tgt[idx];
          changed = true;
        }
      } else {
        const alpha = diff > 0 ? 0.68 : 0.42;
        cur[idx] += diff * alpha;
        changed = true;
        moving = true;
      }
    }
    if (changed) {
      paintLedElement(i, cur[base], cur[base + 1], cur[base + 2]);
    }
  }
  if (moving) {
    simState.ledRafId = requestAnimationFrame(stepLedRaf);
  }
}

function ensureLedRaf() {
  if (!simState.ledRafId) {
    simState.ledRafId = requestAnimationFrame(stepLedRaf);
  }
}

function handleLedWrite(ledArray, ledOn) {
  simState.ledOn = Boolean(ledOn);
  const tgt = simState.targetLeds;
  if (!ledOn || !ledArray || ledArray.length < LED_COUNT * 3) {
    tgt.fill(0);
  } else {
    for (let i = 0; i < LED_COUNT; i++) {
      const off = i * 3;
      // Espruino NeoPixel GRB byte order: [G, R, B] mapped directly 1:1 to physical LEDs 0..9
      tgt[off] = ledArray[off + 1] || 0;
      tgt[off + 1] = ledArray[off] || 0;
      tgt[off + 2] = ledArray[off + 2] || 0;
    }
  }
  ensureLedRaf();
}

function describeActiveLeds() {
  if (!simState.ledOn) return "OFF";
  let lit = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  for (let i = 0; i < LED_COUNT; i++) {
    const r = simState.targetLeds[i * 3];
    const g = simState.targetLeds[i * 3 + 1];
    const b = simState.targetLeds[i * 3 + 2];
    if (r > 3 || g > 3 || b > 3) {
      lit += 1;
      sumR += r;
      sumG += g;
      sumB += b;
    }
  }
  if (!lit) return "ON (dim/idle)";
  const avgR = Math.round(sumR / lit);
  const avgG = Math.round(sumG / lit);
  const avgB = Math.round(sumB / lit);
  return `ON (${lit}/${LED_COUNT} lit, avg rgb(${avgR},${avgG},${avgB}))`;
}

function refreshTelemetry() {
  const rt = simState.runtime;
  const fugu = rt && rt.sandbox && rt.sandbox.FUGU ? rt.sandbox.FUGU : null;
  const status = fugu && typeof fugu._status === "function" ? fugu._status() : null;
  const st = rt && typeof rt.getState === "function" ? rt.getState() : {};
  const gb = rt && typeof rt.getGuestbook === "function" ? rt.getGuestbook() : { entries: [], totalVisitors: 0 };

  const screenName =
    (status && status.curRender && status.curRender.screen) ||
    (status && status.lastRender && status.lastRender.screen) ||
    simState.lastScreenLabel ||
    "--";

  const renderCount = status && typeof status.renderCount === "number" ? status.renderCount : 0;
  const opsSummary = simState.lastRenderInfo ? ` (${simState.lastRenderInfo.opsCount} ops)` : "";
  const modeStr = status
    ? `${status.mode || "idle"} (${status.fw || "2v29"} / ${status.board || "ESP32C3_IDF4"})`
    : "booting";
  const busy = Boolean(status && (status.epaperBusy || status.renderBusy));

  const ledSummary = describeActiveLeds();
  const entriesCount = Array.isArray(gb.entries) ? gb.entries.length : 0;
  const totalVisitors = typeof gb.totalVisitors === "number" ? gb.totalVisitors : entriesCount;
  const pairDeck = Array.isArray(st.pairDeck) ? st.pairDeck : [];
  const singleDeck = Array.isArray(st.singleDeck) ? st.singleDeck : [];
  const palText =
    simState.displayMode === "eink"
      ? `Simulated E-Ink (contrast ${simState.einkPalette.contrast.toFixed(2)}, warmth ${simState.einkPalette.warmth})`
      : "Raw 4-Color RGB (#000000 / #FFFFFF / #FFCC33 / #DB3727)";

  const setText = (id, val) => {
    const el = $(id);
    if (el) el.textContent = val;
  };

  setText("sim-screen-pill", "Screen: " + screenName);
  setText("sim-led-pill", "LEDs: " + (simState.ledOn ? "ACTIVE" : "OFF"));
  setText("sim-render-pill", "Renders: " + renderCount);

  setText("tel-screen", busy ? `${screenName} (rendering...)` : screenName);
  setText("tel-renders", `${renderCount}${opsSummary}`);
  setText("tel-mode", modeStr);
  setText("tel-led", ledSummary);
  setText("tel-guests", `${entriesCount} active / ${totalVisitors} total`);
  setText("tel-decks", `pair: [${pairDeck.join(",")}] | single: [${singleDeck.join(",")}]`);
  setText("tel-palette", palText);

  const badgeRefresh = $("sim-refresh-badge");
  if (badgeRefresh) badgeRefresh.hidden = !busy;
}

function seedFlashGuestbook(rt, count) {
  const cleanCount = count === 0 ? 0 : count === 1 ? 1 : 3;
  simState.guestCount = cleanCount;

  const chosen = SAMPLE_VISITORS.slice(0, cleanCount);
  const entries = chosen
    .slice()
    .reverse()
    .map((v) => ({
      num: v.num,
      name: v.name,
      note: v.note,
      slot: v.slot,
      tttWins: v.tttWins,
      tttDraws: v.tttDraws,
      tttLosses: v.tttLosses,
      bestPearls: v.bestPearls,
    }));

  for (let i = 0; i < 3; i++) {
    const fn = "p_" + i + ".img";
    if (i < cleanCount && simState.samplePhotos[i]) {
      rt.storage.write(fn, simState.samplePhotos[i]);
    } else {
      rt.storage.erase(fn);
    }
  }
  rt.storage.erase("gb_archive.json");
  rt.storage.writeJSON("guestbook.json", {
    totalVisitors: cleanCount,
    head: cleanCount,
    archiveCount: 0,
    entries,
  });

  rt.storage.writeJSON("state.json", {
    ...INITIAL_STATE_BASE,
    pairDeck: [],
    singleDeck: [],
    lastPair: [],
  });

  updateGuestCountButtons();
}

function updateGuestCountButtons() {
  document.querySelectorAll("[data-guests]").forEach((btn) => {
    const val = Number(btn.getAttribute("data-guests"));
    btn.setAttribute("aria-pressed", val === simState.guestCount ? "true" : "false");
  });
}

function updateDisplayModeButtons() {
  const btnEink = $("btn-mode-eink");
  const btnRgb = $("btn-mode-rgb");
  if (btnEink) btnEink.setAttribute("aria-pressed", simState.displayMode === "eink" ? "true" : "false");
  if (btnRgb) btnRgb.setAttribute("aria-pressed", simState.displayMode === "rgb" ? "true" : "false");
}

function ensureAccelBridge(rt) {
  const b = rt && rt.sandbox && rt.sandbox.Badge;
  if (!b || typeof b.getAccel !== "function") return;
  Promise.resolve(b.getAccel()).catch(() => {
    b.getAccel = () => Promise.resolve([...simState.accel]);
  });
}

function setSimAccel(vec) {
  simState.accel = [vec[0], vec[1], vec[2]];
  if (simState.runtime && typeof simState.runtime.setAccel === "function") {
    simState.runtime.setAccel([...vec]);
  }
}

function cancelUploadDemo(sendAbort = true) {
  const demo = simState.uploadDemo;
  if (!demo) return;
  if (demo.timer) clearTimeout(demo.timer);
  simState.uploadDemo = null;
  const prog = $("sim-upload-progress");
  if (prog) {
    prog.value = 0;
    prog.hidden = true;
  }
  const btn = $("btn-ctl-upload");
  if (btn) btn.textContent = "Upload Throb Demo";
  if (sendAbort && simState.runtime && simState.runtime.sandbox && simState.runtime.sandbox.FUGU) {
    try {
      simState.runtime.sandbox.FUGU.rpc({ id: nextRpcId(), op: "wr_abort" });
    } catch {
      // Ignore abort errors during teardown/reboot.
    }
  }
}

function setBridgeStatus(msg) {
  const el = $("sim-bridge-status");
  if (el) el.textContent = String(msg || "");
}

function canUseSameOriginBridge() {
  return Boolean(
    typeof window !== "undefined" &&
      window.location &&
      typeof window.location.origin === "string" &&
      window.location.origin !== "null" &&
      window.location.origin.length > 0 &&
      !globalThis.__FUGU_SIM_BUNDLED__
  );
}

function postToWebAppIframe(msg) {
  if (!canUseSameOriginBridge()) return false;
  const frame = $("sim-webapp-frame");
  if (!frame || !frame.contentWindow) return false;
  try {
    frame.contentWindow.postMessage(msg, window.location.origin);
    return true;
  } catch {
    return false;
  }
}

function detachIframeBridgeListener() {
  const prevRt = simState.iframeBridgeRuntime;
  const prevFn = simState.iframeBridgeDataFn;
  simState.iframeBridgeRuntime = null;
  simState.iframeBridgeDataFn = null;
  if (prevRt && prevRt.connection && typeof prevRt.connection.off === "function" && prevFn) {
    prevRt.connection.off("data", prevFn);
  }
}

function attachIframeBridgeToRuntime(rt) {
  detachIframeBridgeListener();
  if (!rt || !rt.connection || !simState.iframeReady || !canUseSameOriginBridge()) return;
  const onRx = (chunk) => {
    postToWebAppIframe({ type: "fugu-sim-rx", payload: String(chunk || "") });
  };
  rt.connection.on("data", onRx);
  simState.iframeBridgeRuntime = rt;
  simState.iframeBridgeDataFn = onRx;
  if (postToWebAppIframe({ type: "fugu-sim-attached" })) {
    setBridgeStatus("Live UART Linked");
  }
}

function setSplitViewOpen(open) {
  if (!canUseSameOriginBridge()) return;
  simState.splitOpen = Boolean(open);
  const shell = document.querySelector(".sim-shell");
  const panel = $("sim-webapp-panel");
  const btn = $("btn-toggle-webapp");
  if (shell) shell.classList.toggle("is-split", simState.splitOpen);
  if (panel) panel.hidden = !simState.splitOpen;
  if (btn) {
    btn.hidden = false;
    btn.setAttribute("aria-pressed", simState.splitOpen ? "true" : "false");
    btn.textContent = simState.splitOpen ? "Hide Web App Pane" : "Side-by-Side Web App";
  }
  const frame = $("sim-webapp-frame");
  if (simState.splitOpen && frame && !frame.getAttribute("src")) {
    setBridgeStatus("Loading companion web app...");
    frame.setAttribute("src", "./index.html?sim=1#memory");
  }
}

function handleIframeMessage(ev) {
  if (!canUseSameOriginBridge()) return;
  const frame = $("sim-webapp-frame");
  if (!frame || !frame.contentWindow) return;
  if (ev.origin !== window.location.origin || ev.origin === "null" || ev.source !== frame.contentWindow) {
    return;
  }
  const data = ev.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "fugu-sim-ready") {
    simState.iframeReady = true;
    if (simState.runtime) {
      attachIframeBridgeToRuntime(simState.runtime);
    }
    return;
  }
  if (data.type === "fugu-sim-detach") {
    detachIframeBridgeListener();
    setBridgeStatus("Bridge detached");
    return;
  }
  if (data.type === "fugu-sim-tx" && typeof data.payload === "string") {
    const rt = simState.runtime;
    if (rt && rt.connection && typeof rt.connection.write === "function") {
      rt.connection.write(data.payload);
    }
  }
}

function bootSimulatorRuntime(guestCount = simState.guestCount) {
  cancelUploadDemo(false);
  detachIframeBridgeListener();
  simState.btn1Held = false;
  simState.btn1AutoHoldActive = false;
  clearBtn1HoldMeter(0);
  if (simState.shakeResetTimer) {
    clearTimeout(simState.shakeResetTimer);
    simState.shakeResetTimer = 0;
  }
  if (simState.runtime) {
    try {
      if (simState.runtime.sandbox && simState.runtime.sandbox.FUGU && simState.runtime.sandbox.FUGU._teardown) {
        simState.runtime.sandbox.FUGU._teardown();
      }
      simState.runtime.destroy();
    } catch {
      // Ignore teardown errors on reboot.
    }
    simState.runtime = null;
  }

  simState.targetLeds.fill(0);
  simState.ledOn = false;
  ensureLedRaf();

  const bundled = globalThis.__FUGU_SIM_BUNDLED__;
  const rt = createMockBadgeRuntime({
    firmwareVersion: "2v29",
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    boot0Code: null,
    bootCode: null,
    boot0Factory: bundled && typeof bundled.boot0Factory === "function" ? bundled.boot0Factory : null,
    bootFactory: bundled && typeof bundled.bootFactory === "function" ? bundled.bootFactory : null,
    autoStart: true,
    noEchoNoise: true,
    slicedRendering: true,
    enableDirect2bpp: true,
    useFakeTimers: false,
    epdUpdateDelayMs: simState.epdUpdateDelayMs,
    vectorFontRenderer: createVectorFontRenderer(),
    onLedWrite: handleLedWrite,
    onRender: handleRenderFrame,
  });

  rt.connection.on("data", handleUartData);
  rt.storage.write("fugu_sprites.bin", simState.spritesPack);
  seedFlashGuestbook(rt, guestCount);
  rt.storage.write(".boot0", simState.polyfillCode);
  rt.storage.write(".bootcde", simState.bootCode);

  simState.runtime = rt;
  appendUartLine(`[sim] Cold booting ESP32C3_IDF4 2v29 (${guestCount} sample guest${guestCount === 1 ? "" : "s"})`);
  rt.coldBoot();
  ensureAccelBridge(rt);
  if (simState.iframeReady) {
    attachIframeBridgeToRuntime(rt);
  }

  if (!simState.lastFramebuffer && typeof rt.getLastFramebuffer === "function") {
    const fb = rt.getLastFramebuffer();
    if (fb) {
      simState.lastFramebuffer = new Uint8Array(fb);
      renderFramebufferToCanvas();
    }
  }

  const bootPill = $("sim-boot-status");
  if (bootPill) {
    bootPill.textContent = "Firmware Live (2v29)";
    bootPill.setAttribute("data-connected", "true");
  }
  setStatusBanner(
    `Real firmware running (${guestCount} sample guest${guestCount === 1 ? "" : "s"}). Tap BTN1 to flip, hold BTN1 >= 1s for Leaderboard, or press BTN2 for Wake + QR.`
  );
  refreshTelemetry();
}

function switchSampleGuests(count) {
  const rt = simState.runtime;
  if (!rt || !rt.sandbox || !rt.sandbox.FUGU) return;
  cancelUploadDemo(true);
  seedFlashGuestbook(rt, count);
  const fugu = rt.sandbox.FUGU;
  if (count >= 2) {
    fugu.rpc({ id: nextRpcId(), op: "set_pose", screen: "pair" });
  } else {
    fugu.rpc({ id: nextRpcId(), op: "set_pose", screen: "idle", stage: 0 });
  }
  const msg = `Switched mock flash to ${count} sample guest${count === 1 ? "" : "s"}.`;
  appendUartLine("[sim] " + msg);
  setStatusBanner(msg);
  announce(msg);
  refreshTelemetry();
}

function setBtn1VisualProgress(pct, labelText, armed) {
  const fill = $("btn1-hold-fill");
  const label = $("btn1-hold-label");
  const btn = $("btn-hw-btn1");
  if (fill) fill.style.width = `${Math.max(0, Math.min(100, pct)).toFixed(1)}%`;
  if (label && labelText !== undefined) label.textContent = labelText;
  if (btn) btn.classList.toggle("is-long-armed", Boolean(armed));
}

function clearBtn1HoldMeter(delayMs = 0) {
  if (simState.btn1HoldRafId) {
    cancelAnimationFrame(simState.btn1HoldRafId);
    simState.btn1HoldRafId = 0;
  }
  if (simState.btn1VisualTimer) {
    clearTimeout(simState.btn1VisualTimer);
    simState.btn1VisualTimer = 0;
  }
  const reset = () => {
    const btn = $("btn-hw-btn1");
    if (btn) btn.classList.remove("is-pressed", "is-long-armed");
    setBtn1VisualProgress(0, "Tap: Flip * Hold 1s: Board", false);
  };
  if (delayMs > 0) {
    simState.btn1VisualTimer = setTimeout(reset, delayMs);
  } else {
    reset();
  }
}

function startBtn1HoldLoop() {
  if (simState.btn1HoldRafId) cancelAnimationFrame(simState.btn1HoldRafId);
  const tick = () => {
    simState.btn1HoldRafId = 0;
    if (!simState.btn1Held) return;
    const elapsed = performance.now() - simState.btn1DownAt;
    const pct = Math.min(100, (elapsed / BTN1_LONG_MS) * 100);
    if (elapsed >= BTN1_LONG_MS) {
      setBtn1VisualProgress(100, "1000 ms -> Leaderboard!", true);
      return;
    }
    setBtn1VisualProgress(pct, `Holding BTN1: ${Math.round(elapsed)} ms`, false);
    simState.btn1HoldRafId = requestAnimationFrame(tick);
  };
  simState.btn1HoldRafId = requestAnimationFrame(tick);
}

function handleBtn1PressDown() {
  const rt = simState.runtime;
  if (!rt || simState.btn1Held) return;
  cancelUploadDemo(true);
  clearBtn1HoldMeter(0);
  simState.btn1Held = true;
  simState.btn1DownAt = performance.now();
  const btn = $("btn-hw-btn1");
  if (btn) btn.classList.add("is-pressed");
  const pin = rt.D3 || rt.BTN1;
  if (typeof rt.emitWatchEdge === "function" && pin) {
    rt.emitWatchEdge(pin, false);
  }
  startBtn1HoldLoop();
}

function handleBtn1Release() {
  const rt = simState.runtime;
  if (!simState.btn1Held) return;
  const elapsed = performance.now() - simState.btn1DownAt;
  simState.btn1Held = false;
  const pin = rt && (rt.D3 || rt.BTN1);
  if (rt && typeof rt.emitWatchEdge === "function" && pin) {
    rt.emitWatchEdge(pin, true);
  }
  if (elapsed >= BTN1_LONG_MS) {
    setStatusBanner("BTN1 long-press (>= 1.0s): Gold/Coral LED burst + Game Leaderboard!");
    announce("BTN1 long press triggered Game Leaderboard.");
  } else {
    setStatusBanner(`BTN1 short press (${Math.round(elapsed)} ms): flipping Guestbook / pose.`);
    announce("BTN1 short press triggered.");
  }
  clearBtn1HoldMeter(320);
  refreshTelemetry();
}

function triggerBtn1Convenience(holdMs) {
  const rt = simState.runtime;
  if (!rt || simState.btn1Held || simState.btn1AutoHoldActive) return;
  cancelUploadDemo(true);
  clearBtn1HoldMeter(0);

  const btn = $("btn-hw-btn1");
  if (btn) btn.classList.add("is-pressed");

  if (holdMs >= BTN1_LONG_MS) {
    simState.btn1AutoHoldActive = true;
    const startAt = performance.now();
    const anim = () => {
      simState.btn1HoldRafId = 0;
      const el = performance.now() - startAt;
      const pct = Math.min(100, (el / BTN1_LONG_MS) * 100);
      if (el >= holdMs) {
        simState.btn1AutoHoldActive = false;
        clearBtn1HoldMeter(300);
        refreshTelemetry();
        return;
      }
      if (el >= BTN1_LONG_MS) {
        setBtn1VisualProgress(100, "1000 ms -> Leaderboard!", true);
      } else {
        setBtn1VisualProgress(pct, `Holding BTN1: ${Math.round(el)} ms`, false);
      }
      simState.btn1HoldRafId = requestAnimationFrame(anim);
    };
    simState.btn1HoldRafId = requestAnimationFrame(anim);
    setStatusBanner("Holding BTN1 for 1.15s -> waiting for real firmware 1000 ms long-press timer...");
  } else {
    setBtn1VisualProgress(20, "BTN1 tap (50 ms)", false);
    clearBtn1HoldMeter(220);
    setStatusBanner("BTN1 short tap: flipping Guestbook / pose.");
  }

  if (typeof rt.pressBtn1 === "function") {
    Promise.resolve(rt.pressBtn1(holdMs)).then(
      () => refreshTelemetry(),
      (err) => {
        simState.btn1AutoHoldActive = false;
        appendUartLine("[sim] pressBtn1 error: " + String(err));
      }
    );
  } else if (rt.sandbox && rt.sandbox.FUGU) {
    simState.btn1AutoHoldActive = false;
    if (holdMs >= BTN1_LONG_MS && typeof rt.sandbox.FUGU.onBtn1Long === "function") {
      rt.sandbox.FUGU.onBtn1Long();
    } else if (typeof rt.sandbox.FUGU.onBtn1 === "function") {
      rt.sandbox.FUGU.onBtn1();
    }
    refreshTelemetry();
  }
}

function triggerBtn2() {
  const rt = simState.runtime;
  if (!rt || !rt.sandbox || !rt.sandbox.FUGU) return;
  cancelUploadDemo(true);
  const hwBtn2 = $("btn-hw-btn2");
  if (hwBtn2) {
    hwBtn2.classList.add("is-pressed");
    setTimeout(() => hwBtn2.classList.remove("is-pressed"), 180);
  }
  rt.sandbox.FUGU.onBtn2();
  const msg = "BTN2 pressed: BLE wake active (20 min window), cobalt LED rock + guaranteed QR screen.";
  setStatusBanner(msg);
  announce("BTN2 wake and QR triggered.");
  refreshTelemetry();
}

function triggerShake() {
  const rt = simState.runtime;
  if (!rt || !rt.sandbox || !rt.sandbox.FUGU) return;
  cancelUploadDemo(true);
  const status = typeof rt.sandbox.FUGU._status === "function" ? rt.sandbox.FUGU._status() : null;
  if (status && (status.mode === "sleep" || status.mode === "ambient")) {
    setStatusBanner("Badge is in low-power sleep -- press BTN1 or BTN2 first to wake KX022 shake polling.");
    announce("Badge is sleeping; wake before shaking.");
    return;
  }

  const hwEl = $("sim-badge-hardware");
  if (hwEl) {
    hwEl.classList.remove("is-shaking");
    void hwEl.offsetWidth;
    hwEl.classList.add("is-shaking");
    if (simState.shakeAnimTimer) clearTimeout(simState.shakeAnimTimer);
    simState.shakeAnimTimer = setTimeout(() => hwEl.classList.remove("is-shaking"), 450);
  }

  const prevCount = rt.getState().shakeCount || 0;
  setSimAccel([2.2, 0.4, 0.3]);
  appendUartLine("[sim] KX022 accel spike [2.2, 0.4, 0.3] (>1.5g)");
  setStatusBanner("Shaking badge (>1.5g) -> waiting for firmware KX022 shake poll...");

  if (simState.shakeResetTimer) clearTimeout(simState.shakeResetTimer);
  simState.shakeResetTimer = setTimeout(() => {
    simState.shakeResetTimer = 0;
    setSimAccel([0, 0, 1]);
    const nextCount = rt.getState().shakeCount || 0;
    if (nextCount > prevCount) {
      setStatusBanner(`KX022 shake detected! Puff #${nextCount} + Red/Yellow warning strobe.`);
      announce(`Badge shaken, puff number ${nextCount}.`);
    } else {
      setStatusBanner("Shake impulse sent (firmware 4s shake cooldown or ePaper busy guard active).");
    }
    refreshTelemetry();
  }, 380);
}

function toggleUploadThrobDemo() {
  const rt = simState.runtime;
  if (!rt || !rt.sandbox || !rt.sandbox.FUGU) return;
  if (simState.uploadDemo) {
    cancelUploadDemo(true);
    setStatusBanner("Upload throb demo cancelled.");
    refreshTelemetry();
    return;
  }

  const payload = simState.samplePhotos[0];
  if (!payload || payload.length !== PORTHOLE_BYTES) {
    setStatusBanner("Sample porthole payload not ready.");
    return;
  }

  const fugu = rt.sandbox.FUGU;
  fugu.rpc({ id: nextRpcId(), op: "wr_start", size: payload.length, ephemeral: true });

  const prog = $("sim-upload-progress");
  const btn = $("btn-ctl-upload");
  if (prog) {
    prog.value = 0;
    prog.hidden = false;
  }
  if (btn) btn.textContent = "Cancel Upload Demo (0%)";
  setStatusBanner("Streaming 30,980 B porthole via real FUGU.wr() -> live 75 ms throbbing LED bar...");
  appendUartLine(`[sim] Starting upload throb demo (${PORTHOLE_BYTES} bytes in ${MAX_CHUNK_RAW} B chunks)`);

  const demo = { offset: 0, total: payload.length, timer: 0 };
  simState.uploadDemo = demo;

  const stepChunk = () => {
    if (simState.uploadDemo !== demo) return;
    if (demo.offset >= demo.total) {
      if (prog) prog.value = 100;
      if (btn) btn.textContent = "Upload Complete (100%)";
      setStatusBanner("Upload throb demo reached 100% -- holding LED finish glow briefly...");
      demo.timer = setTimeout(() => {
        if (simState.uploadDemo !== demo) return;
        cancelUploadDemo(true);
        setStatusBanner("Upload throb demo complete (ephemeral slot cleaned up cleanly).");
        refreshTelemetry();
      }, 700);
      return;
    }

    const end = Math.min(demo.total, demo.offset + MAX_CHUNK_RAW);
    const slice = payload.subarray(demo.offset, end);
    fugu.wr(demo.offset, toBase64(slice), slice.length);
    demo.offset = end;

    const pct = Math.round((demo.offset / demo.total) * 100);
    if (prog) prog.value = pct;
    if (btn) btn.textContent = `Cancel Upload Demo (${pct}%)`;
    refreshTelemetry();
    demo.timer = setTimeout(stepChunk, UPLOAD_CHUNK_DELAY_MS);
  };

  demo.timer = setTimeout(stepChunk, UPLOAD_CHUNK_DELAY_MS);
}

function triggerSim15mStep() {
  const rt = simState.runtime;
  if (!rt || !rt.sandbox || !rt.sandbox.FUGU) return;
  cancelUploadDemo(true);
  rt.sandbox.FUGU.stepAmbientSleep();
  const rem = rt.getState().ambientRemaining;
  const msg = `Simulated 15m ambient step (remaining before Sleep QR: ${rem}).`;
  appendUartLine("[sim] " + msg);
  setStatusBanner(msg);
  announce(msg);
  refreshTelemetry();
}

function triggerSim2hSleep() {
  const rt = simState.runtime;
  if (!rt || !rt.sandbox || !rt.sandbox.FUGU) return;
  cancelUploadDemo(true);
  const st = rt.getState();
  st.ambientRemaining = 0;
  rt.storage.writeJSON("state.json", st);
  rt.sandbox.FUGU.stepAmbientSleep();
  const msg = "Simulated 2h ambient completion -> Sleep QR + Badge.sleep() power-down.";
  appendUartLine("[sim] " + msg);
  setStatusBanner(msg);
  announce("Simulated 2 hour sleep QR triggered.");
  refreshTelemetry();
}

function triggerQuickScreen(screen, stageAttr) {
  const rt = simState.runtime;
  if (!rt || !rt.sandbox || !rt.sandbox.FUGU) return;
  cancelUploadDemo(true);
  const fugu = rt.sandbox.FUGU;
  const req = { id: nextRpcId(), op: "set_pose", screen };
  if (stageAttr !== null && stageAttr !== undefined && stageAttr !== "") {
    req.stage = Number(stageAttr) || 0;
  }
  fugu.rpc(req);
  if (screen === "puff") {
    fugu.fx("puff", { duration: 3000 });
  } else if (screen === "leaderboard") {
    fugu.fx("btn1_long", { duration: 1600 });
  }
  const stageSuffix = typeof req.stage === "number" ? ` (stage ${req.stage})` : "";
  const msg = `Triggered firmware screen: ${screen}${stageSuffix}.`;
  setStatusBanner(msg);
  announce(msg);
  refreshTelemetry();
}

function wireControls() {
  const btnEink = $("btn-mode-eink");
  const btnRgb = $("btn-mode-rgb");
  if (btnEink) {
    btnEink.addEventListener("click", () => {
      simState.displayMode = "eink";
      updateDisplayModeButtons();
      renderFramebufferToCanvas();
      refreshTelemetry();
      announce("Switched to Simulated E-Ink palette.");
    });
  }
  if (btnRgb) {
    btnRgb.addEventListener("click", () => {
      simState.displayMode = "rgb";
      updateDisplayModeButtons();
      renderFramebufferToCanvas();
      refreshTelemetry();
      announce("Switched to Raw 4-Color RGB palette.");
    });
  }

  const btnEpdDelay = $("btn-epd-delay");
  if (btnEpdDelay) {
    btnEpdDelay.addEventListener("click", () => {
      simState.epdUpdateDelayMs = simState.epdUpdateDelayMs > 0 ? 0 : REALISTIC_EPD_DELAY_MS;
      const enabled = simState.epdUpdateDelayMs > 0;
      btnEpdDelay.setAttribute("aria-pressed", enabled ? "true" : "false");
      if (simState.runtime && typeof simState.runtime.setEpdUpdateDelayMs === "function") {
        simState.runtime.setEpdUpdateDelayMs(simState.epdUpdateDelayMs);
      }
      const msg = enabled
        ? "Realistic E-Ink refresh delay enabled (4s epdUpdate while LEDs run live)."
        : "Fast instant E-Ink refresh restored (0ms delay).";
      setStatusBanner(msg);
      announce(msg);
    });
  }

  const btnToggleWebapp = $("btn-toggle-webapp");
  if (btnToggleWebapp) {
    btnToggleWebapp.addEventListener("click", () => {
      setSplitViewOpen(!simState.splitOpen);
    });
  }

  window.addEventListener("message", handleIframeMessage);

  document.querySelectorAll("[data-guests]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const count = Number(btn.getAttribute("data-guests"));
      if (Number.isFinite(count)) switchSampleGuests(count);
    });
  });

  const hwBtn1 = $("btn-hw-btn1");
  if (hwBtn1) {
    hwBtn1.addEventListener("pointerdown", (ev) => {
      if (ev.pointerType === "mouse" && ev.button !== 0) return;
      if (typeof hwBtn1.setPointerCapture === "function") {
        try {
          hwBtn1.setPointerCapture(ev.pointerId);
        } catch {
          // Ignore synthetic pointer events without active pointerId.
        }
      }
      handleBtn1PressDown();
    });
    hwBtn1.addEventListener("pointerup", handleBtn1Release);
    hwBtn1.addEventListener("pointercancel", handleBtn1Release);
    hwBtn1.addEventListener("pointerleave", (ev) => {
      if (!simState.btn1Held) return;
      if (typeof hwBtn1.hasPointerCapture === "function" && hwBtn1.hasPointerCapture(ev.pointerId)) {
        return;
      }
      handleBtn1Release();
    });
    hwBtn1.addEventListener("keydown", (ev) => {
      if (ev.repeat) return;
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        handleBtn1PressDown();
      }
    });
    hwBtn1.addEventListener("keyup", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        handleBtn1Release();
      }
    });
  }

  const hwBtn2 = $("btn-hw-btn2");
  if (hwBtn2) hwBtn2.addEventListener("click", triggerBtn2);

  const ctlBtn1Short = $("btn-ctl-btn1-short");
  if (ctlBtn1Short) ctlBtn1Short.addEventListener("click", () => triggerBtn1Convenience(50));

  const ctlBtn1Hold = $("btn-ctl-btn1-hold");
  if (ctlBtn1Hold) ctlBtn1Hold.addEventListener("click", () => triggerBtn1Convenience(1150));

  const ctlBtn2 = $("btn-ctl-btn2");
  if (ctlBtn2) ctlBtn2.addEventListener("click", triggerBtn2);

  const ctlShake = $("btn-ctl-shake");
  if (ctlShake) ctlShake.addEventListener("click", triggerShake);

  const ctlUpload = $("btn-ctl-upload");
  if (ctlUpload) ctlUpload.addEventListener("click", toggleUploadThrobDemo);

  const ctl15m = $("btn-ctl-15m");
  if (ctl15m) ctl15m.addEventListener("click", triggerSim15mStep);

  const ctl2h = $("btn-ctl-2h");
  if (ctl2h) ctl2h.addEventListener("click", triggerSim2hSleep);

  const ctlReboot = $("btn-ctl-reboot");
  if (ctlReboot) ctlReboot.addEventListener("click", () => bootSimulatorRuntime(simState.guestCount));

  const btnClearUart = $("btn-uart-clear");
  if (btnClearUart) {
    btnClearUart.addEventListener("click", () => {
      simState.uartLines = [];
      const el = $("sim-uart-log");
      if (el) el.textContent = "";
    });
  }

  document.querySelectorAll("[data-sim-screen]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const sc = btn.getAttribute("data-sim-screen");
      const stg = btn.getAttribute("data-sim-stage");
      if (sc) triggerQuickScreen(sc, stg);
    });
  });

  window.addEventListener("storage", (ev) => {
    if (ev.key && ev.key !== EINK_PREVIEW_TUNING_KEY) return;
    try {
      simState.einkPalette = ev.newValue
        ? normalizeEinkPreviewPalette(JSON.parse(ev.newValue))
        : readEinkTuningSafe();
    } catch {
      simState.einkPalette = readEinkTuningSafe();
    }
    renderFramebufferToCanvas();
    refreshTelemetry();
    appendUartLine("[sim] Live-synced e-ink palette tuning from storage");
  });

  window.addEventListener("beforeunload", () => {
    cancelUploadDemo(false);
    detachIframeBridgeListener();
    if (simState.telemetryTimer) clearInterval(simState.telemetryTimer);
    if (simState.runtime) {
      try {
        simState.runtime.destroy();
      } catch {
        // Ignore cleanup errors on unload.
      }
    }
  });
}

function isNetworkOrFetchError(err) {
  const msg = String(err && err.message ? err.message : err || "");
  if (/Failed to load \.\//i.test(msg)) return true;
  if (/failed to fetch|networkerror|load failed|cors|cross-origin|url scheme/i.test(msg)) return true;
  const isFileProto = typeof window !== "undefined" && window.location && window.location.protocol === "file:";
  return Boolean(isFileProto && err instanceof TypeError);
}

async function initSimulator() {
  simState.einkPalette = readEinkTuningSafe();
  updateDisplayModeButtons();
  updateGuestCountButtons();
  wireControls();

  try {
    const bundled = globalThis.__FUGU_SIM_BUNDLED__;
    const hasBundledFactories = Boolean(
      bundled && typeof bundled.boot0Factory === "function" && typeof bundled.bootFactory === "function"
    );
    if (hasBundledFactories) {
      simState.polyfillCode = typeof bundled.polyfillCode === "string" ? bundled.polyfillCode : "";
      simState.bootCode = typeof bundled.bootCode === "string" ? bundled.bootCode : "";
    } else {
      setStatusBanner("Fetching real firmware scripts (epaper_badge_polyfill.js + fugu_badge_app.js)...");
      const [polyRes, appRes] = await Promise.all([
        fetch("./badge/epaper_badge_polyfill.js", { cache: "no-store" }),
        fetch("./badge/fugu_badge_app.js", { cache: "no-store" }),
      ]);
      if (!polyRes.ok) throw new Error("Failed to load ./badge/epaper_badge_polyfill.js (" + polyRes.status + ")");
      if (!appRes.ok) throw new Error("Failed to load ./badge/fugu_badge_app.js (" + appRes.status + ")");
      simState.polyfillCode = await polyRes.text();
      simState.bootCode = await appRes.text();
    }

    setStatusBanner("Rasterizing 11-entry sprite pack (fugu_sprites.bin) and 3 Victorian porthole samples...");
    simState.spritesPack = await generateBrowserSpritesPack();
    simState.samplePhotos = SAMPLE_VISITORS.map((v) => buildSamplePortholeBytes(v.styleId));

    bootSimulatorRuntime(3);

    if (canUseSameOriginBridge()) {
      setSplitViewOpen(true);
    }

    simState.telemetryTimer = setInterval(refreshTelemetry, 250);
    window.__FUGU_SIM__ = {
      get runtime() {
        return simState.runtime;
      },
      switchSampleGuests,
      renderFramebufferToCanvas,
      bootSimulatorRuntime,
      setSplitViewOpen,
    };
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    const bootPill = $("sim-boot-status");
    if (bootPill) {
      bootPill.textContent = "Boot failed";
      bootPill.setAttribute("data-connected", "false");
    }
    const hint = isNetworkOrFetchError(err)
      ? " Serve this directory over HTTP (e.g. python3 -m http.server) or GitHub Pages."
      : "";
    setStatusBanner("Simulator failed to start: " + msg.replace(/\.$/, "") + "." + hint);
    appendUartLine("[sim] ERROR: " + msg);
  }
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      void initSimulator();
    });
  } else {
    void initSimulator();
  }
}
