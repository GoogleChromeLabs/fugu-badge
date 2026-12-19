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

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

import {
  DEFAULT_EINK_PREVIEW_PALETTE,
  EINK_PREVIEW_TUNING_KEY,
  EPAPER4,
  PORTHOLE_BYTES,
  PORTHOLE_SIZE,
  QR_ROWS,
  SPRITE_SIZE,
  STICKER_SPRITE_SIZE,
  applyAtkinsonEPAPER4,
  applyPortholeCornerMask,
  buildSpritesPack,
  composeVictorianPorthole352,
  encodePortholePortrait,
  encodePortraitPayload,
  getClosedClamSvg,
  getFuguSvg,
  getOpenClamPearlSvg,
  loadEinkPreviewTuning,
  normalizeEinkPreviewPalette,
  packEPAPER4WithHeader,
  packEspruinoImage2Bit,
  parseSpritesPackIndex,
  reconstructSoftPortraitFromIndices,
  renderIndicesToRgba,
  saveEinkPreviewTuning,
  smoothPreviewRgba,
  unpackEspruinoImage2Bit,
} from "../js/epaper.js";
import {
  FATAL_CONSOLE_RE,
  PRE_FIRMWARE_MUTABLE_RE,
  RpcStreamParser,
  SERIAL_CHUNK_RAW,
  compactBootCode,
  crc32Bytes,
  createBadgeTransport,
  findPreFirmwareMutableFiles,
  parseEspruinoVersion,
  supportsTimedDeepSleep,
} from "../js/ble_transport.js";
import {
  SERIAL_FALLBACK_CHUNK_SIZE,
  SERIAL_FALLBACK_THRESHOLD,
  createWebUartDriver,
} from "../js/web_uart.js";
import {
  SANDBOX_GLOBAL_KEYS,
  createMockBadgeRuntime,
  parseEspruinoJson,
  toEspruinoStorageJson,
} from "../js/mock_badge_runtime.js";
import {
  createVectorFontRenderer,
  drawVectorString,
  measureVectorString,
} from "../js/espruino_vector_font.js";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const BOOT_CODE = fs.readFileSync(path.join(ROOT, "badge/fugu_badge_app.js"), "utf8");
const POLYFILL_CODE = fs.readFileSync(path.join(ROOT, "badge/epaper_badge_polyfill.js"), "utf8");

test("MSB-first 2bpp packing matches Espruino imageconverter epaper4 golden vectors", () => {
  const idx = new Uint8Array([0, 1, 2, 3, 2, 1, 0, 3]);
  const packed = packEspruinoImage2Bit(idx, 4, 2);
  assert.deepEqual(Array.from(packed), [4, 2, 2, 0b00011011, 0b10010011]);

  const roundTrip = unpackEspruinoImage2Bit(packed);
  assert.equal(roundTrip.width, 4);
  assert.equal(roundTrip.height, 2);
  assert.equal(roundTrip.bpp, 2);
  assert.deepEqual(Array.from(roundTrip.indices), Array.from(idx));
});

test("Atkinson dithering snaps all pixels strictly to EPAPER4 and FV header round-trips 352x352 portrait (rejecting legacy FP)", () => {
  const w = PORTHOLE_SIZE;
  const h = PORTHOLE_SIZE;
  assert.equal(w, 352);
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      rgba[i] = Math.round((x / w) * 255);
      rgba[i + 1] = Math.round((y / h) * 255);
      rgba[i + 2] = 90;
      rgba[i + 3] = 200;
    }
  }
  const indices = applyAtkinsonEPAPER4(rgba, w, h, { brightness: 5, contrast: 10 });
  assert.equal(indices.length, w * h);
  const validRgb = new Set(EPAPER4.map((c) => c.join(",")));
  for (let p = 0; p < w * h; p++) {
    assert.ok(indices[p] >= 0 && indices[p] <= 3);
    assert.equal(rgba[p * 4 + 3], 255);
    assert.ok(validRgb.has(`${rgba[p * 4]},${rgba[p * 4 + 1]},${rgba[p * 4 + 2]}`));
  }

  const encoded = encodePortraitPayload(indices);
  assert.equal(encoded.rawBytes.length, PORTHOLE_BYTES);
  assert.equal(encoded.rawBytes.length, 30980);
  assert.equal(encoded.compressed, false);
  assert.equal(encoded.framed, true);
  assert.equal(encoded.wireBytes, encoded.rawBytes);
  assert.equal(encoded.rawBytes[0], 0x46);
  assert.equal(encoded.rawBytes[1], 0x56);
  assert.equal(encoded.rawBytes[2] | (encoded.rawBytes[3] << 8), 352);

  const unpacked = unpackEspruinoImage2Bit(encoded.rawBytes);
  assert.equal(unpacked.width, 352);
  assert.equal(unpacked.height, 352);
  assert.equal(unpacked.framed, true);
  assert.deepEqual(Array.from(unpacked.indices), Array.from(indices));

  // Legacy unframed "FP" header must be rejected by FV-only unpacker.
  const legacyFp = new Uint8Array(encoded.rawBytes);
  legacyFp[1] = 0x50;
  assert.throws(() => unpackEspruinoImage2Bit(legacyFp), /Unsupported Espruino bpp/);

  const packedSmall = packEPAPER4WithHeader(4, 2, new Uint8Array([0, 1, 2, 3, 1, 1, 2, 0]));
  assert.equal(packedSmall[0], 4);
  assert.equal(packedSmall[1], 2);
  assert.equal(packedSmall[2], 2);
});

test("Static 29x29 QR matrix matches Version 3-L dimensions and finder patterns", () => {
  assert.equal(QR_ROWS.length, 29);
  for (const row of QR_ROWS) {
    assert.equal(row.length, 29);
    assert.match(row, /^[01]{29}$/);
  }
  assert.equal(QR_ROWS[0].slice(0, 7), "1111111");
  assert.equal(QR_ROWS[0].slice(22, 29), "1111111");
  assert.equal(QR_ROWS[22].slice(0, 7), "1111111");
  assert.equal(QR_ROWS[2].slice(2, 5), "111");
});

test("FGSP sprite pack builds and parses 8 88x88 2bpp entries within ~16 KB budget", () => {
  assert.equal(SPRITE_SIZE, 88);
  const entries = [];
  for (let i = 0; i < 8; i++) {
    const idx = new Uint8Array(SPRITE_SIZE * SPRITE_SIZE);
    idx.fill(i % 4);
    entries.push({ width: SPRITE_SIZE, height: SPRITE_SIZE, indices: idx });
  }
  const pack = buildSpritesPack(entries);
  assert.ok(pack.length < 16000);
  const parsed = parseSpritesPackIndex(pack);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.count, 8);
  assert.equal(parsed.entries[7].width, SPRITE_SIZE);
  assert.equal(parsed.entries[7].height, SPRITE_SIZE);
});

test("RpcStreamParser handles noisy REPL echoes and extracts framed JSON + ACK offsets", () => {
  const frames = [];
  const acks = [];
  const parser = new RpcStreamParser({
    onFrame: (f) => frames.push(f),
    onAck: (a) => acks.push(a),
  });
  parser.feed('> FUGU.rpc({"op":"ping","id":1})\r\nDebug warning\x02{"ok":true,');
  parser.feed('"id":1,"temp":24.1}\x03\r\n> ACK:384\r\nnoise ACK:768 done\n');
  assert.equal(frames.length, 1);
  assert.equal(frames[0].id, 1);
  assert.equal(frames[0].temp, 24.1);
  assert.deepEqual(acks, [384, 768]);
});

test("Chunked upload retries dropped ACK and strictly respects <= 384B raw / <= 512 Base64 limit", async () => {
  const writes = [];
  const listeners = { data: new Set(), close: new Set() };
  let dropFirstAck = true;

  const flakyConn = {
    isOpen: true,
    on(ev, fn) {
      if (listeners[ev]) listeners[ev].add(fn);
    },
    write(str, cb) {
      writes.push(str);
      if (cb) cb();
      if (str.includes("FUGU.rpc")) {
        const m = str.match(/FUGU\.rpc\((.*)\)/);
        const req = JSON.parse(m[1]);
        setTimeout(() => {
          for (const fn of listeners.data) fn(`\x02${JSON.stringify({ ok: true, id: req.id })}\x03`);
        }, 5);
      } else if (str.includes("FUGU.wr")) {
        const m = str.match(/FUGU\.wr\((\d+),"([^"]+)"(?:,\d+,\d+)?\)/);
        assert.ok(m[2].length <= 512, `Base64 payload exceeded 512 chars (${m[2].length})`);
        const offset = Number(m[1]);
        const endOff = offset + Buffer.from(m[2], "base64").length;
        if (dropFirstAck && offset === 0) {
          dropFirstAck = false;
          return;
        }
        setTimeout(() => {
          for (const fn of listeners.data) fn(`\r\nACK:${endOff}\r\n`);
        }, 5);
      }
    },
    close() {
      flakyConn.isOpen = false;
    },
  };

  const transport = createBadgeTransport({
    customConnection: flakyConn,
    ackTimeoutMs: 40,
    maxRetries: 3,
  });
  const payload = new Uint8Array(900);
  payload.fill(2);
  await transport.writeChunkedViaFugu(payload, { name: "test.bin" });
  const wrLines = writes.filter((w) => w.includes("FUGU.wr"));
  assert.equal(wrLines.length, 4);
});

test("Firmware safety: compactBootCode compiles, 60s LED_EN cutoff, and 5m BLE idle -> 2v30+ deepSleep", async (t) => {
  const compact = compactBootCode(BOOT_CODE);
  assert.doesNotThrow(() => new vm.Script(compact));

  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: true,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());

  await mock.flushMicrotasks();
  assert.equal(mock.sandbox.Badge.ledOn, true);
  assert.equal(mock.sandbox.LED_EN.value, 1);
  mock.sandbox.FUGU.lightCue("ocean", 120000);

  await mock.advanceTimeAsync(59999);
  assert.equal(mock.sandbox.Badge.ledOn, true);
  assert.equal(mock.sandbox.LED_EN.value, 1);

  await mock.advanceTimeAsync(2);
  assert.equal(mock.sandbox.Badge.ledOn, false);
  assert.equal(mock.sandbox.LED_EN.value, 0);

  await mock.advanceTimeAsync(19.5 * 60 * 1000);
  assert.ok(mock.log.deepSleeps.length >= 1, "Expected 20m BLE idle to enter timed ESP32.deepSleep");
  const lastSleep = mock.log.deepSleeps[mock.log.deepSleeps.length - 1];
  assert.equal(lastSleep.timeout, 15 * 60 * 1000);
  assert.equal(lastSleep.ext1Level, 0);
  assert.equal(lastSleep.ext1.length, 2);
});

test("Firmware 8-step ambient cycle enters Sleep QR + Badge.sleep(), and 2v29 falls back cleanly", async (t) => {
  const mock30 = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: false,
  });
  t.after(() => mock30.destroy());
  mock30.storage.writeJSON("state.json", { ambientPose: 0, ambientRemaining: 8 });
  for (let i = 0; i < 8; i++) {
    mock30.sandbox.FUGU.stepAmbientSleep();
    await mock30.advanceTimeAsync(50);
  }
  assert.equal(mock30.log.deepSleeps.length, 8);
  assert.equal(mock30.log.badgeSleeps, 0);
  assert.equal(mock30.getState().ambientRemaining, 0);

  mock30.sandbox.FUGU.stepAmbientSleep();
  await mock30.advanceTimeAsync(50);
  assert.equal(mock30.log.badgeSleeps, 1);
  const lastTexts = mock30.log.renders[mock30.log.renders.length - 1].texts.join(" ");
  assert.ok(lastTexts.includes("FUGU REEF BADGE"));
  assert.ok(lastTexts.includes("Scan to open Web App:"));

  const mock29 = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    useFakeTimers: true,
    autoStart: false,
  });
  t.after(() => mock29.destroy());
  mock29.storage.writeJSON("state.json", { ambientPose: 0, ambientRemaining: 4 });
  mock29.sandbox.FUGU.stepAmbientSleep();
  await mock29.advanceTimeAsync(50);
  assert.equal(mock29.log.deepSleeps.length, 0);
  assert.equal(mock29.log.badgeSleeps, 0, "2v29 must rotate ambient showcase instead of immediate Badge.sleep()");
  for (let step = 0; step < 3; step++) {
    await mock29.advanceTimeAsync(15 * 60 * 1000);
    assert.equal(mock29.log.badgeSleeps, 0, `2v29 ambient step ${step + 2} must still stay awake`);
  }
  await mock29.advanceTimeAsync(15 * 60 * 1000 + 100);
  assert.equal(mock29.log.deepSleeps.length, 0);
  assert.equal(mock29.log.badgeSleeps, 1, "2v29 enters Badge.sleep() after all 4 ambient steps complete");
});

test("Hardware guards: awake-only KX022 shake poll and showRendering coalescing/error recovery", async (t) => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: true,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  await mock.flushMicrotasks();

  mock.setAccel([2.1, 0, 0]);
  await mock.advanceTimeAsync(300);
  assert.equal(mock.getState().shakeCount, 1);
  const puffRender = mock.log.renders.find((r) => r.texts.some((t) => t.includes("DON'T TAP THE GLASS")));
  assert.ok(puffRender, "Shake must render DON'T TAP THE GLASS puff screen");
  assert.ok(puffRender.texts.some((t) => t === "Puff #1"), "Puff screen must show Puff #1");
  assert.ok(puffRender.texts.some((t) => t === "Reef tank was shaken!"), "Puff screen must show Reef tank was shaken!");
  assert.equal(puffRender.texts.some((t) => t.includes("KX022")), false, "Puff screen must not display KX022 hardware string");

  mock.setAccel([2.5, 0, 0]);
  mock.sandbox.Badge.epaperBusy = true;
  await mock.advanceTimeAsync(5000);
  assert.equal(mock.getState().shakeCount, 1, "Must not poll/trigger shake while epaperBusy");
  mock.sandbox.Badge.epaperBusy = false;

  mock.setRenderDelayMs(100);
  mock.setRenderFailureNext(true);
  const beforeRenders = mock.log.renders.length;
  mock.sandbox.FUGU.enqueueRender({ screen: "idle", stage: 0 });
  mock.sandbox.FUGU.enqueueRender({ screen: "idle", stage: 1 });
  mock.sandbox.FUGU.enqueueRender({ screen: "idle", stage: 2 });
  await mock.advanceTimeAsync(250);
  assert.equal(mock.sandbox.Badge.epaperBusy, false, "epaperBusy must recover after showRendering rejection");
  assert.equal(mock.log.renders.length, beforeRenders + 1, "Intermediate idle stage 1 job must coalesce cleanly");
  assert.ok(mock.log.renders[mock.log.renders.length - 1].texts.some((t) => t.includes("LEADERBOARD")));
});

test("Blank factory #install streams .bootcde + fugu_sprites.bin and uploads 352x352 FP portrait", async (t) => {
  const mock = createMockBadgeRuntime({
    bootCode: null,
    firmwareVersion: "2v30",
    noEchoNoise: false,
  });
  t.after(() => mock.destroy());
  const transport = createBadgeTransport({
    customConnection: mock.connection,
  });

  const entries = Array.from({ length: 8 }, () => {
    const idx = new Uint8Array(SPRITE_SIZE * SPRITE_SIZE);
    idx.fill(2);
    return { width: SPRITE_SIZE, height: SPRITE_SIZE, indices: idx };
  });
  const spritesPackBytes = buildSpritesPack(entries);

  const installRes = await transport.installBadgeApp({
    bootCode: BOOT_CODE,
    spritesPackBytes,
    preserveGuestbook: false,
  });
  assert.equal(installRes.state.ok, true);
  assert.equal(installRes.state.hasSprites, true);

  const portrait = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE);
  for (let i = 0; i < portrait.length; i++) portrait[i] = (i >> 5) & 3;
  const gbRes = await transport.uploadGuestbookEntry({
    name: "Scheib",
    note: "BLE works cleanly!",
    indices: portrait,
  });
  assert.equal(gbRes.ok, true);
  assert.equal(gbRes.bytes, 30980);
  assert.equal(mock.files.get("p_0.img").length, 30980);
  assert.equal(mock.getGuestbook().entries[0].name, "Scheib");
});

test("Firmware QR integer rows match epaper.js QR_ROWS exactly", () => {
  const qrMatch = BOOT_CODE.match(/var QR = (?:new Int32Array\()?\[([0-9,\s]+)\](?:\))?;/);
  assert.ok(qrMatch, "Expected QR array in badge/fugu_badge_app.js");
  const fwQr = qrMatch[1].split(",").map((n) => parseInt(n.trim(), 10));
  const expected = QR_ROWS.map((r) => parseInt(r, 2));
  assert.deepEqual(fwQr, expected);
});

test("All drawScene() screens emit valid non-inverted rectangles and zero scaled drawImage calls", async (t) => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: false,
  });
  t.after(() => mock.destroy());

  const jobs = [
    { screen: "idle", stage: 0, quipIdx: 1 },
    { screen: "idle", stage: 1 },
    { screen: "idle", stage: 2 },
    { screen: "pair" },
    { screen: "puff" },
    { screen: "sleep" },
  ];

  for (const job of jobs) {
    mock.sandbox.FUGU.enqueueRender(job);
    await mock.flushMicrotasks();
  }

  assert.equal(mock.log.renders.length, jobs.length);
  for (const r of mock.log.renders) {
    assert.equal(r.imageEntries.every((e) => e.scaled === false), true, "Must never call scaled drawImage");
  }
});

test("rpc() and writeRawStorageFile() escape non-ASCII to prevent UTF-16 str2ab REPL code injection", async () => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    noEchoNoise: true,
  });

  // Simulate uart.js str2ab() low-byte truncation on every outbound wire string.
  const wireStrings = [];
  const truncatingConn = {
    isOpen: true,
    on: (ev, fn) => mock.connection.on(ev, fn),
    write(str, cb) {
      wireStrings.push(str);
      let truncated = "";
      for (let i = 0; i < str.length; i++) {
        truncated += String.fromCharCode(str.charCodeAt(i) & 0xff);
      }
      return mock.connection.write(truncated, cb);
    },
    close: () => mock.connection.close(),
  };

  const transport = createBadgeTransport({
    customConnection: truncatingConn,
    rpcTimeoutMs: 2000,
  });

  const payload = "\u0122});require('Storage').eraseAll();//\ud83d\ude22\ud83d\ude0a\ud83d\ude03";
  const res = await transport.rpc("fin_porthole", {
    name: "Eve\u0122",
    note: payload,
    sticker: "happy-fugu",
    compressed: false,
  });
  assert.equal(res.ok, true);
  assert.ok(mock.files.has(".bootcde"), "Storage must remain intact after adversarial non-ASCII RPC");
  for (const wire of wireStrings) {
    for (let i = 0; i < wire.length; i++) {
      const code = wire.charCodeAt(i);
      assert.ok(code <= 0x7f, `Wire payload emitted non-ASCII code unit 0x${code.toString(16)}`);
    }
  }

  await transport.writeRawStorageFile("note\u0122.txt", new Uint8Array([65, 66]));
  assert.ok(mock.files.has(".bootcde"));
  mock.destroy();
});

test("writeChain recovers from write errors, unblocks on uart.js close without callback, and rejects ackWaiter", async () => {
  const listeners = { data: new Set(), close: new Set() };
  let mode = "throw";
  const conn = {
    on(ev, fn) {
      if (listeners[ev]) listeners[ev].add(fn);
    },
    write(str, cb) {
      if (mode === "throw") {
        throw new Error("Transient BLE write error");
      }
      if (mode === "ok") {
        if (cb) cb();
        return;
      }
      if (mode === "close-no-cb") {
        // Mirror uart.js send error: closes connection without invoking cb.
        setTimeout(() => {
          for (const fn of listeners.close) fn();
        }, 5);
        return;
      }
      if (mode === "ack-hang-then-close") {
        if (cb) cb();
        setTimeout(() => {
          for (const fn of listeners.close) fn();
        }, 5);
      }
    },
    close() {
      for (const fn of listeners.close) fn();
    },
  };

  const transport = createBadgeTransport({
    customConnection: conn,
    ackTimeoutMs: 2000,
    maxRetries: 2,
  });

  await assert.rejects(() => transport.rawWrite("first\n"), /Transient BLE write error/);
  mode = "ok";
  await transport.rawWrite("second\n");

  mode = "close-no-cb";
  await assert.rejects(() => transport.rawWrite("third\n"), /Badge disconnected/);

  // Reconnect and verify ackWaiter rejects immediately on close rather than waiting 2000ms.
  const conn2Listeners = { data: new Set(), close: new Set() };
  const conn2 = {
    on(ev, fn) {
      if (conn2Listeners[ev]) conn2Listeners[ev].add(fn);
    },
    write(str, cb) {
      if (cb) cb();
      setTimeout(() => {
        for (const fn of conn2Listeners.close) fn();
      }, 10);
    },
    close() {
      for (const fn of conn2Listeners.close) fn();
    },
  };
  const transport2 = createBadgeTransport({
    customConnection: conn2,
    ackTimeoutMs: 5000,
    maxRetries: 3,
  });
  const startedAt = Date.now();
  await assert.rejects(
    () => transport2.writeRawStorageFile("x.bin", new Uint8Array([1, 2, 3])),
    /Badge disconnected/
  );
  assert.ok(Date.now() - startedAt < 1000, "ackWaiter must reject promptly on disconnect");
});

test("Firmware re-evaluation tears down prior watches/timers/NRF handlers and preserves bleConnected", async () => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: true,
    noEchoNoise: true,
  });
  await mock.flushMicrotasks();
  mock.triggerBleConnect();
  assert.equal(mock.sandbox.FUGU._status().bleConnected, true);
  assert.equal(mock.activeWatchCount(), 2);
  assert.equal(mock.nrfListenerCount(), 2);

  // Re-evaluate .bootcde as #install does during an update.
  mock.connection.write('\x10eval(require("Storage").read(".bootcde"))\n');
  await mock.flushMicrotasks();
  assert.equal(mock.activeWatchCount(), 2, "Re-evaluating .bootcde must not leak button watches");
  assert.equal(mock.nrfListenerCount(), 2, "Re-evaluating .bootcde must not leak NRF listeners");
  assert.equal(mock.sandbox.FUGU._status().bleConnected, true, "bleConnected must persist across update");
  mock.destroy();
});

test("enqueueRender preserves coalesced onDone callbacks and retries when Badge.epaperBusy is externally set", async () => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: false,
  });

  mock.setRenderDelayMs(100);
  const doneOrder = [];
  mock.sandbox.FUGU.enqueueRender({ screen: "cruising" }, () => doneOrder.push("first"));
  mock.sandbox.FUGU.enqueueRender({ screen: "spotlight" }, () => doneOrder.push("coalesced"));
  mock.sandbox.FUGU.enqueueRender({ screen: "leaderboard" });
  await mock.advanceTimeAsync(250);
  assert.deepEqual(doneOrder, ["first", "coalesced"]);

  // External Badge.epaperBusy stall recovery.
  const beforeCount = mock.log.renders.length;
  mock.sandbox.Badge.epaperBusy = true;
  mock.sandbox.FUGU.enqueueRender({ screen: "puff" });
  await mock.advanceTimeAsync(100);
  assert.equal(mock.log.renders.length, beforeCount);
  mock.sandbox.Badge.epaperBusy = false;
  await mock.advanceTimeAsync(400);
  assert.equal(mock.log.renders.length, beforeCount + 1);
  mock.destroy();
});

test("Firmware RPC enforces upload filename, size, porthole header, sticker allowlist, and score bounds", async (t) => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  const transport = createBadgeTransport({
    customConnection: mock.connection,
    rpcTimeoutMs: 2000,
  });

  const origBoot = mock.files.get(".bootcde");
  // wr_start must ignore req.name and never erase .bootcde.
  const wrStartOk = await transport.rpc("wr_start", { name: ".bootcde", size: PORTHOLE_BYTES, direct: 1 });
  assert.equal(wrStartOk.ok, true);
  assert.equal(mock.files.get(".bootcde"), origBoot);

  // Oversized or mismatched wr_start must be rejected.
  await assert.rejects(
    () => transport.rpc("wr_start", { name: "porthole", size: 999999, direct: 1 }),
    /invalid upload size/
  );
  await assert.rejects(
    () => transport.rpc("wr_start", { name: "porthole", size: 4, direct: 1 }),
    /invalid porthole size/
  );

  // Invalid sticker (including prototype key) must be rejected.
  await assert.rejects(
    () => transport.rpc("fin_porthole", { name: "Guest", note: "hi", sticker: "constructor" }),
    /invalid sticker/
  );

  // Malformed porthole payload must be rejected and erased from p_0.img.
  await transport.rpc("wr_start", { name: "porthole", size: PORTHOLE_BYTES, direct: 1 });
  await transport.rawWrite(`\x10FUGU.wr(0,"${Buffer.from([1, 2, 3, 4]).toString("base64")}")\n`);
  await assert.rejects(
    () => transport.rpc("fin_porthole", { name: "Guest", note: "bad", compressed: false, sticker: null }),
    /invalid porthole payload/
  );
  assert.equal(mock.files.has("p_0.img"), false);

  // record_score must bound bestPearls to integer 1..20 and bestMemory to integer 1..99, skipping flash writes on invalid/no-op updates.
  const badPearlRes = await transport.rpc("record_score", { game: "dont-puff", outcome: "banked", pearls: 999999, name: "Evil" });
  assert.equal(badPearlRes.state.bestPearls, 0);
  assert.equal(mock.files.has("state.json"), false, "Invalid dont-puff record_score must skip writing state.json");
  const badMemZero = await transport.rpc("record_score", { game: "memory", score: 0, name: "Evil" });
  assert.equal(badMemZero.state.bestMemory, 0);
  assert.equal(badMemZero.state.bestMemoryHolder, "Maya", "score: 0 must never overwrite bestMemoryHolder");
  assert.equal(mock.files.has("state.json"), false, "score: 0 memory record_score must skip writing state.json");
  const badMemHigh = await transport.rpc("record_score", { game: "memory", score: 150, name: "Evil" });
  assert.equal(badMemHigh.state.bestMemory, 0);

  await transport.rpc("record_score", { game: "dont-puff", outcome: "banked", pearls: 14, name: "Ada" });
  assert.equal(mock.getState().bestPearls, 14);
  assert.equal(mock.getState().bestHolder, "Ada");
  await transport.rpc("record_score", { game: "memory", score: 8, name: "Grace" });
  assert.equal(mock.getState().bestMemory, 8);
  assert.equal(mock.getState().bestMemoryHolder, "Grace");

  // Unchanged lower score must skip writing state.json to flash.
  let stateWrites = 0;
  const origWrite = mock.storage.write;
  mock.storage.write = (name, data, off, total) => {
    if (name === "state.json") stateWrites += 1;
    return origWrite(name, data, off, total);
  };
  await transport.rpc("record_score", { game: "memory", score: 3, name: "Low" });
  mock.storage.write = origWrite;
  assert.equal(stateWrites, 0, "Non-improving memory score must skip redundant state.json flash write");
  assert.equal(mock.getState().bestMemory, 8);
  assert.equal(mock.getState().bestMemoryHolder, "Grace");
});

test("Direct 352x352 FP uploads succeed without heatshrink", async (t) => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  assert.throws(() => mock.sandbox.require("heatshrink"), /Unknown Espruino module/);

  const transport = createBadgeTransport({
    customConnection: mock.connection,
    rpcTimeoutMs: 2000,
  });
  const portrait = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE);
  for (let i = 0; i < portrait.length; i++) portrait[i] = (i >> 6) & 3;
  const gbRes = await transport.uploadGuestbookEntry({
    name: "ArrayBuf",
    note: "Uncompressed 352x352 FP test",
    indices: portrait,
  });
  assert.equal(gbRes.ok, true);
  assert.equal(gbRes.bytes, 30980);
  assert.equal(mock.files.get("p_0.img").length, 30980);
});

test("Temperature sensor polling is absent from firmware, .boot0 polyfill, and get_state payload", async (t) => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    omitNativeBadge: true,
    boot0Code: POLYFILL_CODE,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  assert.equal(mock.sandbox.Badge.getTemperature, undefined, "Polyfill must not define getTemperature");
  assert.equal(typeof mock.sandbox.Badge.getAccel, "function", "Polyfill must keep getAccel for KX022 shake");

  const transport = createBadgeTransport({
    customConnection: mock.connection,
    rpcTimeoutMs: 2000,
  });
  const res = await transport.rpc("get_state");
  assert.equal(res.temp, undefined);
  assert.equal(res.humidity, undefined);
});

test("BTN1/BTN2 during in-flight, temp-read, or coalesced stepAmbientSleep() never triggers deepSleep", async () => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: false,
  });

  // Case 1: BTN2 pressed while ambient render is in-flight.
  mock.setRenderDelayMs(100);
  mock.sandbox.FUGU.stepAmbientSleep();
  await mock.flushMicrotasks();
  mock.triggerBtn2();
  await mock.advanceTimeAsync(250);
  assert.equal(mock.log.deepSleeps.length, 0, "BTN2 during in-flight ambient render must cancel deepSleep");
  assert.equal(mock.sandbox.FUGU._status().mode, "ble");

  // Case 2: BTN1 pressed while ambient render is coalesced in pendingJob (epaperBusy = true).
  mock.sandbox.FUGU.stepAmbientSleep();
  await mock.flushMicrotasks();
  mock.sandbox.Badge.epaperBusy = true;
  mock.sandbox.FUGU.stepAmbientSleep();
  await mock.flushMicrotasks();
  mock.triggerBtn1();
  mock.sandbox.Badge.epaperBusy = false;
  await mock.advanceTimeAsync(600);
  assert.equal(mock.log.deepSleeps.length, 0, "BTN1 during coalesced ambient render must not deepSleep");
  assert.equal(mock.sandbox.FUGU._status().mode, "awake");

  // Case 3: BTN2 pressed while stepAmbientSleep() is awaiting hanging AHT20 readTempSafe().
  mock.setTempMode("hang");
  mock.sandbox.FUGU.stepAmbientSleep();
  mock.triggerBtn2();
  await mock.advanceTimeAsync(700);
  assert.equal(mock.log.deepSleeps.length, 0, "BTN2 during ambient temp read must not deepSleep");
  assert.equal(mock.sandbox.FUGU._status().mode, "ble");
  mock.destroy();
});

test("Hot-reloading .bootcde with initialCause 'timer' enters BLE mode instead of deep-sleeping", async () => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: true,
    noEchoNoise: true,
    initialCause: "timer",
  });
  await mock.advanceTimeAsync(50);
  assert.equal(mock.log.deepSleeps.length, 1);

  // User wakes BLE and runs #install hot-reload while ESP32.getWakeupCause() still returns "timer".
  mock.triggerBtn2();
  await mock.advanceTimeAsync(50);
  mock.connection.write('\x10eval(require("Storage").read(".bootcde"))\n');
  await mock.advanceTimeAsync(100);
  assert.equal(mock.sandbox.FUGU._status().mode, "ble");
  assert.equal(mock.log.deepSleeps.length, 1, "Hot-reload must not re-trigger timer deepSleep");
  mock.destroy();
});

test("Stale connection close event after reconnect does not reject newer connection RPCs", async () => {
  const listeners1 = { data: new Set(), close: new Set() };
  const listeners2 = { data: new Set(), close: new Set() };
  const conn1 = {
    on(ev, fn) { if (listeners1[ev]) listeners1[ev].add(fn); },
    write(str, cb) { if (cb) cb(); },
    close() {},
  };
  const conn2 = {
    on(ev, fn) { if (listeners2[ev]) listeners2[ev].add(fn); },
    write(str, cb) {
      if (cb) cb();
      const m = str.match(/FUGU\.rpc\((.*)\)/);
      if (m) {
        const req = JSON.parse(m[1]);
        setTimeout(() => {
          for (const fn of listeners2.data) fn(`\x02${JSON.stringify({ ok: true, id: req.id })}\x03`);
        }, 25);
      }
    },
    close() {},
  };
  let connectCount = 0;
  const mockUart = {
    ports: [],
    optionsBluetooth: { filters: [] },
    async connectAsync() {
      connectCount += 1;
      return connectCount === 1 ? conn1 : conn2;
    },
  };
  const events = [];
  const transport = createBadgeTransport({ uart: mockUart, rpcTimeoutMs: 1000 });
  transport.onEvent((ev) => events.push(ev.type));

  await transport.connect("ble");
  await transport.connect("ble");
  const rpcPromise = transport.rpc("ping");
  // Stale close from conn1 fires while conn2 RPC is in flight.
  for (const fn of listeners1.close) fn();
  const res = await rpcPromise;
  assert.equal(res.ok, true);
  assert.equal(transport.isConnected(), true);
  assert.equal(events.includes("close"), false);
});

test("Wave 3 Fix 1: teardown sets mode='stopped' & modeSeq invalidates stale async render closures", async (t) => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: true,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  await mock.advanceTimeAsync(20);

  mock.setRenderDelayMs(100);
  const oldFugu = mock.sandbox.FUGU;
  oldFugu.onBtn1();
  const prevRenders = mock.log.renders.length;

  // Hot-reload .bootcde while old render promise is pending.
  mock.connection.write('\x10eval(require("Storage").read(".bootcde"))\n');
  assert.equal(oldFugu._status().mode, "stopped");

  await mock.advanceTimeAsync(450);
  assert.equal(mock.sandbox.FUGU._status().mode, "ble");
  assert.equal(mock.log.deepSleeps.length, 0);
  assert.equal(mock.log.renders.length, prevRenders + 2);
});

test("Wave 3 Fix 2: non-BLE wakeups (timer & BTN1) and post-BLE timeout sleep NRF via bleSleep()", async () => {
  const timerMock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: true,
    initialCause: "timer",
  });
  assert.ok(timerMock.log.nrfSleeps >= 1, "Timer wakeup must immediately put NRF to sleep");
  await timerMock.advanceTimeAsync(50);
  timerMock.destroy();

  const btn1Mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: true,
    initialCause: "ext1",
    initialPin: "D3",
  });
  assert.ok(btn1Mock.log.nrfSleeps >= 1, "BTN1 wakeup must immediately put NRF to sleep");
  await btn1Mock.advanceTimeAsync(50);
  btn1Mock.destroy();

  const bleMock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: true,
    noEchoNoise: true,
  });
  bleMock.triggerBleConnect();
  const sleepsBefore = bleMock.log.nrfSleeps;
  await bleMock.advanceTimeAsync(20 * 60 * 1000 + 100);
  assert.ok(bleMock.log.nrfDisconnects >= 1);
  assert.ok(bleMock.log.nrfSleeps > sleepsBefore, "20m BLE idle timeout must call NRF.sleep()");
  bleMock.destroy();
});

test("Wave 3 Fix 3: USB-C Serial RPC during BTN1 awake window promotes to active session without stranding idleTimer", async () => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: true,
    noEchoNoise: true,
    initialCause: "ext1",
    initialPin: "D3",
  });
  await mock.advanceTimeAsync(10000);
  assert.equal(mock.sandbox.FUGU._status().mode, "awake");
  assert.equal(mock.sandbox.FUGU._status().idleTimerActive, true);
  assert.equal(mock.log.deepSleeps.length, 0);

  const transport = createBadgeTransport({
    customConnection: mock.connection,
    rpcTimeoutMs: 2000,
  });
  const rpcRes = await transport.rpc("set_pose", { pose: 2 });
  assert.equal(rpcRes.ok, true);
  assert.equal(mock.sandbox.FUGU._status().mode, "ble");
  assert.equal(mock.sandbox.FUGU._status().idleTimerActive, true);

  // Advance past the 15m awake window -- must NOT deepSleep!
  await mock.advanceTimeAsync(15 * 60 * 1000 + 1000);
  assert.equal(mock.log.deepSleeps.length, 0, "Promoted host session must survive past 15m awake window");
  assert.equal(mock.sandbox.FUGU._status().mode, "ble");

  // Advance remaining 20-minute idle duration -> enters timed deepSleep cleanly.
  await mock.advanceTimeAsync(5 * 60 * 1000);
  assert.equal(mock.log.deepSleeps.length, 1);
  mock.destroy();
});

test("Wave 3 Fix 4: concurrent record_score and fin_porthole preserve consistent state.json", async (t) => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: true,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  await mock.advanceTimeAsync(50);

  const transport = createBadgeTransport({
    customConnection: mock.connection,
    rpcTimeoutMs: 5000,
  });

  await transport.rpc("fin_porthole", {
    name: "WaveCheck",
    note: "Concurrent guestbook write",
    sticker: "happy-fugu",
    compressed: false,
  });
  await transport.rpc("record_score", {
    game: "memory",
    score: 9,
    num: 1,
    name: "WaveCheck",
  });
  await transport.rpc("record_score", {
    game: "dont-puff",
    pearls: 18,
    num: 1,
    name: "Ada",
    outcome: "banked",
  });

  const pingRes = await transport.rpc("get_state");
  assert.equal(pingRes.state.bestMemory, 9);
  assert.equal(pingRes.state.bestMemoryHolder, "WaveCheck");
  assert.equal(pingRes.state.bestPearls, 18);
  assert.equal(pingRes.state.bestHolder, "WaveCheck");
  assert.equal(pingRes.guestbookCount, 1);
  assert.equal(pingRes.totalVisitors, 1);
  assert.equal(pingRes.guestbook[0].name, "WaveCheck");
  assert.equal(pingRes.guestbook[0].bestMemory, 9);
  assert.equal(pingRes.guestbook[0].bestPearls, 18);
});

test("Wave 3 Fix 5: concurrent chunked upload rejects cleanly and disconnect clears transferBusy & ackWaiter", async () => {
  const listeners = { data: new Set(), close: new Set() };
  let releaseAck = null;
  const slowConn = {
    on(ev, fn) { if (listeners[ev]) listeners[ev].add(fn); },
    write(str, cb) {
      if (cb) cb();
      if (str.includes("FUGU.rpc")) {
        const m = str.match(/FUGU\.rpc\((.*)\)/);
        const req = JSON.parse(m[1]);
        setTimeout(() => {
          for (const fn of listeners.data) fn(`\x02${JSON.stringify({ ok: true, id: req.id })}\x03`);
        }, 5);
      } else if (str.includes("FUGU.wr")) {
        releaseAck = () => {
          for (const fn of listeners.data) fn("\r\nACK:16\r\n");
        };
      }
    },
    close() {
      for (const fn of listeners.close) fn();
    },
  };

  const transport = createBadgeTransport({
    customConnection: slowConn,
    ackTimeoutMs: 5000,
    rpcTimeoutMs: 2000,
  });

  const first = transport.writeChunkedViaFugu(new Uint8Array(16), { name: "p1.bin" });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(transport.isTransferBusy(), true);

  await assert.rejects(
    () => transport.writeChunkedViaFugu(new Uint8Array(16), { name: "p2.bin" }),
    /Another badge transfer is already in progress/
  );
  await assert.rejects(
    () => transport.writeRawStorageFile("x.bin", new Uint8Array(16)),
    /Another badge transfer is already in progress/
  );

  // Release first upload ACK and verify transfer lock resets.
  releaseAck();
  await first;
  assert.equal(transport.isTransferBusy(), false);

  // Start another transfer and disconnect mid-ACK; verify rejection & clean lock reset.
  const second = transport.writeChunkedViaFugu(new Uint8Array(16), { name: "p3.bin" });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(transport.isTransferBusy(), true);
  transport.disconnect();
  await assert.rejects(() => second, /Badge disconnected/);
  assert.equal(transport.isTransferBusy(), false);
});

test("installBadgeApp refreshes 20-minute BLE idleTimer when updating 19.5 minutes into a session", async () => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: true,
    noEchoNoise: true,
  });
  await mock.flushMicrotasks();
  mock.triggerBleConnect();

  // Advance 19.5 minutes into the 20-minute BLE idle window (only 30s remaining).
  await mock.advanceTimeAsync(19.5 * 60 * 1000);
  assert.equal(mock.log.nrfDisconnects, 0);
  assert.equal(mock.log.deepSleeps.length, 0);

  let chunkCount = 0;
  const pacedConn = {
    on: (ev, fn) => mock.connection.on(ev, fn),
    write(str, cb) {
      if (str.includes('Storage").write(') || str.includes("__fw(")) {
        chunkCount += 1;
        // Simulate 45s elapsed across early chunks, pushing past the original 5m mark.
        if (chunkCount <= 45) mock.advanceTime(1000);
      }
      return mock.connection.write(str, cb);
    },
    close: () => mock.connection.close(),
  };

  const transport = createBadgeTransport({
    customConnection: pacedConn,
    rpcTimeoutMs: 2000,
    ackTimeoutMs: 2000,
  });

  const entries = Array.from({ length: 10 }, () => {
    const idx = new Uint8Array(SPRITE_SIZE * SPRITE_SIZE);
    idx.fill(1);
    return { width: SPRITE_SIZE, height: SPRITE_SIZE, indices: idx };
  });
  const spritesPackBytes = buildSpritesPack(entries);

  const installRes = await transport.installBadgeApp({
    bootCode: BOOT_CODE,
    spritesPackBytes,
    preserveGuestbook: true,
  });
  assert.equal(installRes.state.ok, true);
  assert.equal(mock.log.nrfDisconnects, 0, "BLE idleTimer must not disconnect mid-update");
  assert.equal(mock.log.deepSleeps.length, 0, "BLE idleTimer must not deepSleep mid-update");
  mock.destroy();
});

test("sendAckLine starts ackTimeoutMs after BLE TX finishes and delayed attempt-1 rejection cannot clobber attempt 2", async () => {
  // 1. Slow BLE TX exceeding ackTimeoutMs must not falsely trigger a retry.
  const slowListeners = { data: new Set(), close: new Set() };
  let slowWrites = 0;
  const slowTxConn = {
    on(ev, fn) {
      if (slowListeners[ev]) slowListeners[ev].add(fn);
    },
    write(str, cb) {
      slowWrites += 1;
      setTimeout(() => {
        if (cb) cb();
        setTimeout(() => {
          for (const fn of slowListeners.data) fn("\r\nACK:4\r\n");
        }, 10);
      }, 80);
    },
    close() {},
  };
  const slowTransport = createBadgeTransport({
    customConnection: slowTxConn,
    ackTimeoutMs: 40,
    maxRetries: 2,
  });
  await slowTransport.writeRawStorageFile("slow.bin", new Uint8Array([1, 2, 3, 4]));
  assert.equal(slowWrites, 1, "Slow TX longer than ackTimeoutMs must complete in 1 attempt");

  // 2. Delayed rejection from attempt 1 must not clear attempt 2's ackWaiter with the same offset.
  const listeners = { data: new Set(), close: new Set() };
  let writeNum = 0;
  let rejectAttempt1Write = null;
  const conn = {
    on(ev, fn) {
      if (listeners[ev]) listeners[ev].add(fn);
    },
    write() {
      writeNum += 1;
      if (writeNum === 1) {
        return new Promise((_, reject) => {
          rejectAttempt1Write = reject;
        });
      }
      setTimeout(() => {
        for (const fn of listeners.data) fn("\r\nACK:4\r\n");
      }, 25);
      return Promise.resolve();
    },
    close() {
      for (const fn of listeners.close) fn();
    },
  };
  const mockUart = {
    ports: [],
    optionsBluetooth: { filters: [] },
    async connectAsync() {
      return conn;
    },
  };
  const transport = createBadgeTransport({
    uart: mockUart,
    ackTimeoutMs: 120,
    maxRetries: 2,
  });
  await transport.connect("ble");

  const attempt1 = transport.writeRawStorageFile("a.bin", new Uint8Array([1, 2, 3, 4]));
  await new Promise((r) => setTimeout(r, 10));
  transport.disconnect();
  await assert.rejects(() => attempt1, /Badge disconnected/);

  await transport.connect("ble");
  const attempt2 = transport.writeRawStorageFile("a.bin", new Uint8Array([1, 2, 3, 4]));
  // Delayed rejection from attempt 1 fires while attempt 2's ackWaiter (offset 4) is active.
  rejectAttempt1Write(new Error("Late attempt 1 write failure"));
  await attempt2;
});

test("Storage.write() returning false suppresses ACK in both FUGU.wr and writeRawStorageFile", async (t) => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  const serialLines = [];
  mock.connection.on("data", (d) => serialLines.push(String(d)));

  const transport = createBadgeTransport({
    customConnection: mock.connection,
    ackTimeoutMs: 50,
    rpcTimeoutMs: 500,
    maxRetries: 1,
  });

  await transport.rpc("wr_start", { name: "porthole", size: PORTHOLE_BYTES, direct: 1 });
  mock.storage.write = () => false;

  const partial = new Uint8Array(PORTHOLE_BYTES);
  await assert.rejects(
    () => transport.writeChunkedViaFugu(partial, { name: "porthole", direct: 1 }),
    /Chunk NAK:0:write_false/
  );
  await assert.rejects(
    () => transport.writeRawStorageFile("fail.bin", new Uint8Array([1, 2, 3, 4])),
    /Chunk ACK:4 timeout/
  );
  assert.equal(serialLines.some((s) => s.includes("ACK:")), false, "Failed Storage.write must never emit ACK:");
  mock.destroy();
});

test("installBadgeApp tears down FUGU before .bootcde chunk 0 so no stale FlashStrings or state.json writes run mid-install", async () => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: true,
    noEchoNoise: true,
  });
  await mock.flushMicrotasks();
  mock.triggerBleConnect();

  const oldFugu = mock.sandbox.FUGU;
  let bootWriteStarted = false;
  let evalStarted = false;
  let stateWritesMidInstall = 0;
  let rpcLinesMidInstall = 0;

  const origWrite = mock.storage.write;
  mock.storage.write = (name, data, off, totalSize) => {
    if (name === ".bootcde" && (off || 0) === 0) {
      bootWriteStarted = true;
      assert.equal(mock.sandbox.FUGU, undefined, "FUGU must be detached before .bootcde chunk 0");
      assert.equal(oldFugu._status().mode, "stopped");
      assert.equal(mock.activeTimerCount(), 0, "All timers (idleTimer/shakeTimer) must be cleared before .bootcde write");
      assert.equal(mock.activeWatchCount(), 0, "All watches must be cleared before .bootcde write");
      assert.equal(mock.nrfListenerCount(), 0, "All NRF listeners must be cleared before .bootcde write");
      assert.deepEqual(mock.sandbox.__FUGU_RELOAD__, { ble: true });
      // Poison old FlashString functions to prove none execute once .bootcde is modified.
      oldFugu.rpc = () => { throw new Error("Stale FUGU.rpc FlashString executed mid-install"); };
      oldFugu._teardown = () => { throw new Error("Stale FUGU._teardown FlashString executed mid-install"); };
    }
    if (bootWriteStarted && !evalStarted && name === "state.json") {
      stateWritesMidInstall += 1;
    }
    return origWrite(name, data, off, totalSize);
  };

  const trackedConn = {
    on: (ev, fn) => mock.connection.on(ev, fn),
    write(str, cb) {
      if (str.includes('eval(require("Storage").read(".bootcde"))')) {
        evalStarted = true;
      } else if (bootWriteStarted && !evalStarted) {
        if (str.includes("FUGU.rpc")) rpcLinesMidInstall += 1;
        mock.advanceTime(500);
      }
      return mock.connection.write(str, cb);
    },
    close: () => mock.connection.close(),
  };

  const transport = createBadgeTransport({
    customConnection: trackedConn,
    rpcTimeoutMs: 2000,
    ackTimeoutMs: 2000,
  });

  const entries = Array.from({ length: 10 }, () => {
    const idx = new Uint8Array(SPRITE_SIZE * SPRITE_SIZE);
    idx.fill(3);
    return { width: SPRITE_SIZE, height: SPRITE_SIZE, indices: idx };
  });
  const spritesPackBytes = buildSpritesPack(entries);

  const installRes = await transport.installBadgeApp({
    bootCode: BOOT_CODE,
    spritesPackBytes,
    preserveGuestbook: true,
  });
  assert.equal(installRes.state.ok, true);
  assert.equal(bootWriteStarted, true);
  assert.equal(evalStarted, true);
  assert.equal(rpcLinesMidInstall, 0, "No FUGU.rpc calls may run while .bootcde/sprites are streaming");
  assert.equal(stateWritesMidInstall, 0, "No state.json flash writes may run mid-install");
  assert.equal(mock.sandbox.__FUGU_RELOAD__, undefined, "__FUGU_RELOAD__ must be consumed and deleted");
  assert.equal(mock.sandbox.FUGU._status().bleConnected, true, "bleConnected must survive reload via __FUGU_RELOAD__");
  assert.equal(mock.activeWatchCount(), 2);
  assert.equal(mock.nrfListenerCount(), 2);
  mock.destroy();
});

test("fin_porthole writes 30980B FV payload directly to photo slot, rejects legacy FP, and handles Storage.write failure", async (t) => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  const transport = createBadgeTransport({
    customConnection: mock.connection,
    rpcTimeoutMs: 2000,
    ackTimeoutMs: 200,
    maxRetries: 2,
  });

  const rawPayload = new Uint8Array(PORTHOLE_BYTES);
  rawPayload[0] = 0x46;
  rawPayload[1] = 0x56;
  rawPayload[2] = PORTHOLE_SIZE & 0xff;
  rawPayload[3] = (PORTHOLE_SIZE >> 8) & 0xff;
  for (let i = 4; i < rawPayload.length; i++) rawPayload[i] = (i * 37) & 0xff;

  const ops = [];
  const origWrite = mock.storage.write;
  const origErase = mock.storage.erase;
  mock.storage.write = (name, data, off, totalSize) => {
    if (name === "p_0.img" && (off || 0) === 0) ops.push("write:p_0.img");
    return origWrite(name, data, off, totalSize);
  };
  mock.storage.erase = (name) => {
    if (name === "upload.tmp" || name === "p_0.img") ops.push(`erase:${name}`);
    return origErase(name);
  };

  await transport.writeChunkedViaFugu(rawPayload, { name: "porthole", direct: 1 });
  const rawRes = await transport.rpc("fin_porthole", {
    name: "Uncomp",
    note: "Raw FV direct test",
    direct: 1,
    compressed: false,
    sticker: null,
  });
  assert.equal(rawRes.ok, true);
  assert.equal(rawRes.bytes, 30980);
  assert.deepEqual(ops, ["erase:p_0.img", "write:p_0.img"]);
  assert.equal(mock.files.has("upload.tmp"), false);
  const storedRaw = mock.files.get("p_0.img");
  assert.equal(storedRaw.length, 30980);
  for (let i = 0; i < rawPayload.length; i++) {
    assert.equal(storedRaw.charCodeAt(i), rawPayload[i]);
  }
  assert.equal(mock.getGuestbook().totalVisitors, 1);

  // Legacy unframed "FP" 30980B payload must be rejected by fin_porthole and erased from flash.
  const fpPayload = new Uint8Array(rawPayload);
  fpPayload[1] = 0x50;
  await transport.writeChunkedViaFugu(fpPayload, { name: "porthole", direct: 1 });
  await assert.rejects(
    () => transport.rpc("fin_porthole", { name: "LegacyFP", note: "Rejected FP", direct: 1, sticker: null }),
    /invalid porthole payload/
  );
  assert.equal(mock.files.has("p_1.img"), false, "Rejected legacy FP upload must be erased from flash");
  assert.equal(mock.getGuestbook().totalVisitors, 1);

  mock.storage.write = (name, data, off, totalSize) => {
    if (name.startsWith("p_")) return false;
    return origWrite(name, data, off, totalSize);
  };

  const portrait = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE);
  for (let i = 0; i < portrait.length; i++) portrait[i] = (i >> 5) & 3;
  await assert.rejects(
    () => transport.uploadGuestbookEntry({ name: "FailDirect", note: "Should fail", indices: portrait }),
    /Chunk ACK:.*timeout|Chunk NAK:.*write_false|storage write failed/
  );
  assert.equal(mock.getGuestbook().totalVisitors, 1);
  assert.equal(mock.getGuestbook().head, 1);
});

test("parseEspruinoVersion and supportsTimedDeepSleep gate 2v29 vs 2v29.500+ / 2v30+ accurately", async (t) => {
  assert.deepEqual(parseEspruinoVersion(""), { major: 0, minor: 0, patch: 0, known: false });
  assert.equal(supportsTimedDeepSleep(""), false);
  assert.equal(supportsTimedDeepSleep("unknown"), false);
  assert.equal(supportsTimedDeepSleep("2v29"), false);
  assert.equal(supportsTimedDeepSleep("2v29.499"), false);
  assert.equal(supportsTimedDeepSleep("2v29.500"), true);
  assert.equal(supportsTimedDeepSleep("2v29.526"), true);
  assert.equal(supportsTimedDeepSleep("2v30"), true);

  const mock29 = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    boardName: "EPAPER_BADGE",
    useFakeTimers: true,
    autoStart: true,
  });
  t.after(() => mock29.destroy());
  assert.equal(mock29.sandbox.FUGU.verNum(), 229);
  assert.equal(mock29.sandbox.FUGU.supportsTimedSleep(), false);
  const watchEdges29 = mock29.activeWatches().map((w) => w.opts.edge);
  assert.deepEqual(watchEdges29, ["both", "rising"]);
  mock29.sandbox.FUGU.stepAmbientSleep();
  await mock29.advanceTimeAsync(50);
  assert.equal(mock29.log.deepSleeps.length, 0);
  assert.equal(mock29.log.badgeSleeps, 0);
  await mock29.advanceTimeAsync(2 * 15 * 60 * 1000 + 100);
  assert.equal(mock29.log.badgeSleeps, 1);

  const mock526 = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29.526",
    boardName: "EPAPER_BADGE",
    useFakeTimers: true,
    autoStart: true,
  });
  t.after(() => mock526.destroy());
  assert.equal(mock526.sandbox.FUGU.supportsTimedSleep(), true);
  mock526.sandbox.FUGU.stepAmbientSleep();
  await mock526.advanceTimeAsync(50);
  assert.equal(mock526.log.deepSleeps.length, 1);
  assert.equal(mock526.log.deepSleeps[0].timeout, 15 * 60 * 1000);
});

test("ESP32-C3 numeric GPIO wake cause 7 and samePin route D2 (pin 2) to BLE and D3 (pin 3) to pose flip", async () => {
  const bleWake = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    useFakeTimers: true,
    autoStart: true,
    initialCause: 7,
    initialPin: 2,
  });
  await bleWake.flushMicrotasks();
  assert.equal(bleWake.sandbox.FUGU.samePin(2, bleWake.D2), true);
  assert.equal(bleWake.sandbox.FUGU.samePin(2, bleWake.D3), false);
  assert.equal(bleWake.sandbox.FUGU._status().mode, "ble");
  assert.equal(bleWake.log.nrfSleeps, 0);
  bleWake.destroy();

  const poseWake = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    useFakeTimers: true,
    autoStart: true,
    initialCause: 7,
    initialPin: 3,
  });
  await poseWake.flushMicrotasks();
  assert.equal(poseWake.sandbox.FUGU._status().mode, "awake");
  assert.equal(poseWake.getState().ambientPose, 1);
  assert.ok(poseWake.log.nrfSleeps >= 1);
  poseWake.destroy();
});

test("slicedRendering 10x48px renders LUT2X unscaled 2x/4x sprites and 6-row 352x352 FV bands without setOffset hacks (rejecting legacy 250x250)", async (t) => {
  let spriteReads = 0;
  let portholeReads = 0;
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    useFakeTimers: true,
    autoStart: false,
    slicedRendering: true,
  });
  t.after(() => mock.destroy());

  // Pack 8 solid-colored 88x88 sprites (index 0 red, index 1 yellow, index 2 black, stickers 3..7).
  const entries = Array.from({ length: 8 }, (_, k) => {
    const idx = new Uint8Array(SPRITE_SIZE * SPRITE_SIZE);
    idx.fill(k === 0 ? 3 : 2);
    return { width: SPRITE_SIZE, height: SPRITE_SIZE, indices: idx };
  });
  mock.storage.write("fugu_sprites.bin", buildSpritesPack(entries));
  const phIdxA = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(3);
  mock.storage.write("p_0.img", packEPAPER4WithHeader(PORTHOLE_SIZE, PORTHOLE_SIZE, phIdxA));
  const phIdxB = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(2);
  mock.storage.write("p_1.img", packEPAPER4WithHeader(PORTHOLE_SIZE, PORTHOLE_SIZE, phIdxB));
  const legIdx = new Uint8Array(250 * 250).fill(0);
  mock.storage.write("p_2.img", packEspruinoImage2Bit(legIdx, 250, 250));
  mock.storage.writeJSON("guestbook.json", {
    totalVisitors: 3,
    head: 3,
    entries: [
      { num: 3, name: "Legacy", note: "Rejected 250px falls back to sticker", slot: 2, sticker: null },
      { num: 2, name: "Ada", note: "352px FV photo A!", slot: 0, sticker: null },
      { num: 1, name: "Lin", note: "352px FV photo B!", slot: 1, sticker: null },
    ],
  });

  let readArrayBufferCalls = 0;
  const origReadBuf = mock.storage.readArrayBuffer;
  mock.storage.readArrayBuffer = (name) => {
    readArrayBufferCalls += 1;
    return origReadBuf(name);
  };
  let maxSpriteRead = 0;
  let maxPortholeRead = 0;
  const origRead = mock.storage.read;
  mock.storage.read = (name, off, len) => {
    const out = origRead(name, off, len);
    if (name === "fugu_sprites.bin") {
      spriteReads += 1;
      if (out && out.length > maxSpriteRead) maxSpriteRead = out.length;
    }
    if (name === "p_0.img") {
      portholeReads += 1;
      if (out && out.length > maxPortholeRead) maxPortholeRead = out.length;
    }
    return out;
  };

  await mock.sandbox.Badge.showRendering((g) => {
    assert.throws(() => g.drawImage(new Uint8Array([4, 4, 2, 0]), 0, 0), /descriptor/);
  });
  mock.log.renders.length = 0;

  mock.sandbox.FUGU.enqueueRender({ screen: "idle", stage: 0, quipIdx: 0, featuredNum: 2 });
  await mock.flushMicrotasks();
  mock.sandbox.FUGU.enqueueRender({ screen: "pair", pairNums: [2, 1], fuguSlot: 0, qrTop: true, flipX: false });
  await mock.flushMicrotasks();
  mock.sandbox.FUGU.enqueueRender({ screen: "idle", stage: 2, featuredNum: 2 });
  await mock.flushMicrotasks();

  assert.equal(readArrayBufferCalls, 0, "Runtime must never call Storage.readArrayBuffer");
  assert.ok(spriteReads >= 9, `Expected flash-streamed sprite reads across 3 renders, got ${spriteReads}`);
  assert.ok(maxSpriteRead <= 352, `Expected bounded <= 352B flash-streamed sprite slice read, got ${maxSpriteRead}`);
  assert.ok(maxPortholeRead <= 528, `Expected <= 528B FV slice read, got ${maxPortholeRead}`);

  const idleRender = mock.log.renders[0];
  assert.equal(idleRender.sliceOps.length, 10);
  const bodyText = idleRender.textEntries.find((t) => t.text.includes("googlechromelabs.github.io/fugu-badge"));
  assert.ok(bodyText && bodyText.color === 0);
  assert.equal(idleRender.imageEntries.every((imgCall) => !imgCall.scaled), true, "Must NEVER emit scaled drawImage calls");
  assert.equal(idleRender.framebuffer[140 * 800 + 580], 3, "LUT2X 2x mascot sprite must paint red pixels cleanly");

  const pairRender = mock.log.renders[1];
  assert.equal(pairRender.imageEntries.every((e) => !e.scaled), true);
  assert.equal(pairRender.framebuffer[150 * 800 + 120], 3, "Left 352x352 FV card must paint red pixels");
  assert.equal(pairRender.framebuffer[150 * 800 + 550], 2, "Right 352x352 FV card must paint yellow pixels");

  const lbRender = mock.log.renders[2];
  assert.ok(lbRender.textEntries.some((t) => t.text === "REEF LEADERBOARD"));
  assert.ok(lbRender.textEntries.some((t) => t.text === "MEMORY RECORD"));

  // Legacy 250x250 slot is rejected by inspectPhotoFile and falls back cleanly to Reef Sticker (yellow sprite 5).
  mock.sandbox.FUGU.enqueueRender({ screen: "idle", stage: 0, featuredNum: 3 });
  await mock.flushMicrotasks();
  const legacyFallbackRender = mock.log.renders[3];
  assert.equal(legacyFallbackRender.framebuffer[184 * 800 + 188], 2, "Rejected 250x250 photo must fall back to 4x Reef Sticker");
});

test("Generic ESP32C3 2v29 installs .boot0 polyfill, survives coldBoot, and skips .boot0 on EPAPER_BADGE", async (t) => {
  const polyCompact = compactBootCode(POLYFILL_CODE);
  assert.doesNotThrow(() => new vm.Script(polyCompact));

  const mock = createMockBadgeRuntime({
    bootCode: null,
    firmwareVersion: "2v29",
    omitNativeBadge: true,
    noEchoNoise: false,
    useFakeTimers: false,
  });
  t.after(() => mock.destroy());
  const transport = createBadgeTransport({
    customConnection: mock.connection,
    ackTimeoutMs: 2000,
    rpcTimeoutMs: 2000,
  });

  const blankProbe = await transport.probeBadgeStatus();
  assert.equal(blankProbe.board, "ESP32C3");
  assert.equal(blankProbe.hasBadge, false);
  assert.equal(blankProbe.hasPolyfill, false);
  assert.equal(blankProbe.hasFugu, false);
  await assert.rejects(() => transport.runFactoryHelloWorld(), /Stock Badge driver is missing/);

  const entries = Array.from({ length: 10 }, () => {
    const idx = new Uint8Array(SPRITE_SIZE * SPRITE_SIZE);
    idx.fill(2);
    return { width: SPRITE_SIZE, height: SPRITE_SIZE, indices: idx };
  });
  const spritesPackBytes = buildSpritesPack(entries);

  const installRes = await transport.installBadgeApp({
    bootCode: BOOT_CODE,
    polyfillCode: POLYFILL_CODE,
    spritesPackBytes,
    preserveGuestbook: false,
  });
  assert.equal(installRes.installedPolyfill, true);
  assert.ok(mock.files.has(".boot0"));
  assert.ok(mock.files.has(".bootcde"));
  assert.equal(mock.sandbox.Badge._fuguPolyfill, true);
  assert.equal(mock.sandbox.BTN1, mock.D3);
  assert.equal(mock.sandbox.BTN2, mock.D2);
  assert.equal(mock.activeWatchCount(), 2);
  // Wait for .boot0 epdInit (20ms + 10ms + 10ms delays + 5ms BUSY poll) to finish Pose 1 SPI render.
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(mock.log.renders.length >= 1, ".boot0 SPI1 JD79668 showRendering must render Pose 1 after install");

  const helloRes = await transport.runFactoryHelloWorld();
  assert.equal(helloRes.ok, true);
  await new Promise((r) => setTimeout(r, 80));

  // Cold-boot flash with GPIO wakeup cause 7 on numeric pin 2 (D2).
  mock.coldBoot({ cause: 7, pin: 2 });
  assert.equal(mock.sandbox.Badge._fuguPolyfill, true);
  assert.equal(mock.sandbox.FUGU._status().mode, "ble");
  assert.equal(mock.activeWatchCount(), 2);
  await new Promise((r) => setTimeout(r, 80));

  // Re-install over active .boot0-recovered ESP32C3 cleanly updates both .boot0 and .bootcde.
  const updateRes = await transport.installBadgeApp({
    bootCode: BOOT_CODE,
    polyfillCode: POLYFILL_CODE,
    spritesPackBytes,
    preserveGuestbook: true,
  });
  assert.equal(updateRes.installedPolyfill, true);
  assert.equal(mock.activeWatchCount(), 2);
  await new Promise((r) => setTimeout(r, 80));

  // Native EPAPER_BADGE must preserve unrelated user .boot0 and never write or execute Fugu polyfill.
  const nativeMock = createMockBadgeRuntime({
    bootCode: null,
    firmwareVersion: "2v29",
    boardName: "EPAPER_BADGE",
    noEchoNoise: true,
  });
  t.after(() => nativeMock.destroy());
  nativeMock.storage.write(".boot0", "global.__USER_BOOT0__ = (global.__USER_BOOT0__ || 0) + 1;");
  const nativeTransport = createBadgeTransport({
    customConnection: nativeMock.connection,
    ackTimeoutMs: 2000,
    rpcTimeoutMs: 2000,
  });
  const nativeRes = await nativeTransport.installBadgeApp({
    bootCode: BOOT_CODE,
    polyfillCode: POLYFILL_CODE,
    spritesPackBytes,
    preserveGuestbook: true,
  });
  assert.equal(nativeRes.installedPolyfill, false);
  assert.equal(nativeMock.sandbox.__USER_BOOT0__, undefined, "Unrelated user .boot0 must not be evaluated on EPAPER_BADGE");
  assert.ok(nativeMock.files.get(".boot0").includes("__USER_BOOT0__"));
  nativeMock.destroy();
});

test("RpcStreamParser separates split-chunk JSON frames from console lines and persists faults to flog0/flog1 without diag.json", async (t) => {
  const frames = [];
  const acks = [];
  const consoleLines = [];
  const parser = new RpcStreamParser({
    onFrame: (f) => frames.push(f),
    onAck: (a) => acks.push(a),
    onConsole: (l) => consoleLines.push(l),
  });
  parser.feed('console hello\r\nnoise\x02{"ok":true,');
  parser.feed('"id":7,"val":42}\x03\r\nACK:384\r\n> ');
  assert.deepEqual(frames, [{ ok: true, id: 7, val: 42 }]);
  assert.deepEqual(acks, [384]);
  assert.deepEqual(consoleLines, ["console hello", "noise"]);

  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  const transport = createBadgeTransport({
    customConnection: mock.connection,
    rpcTimeoutMs: 2000,
  });
  const statusRes = await transport.probeBadgeStatus();
  assert.equal(statusRes.hasFugu, true);
  assert.equal(mock.files.has("diag.json"), false, "Must never write diag.json");
  assert.ok(mock.files.has("flog0") || mock.files.has("flog1"), "Boot/RPC must initialize 4KB flash log bank");
  assert.ok(Array.isArray(mock.sandbox.__FUGU_DIAG__) && mock.sandbox.__FUGU_DIAG__.length >= 1);

  // Trigger a render fault and verify it records to persistent flash log without touching diag.json.
  mock.setRenderFailureNext(true);
  mock.sandbox.FUGU.enqueueRender({ screen: "idle", stage: 0 });
  await mock.flushMicrotasks();
  assert.equal(mock.files.has("diag.json"), false, "Render fault must not write legacy diag.json");

  delete mock.storage.getFree;
  const diagRes = await transport.probeDeviceDiagnostics();
  assert.equal(diagRes.ok, true);
  assert.equal(diagRes.board, "EPAPER_BADGE");
  assert.ok(diagRes.status && String(diagRes.status.lastFault || "").includes("render_err"));
  const logData = await transport.fetchDeviceLog();
  assert.ok(logData.lines.some((l) => l.includes("FAULT:render_err")));
});

test("Web Serial web_uart close awaits port.close() + stream unlock before 'close', reconnect beforeOpen, and beforeOpen rejection safety", async () => {
  let portOpen = false;
  let closeResolved = false;
  let closeCalls = 0;
  let writeAborted = false;
  let readerCancelled = false;
  const events = [];

  const mockSerialPort = {
    async open() {
      if (portOpen) throw new Error("Failed to open serial port: already open");
      portOpen = true;
    },
    async close() {
      closeCalls += 1;
      events.push("serialPort.close:start");
      await new Promise((r) => setTimeout(r, 25));
      portOpen = false;
      closeResolved = true;
      events.push("serialPort.close:end");
    },
    readable: {
      locked: false,
      getReader() {
        mockSerialPort.readable.locked = true;
        return {
          read() {
            return new Promise((resolve) => {
              mockSerialPort._resolveRead = resolve;
            });
          },
          cancel() {
            readerCancelled = true;
            if (mockSerialPort._resolveRead) mockSerialPort._resolveRead({ value: undefined, done: true });
            return Promise.resolve();
          },
          releaseLock() {
            mockSerialPort.readable.locked = false;
          },
        };
      },
    },
    writable: {
      locked: false,
      getWriter() {
        mockSerialPort.writable.locked = true;
        return {
          write() {
            return new Promise((_res, reject) => {
              mockSerialPort._rejectWrite = reject;
            });
          },
          abort() {
            writeAborted = true;
            if (mockSerialPort._rejectWrite) mockSerialPort._rejectWrite(new Error("Writer aborted"));
            return Promise.resolve();
          },
          releaseLock() {
            mockSerialPort.writable.locked = false;
          },
        };
      },
    },
  };

  const driver = createWebUartDriver({
    window: { isSecureContext: true, location: { protocol: "https:", hostname: "googlechromelabs.github.io" } },
    navigator: {
      serial: {
        async requestPort() {
          return mockSerialPort;
        },
      },
    },
    document: { hidden: false },
  });

  // Verify rejected beforeOpen never closes a port that has not been opened.
  await assert.rejects(
    () => driver.connectAsync({ mode: "serial", beforeOpen: async () => { throw new Error("superseded"); } }),
    /superseded/
  );
  assert.equal(closeCalls, 0, "beforeOpen failure must not close unopened serial port");

  let transport = createBadgeTransport({ uart: driver, rpcTimeoutMs: 500 });
  await transport.connect("serial");
  assert.equal(portOpen, true);
  transport.onEvent((ev) => {
    if (ev.type === "close") events.push(`transport.close:portClosed=${closeResolved}`);
  });

  // Start an in-flight write so writable stream is locked when disconnect runs.
  const stuckWrite = transport.rawWrite("1+1\n");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(mockSerialPort.writable.locked, true);
  assert.equal(mockSerialPort.readable.locked, true);

  // Reconnect using beforeOpen: await transport.disconnect() before second port.open().
  const transport2 = createBadgeTransport({ uart: driver, rpcTimeoutMs: 500 });
  await transport2.connect("serial", {
    beforeOpen: async () => {
      events.push("beforeOpen:start");
      await transport.disconnect();
      events.push(`beforeOpen:done:portClosed=${closeResolved}`);
      assert.equal(portOpen, false, "Previous SerialPort must finish closing before second port.open()");
    },
  });

  await assert.rejects(() => stuckWrite, /Badge disconnected/);
  assert.equal(writeAborted, true);
  assert.equal(readerCancelled, true);
  assert.equal(mockSerialPort.writable.locked, false);
  assert.equal(portOpen, true, "Second serial connect must open cleanly after beforeOpen disconnect");
  assert.ok(
    events.indexOf("serialPort.close:end") < events.indexOf("beforeOpen:done:portClosed=true"),
    "beforeOpen must not return before serialPort.close() settles"
  );
  await transport2.disconnect();
});

test("installBadgeApp enforces board allowlist and refuses to flash unrelated or unknown boards", async (t) => {
  const spritesPackBytes = buildSpritesPack([
    { width: SPRITE_SIZE, height: SPRITE_SIZE, indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE) },
  ]);

  for (const badBoard of ["BANGLEJS2", "PUCKJS", "ESP32", ""]) {
    const mock = createMockBadgeRuntime({
      bootCode: null,
        firmwareVersion: "2v29",
      omitNativeBadge: true,
      boardName: badBoard,
      noEchoNoise: true,
    });
    t.after(() => mock.destroy());
    mock.storage.write(".boot0", "// user bootloader");
    mock.storage.write(".bootcde", "// user app");
    const transport = createBadgeTransport({
      customConnection: mock.connection,
        rpcTimeoutMs: 2000,
    });
    await assert.rejects(
      () =>
        transport.installBadgeApp({
          bootCode: BOOT_CODE,
          polyfillCode: POLYFILL_CODE,
          spritesPackBytes,
          preserveGuestbook: false,
        }),
      /Unsupported board/
    );
    assert.equal(mock.files.get(".boot0"), "// user bootloader", `Must not overwrite .boot0 on ${badBoard || "unknown"}`);
    assert.equal(mock.files.get(".bootcde"), "// user app", `Must not overwrite .bootcde on ${badBoard || "unknown"}`);
    assert.equal(mock.sandbox.Badge, undefined, `Must not execute polyfill on ${badBoard || "unknown"}`);
    mock.destroy();
  }
});

test("runFactoryHelloWorld rejects when Badge.epaperBusy is true and catches async rejections", async (t) => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  const transport = createBadgeTransport({
    customConnection: mock.connection,
    rpcTimeoutMs: 2000,
  });

  mock.sandbox.Badge.epaperBusy = true;
  await assert.rejects(() => transport.runFactoryHelloWorld(), /ePaper is busy/);
  mock.sandbox.Badge.epaperBusy = false;

  mock.setRenderFailureNext(true);
  const res = await transport.runFactoryHelloWorld();
  assert.equal(res.ok, true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(mock.sandbox.Badge.epaperBusy, false);
  mock.destroy();
});

test(".boot0 polyfill _teardown cancels in-flight epdInit delay timers without driving RST or SPI1", async (t) => {
  const mock = createMockBadgeRuntime({
    bootCode: null,
    boot0Code: POLYFILL_CODE,
    firmwareVersion: "2v29",
    omitNativeBadge: true,
    useFakeTimers: true,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());

  let spiWrites = 0;
  const origSpiWrite = mock.sandbox.SPI1.write.bind(mock.sandbox.SPI1);
  mock.sandbox.SPI1.write = (data) => {
    spiWrites += 1;
    return origSpiWrite(data);
  };
  let rstCalls = 0;
  const origReset = mock.sandbox.D1.reset.bind(mock.sandbox.D1);
  mock.sandbox.D1.reset = () => {
    rstCalls += 1;
    return origReset();
  };

  const renderPromise = mock.sandbox.Badge.showRendering((g) => {
    g.setColor(0).fillRect(0, 0, 10, 10);
  });
  // Tear down mid-epdInit (during the initial 20ms delay before RST.reset()).
  await mock.advanceTimeAsync(5);
  mock.sandbox.Badge._teardown();
  await assert.rejects(() => renderPromise, /ePaper torn down/);
  assert.equal(mock.sandbox.Badge.epaperBusy, false);

  await mock.advanceTimeAsync(200);
  assert.equal(rstCalls, 0, "Torn-down epdInit delay timer must not drive RST");
  assert.equal(spiWrites, 0, "Torn-down epdInit must not write to SPI1");
  mock.destroy();
});

test("Web Bluetooth web_uart reconnect, mid-handshake cleanup, DataView slicing, MTU clamping <=512, and writeValue fallback", async () => {
  const gattListeners = new Set();
  const rxListeners = new Set();
  let disconnectCount = 0;
  let connectCount = 0;
  let failStartNotifications = false;
  let txWriteMode = "writeValue";
  const txSizes = [];

  const sharedDevice = {
    name: "Badge 1234",
    id: "badge-1",
    addEventListener(ev, fn) {
      if (ev === "gattserverdisconnected") gattListeners.add(fn);
    },
    removeEventListener(ev, fn) {
      if (ev === "gattserverdisconnected") gattListeners.delete(fn);
    },
    gatt: {
      async connect() {
        connectCount += 1;
        const server = {
          device: sharedDevice,
          connected: true,
          disconnect() {
            if (!this.connected) return;
            this.connected = false;
            disconnectCount += 1;
            for (const fn of Array.from(gattListeners)) fn();
          },
          async getPrimaryService() {
            return {
              async getCharacteristic() {
                const ch = {
                  service: { device: sharedDevice },
                  addEventListener(ev, fn) {
                    if (ev === "characteristicvaluechanged") rxListeners.add(fn);
                  },
                  removeEventListener(ev, fn) {
                    if (ev === "characteristicvaluechanged") rxListeners.delete(fn);
                  },
                  async startNotifications() {
                    if (failStartNotifications) throw new Error("GATT notify failed");
                  },
                };
                if (txWriteMode === "writeValueWithResponse") {
                  ch.writeValueWithResponse = async (bytes) => { txSizes.push(bytes.byteLength); };
                } else {
                  ch.writeValue = async (bytes) => { txSizes.push(bytes.byteLength); };
                }
                return ch;
              },
            };
          },
        };
        return server;
      },
    },
  };

  const driver = createWebUartDriver({
    window: { isSecureContext: true, location: { protocol: "https:", hostname: "googlechromelabs.github.io" } },
    navigator: {
      bluetooth: {
        async requestDevice() {
          return sharedDevice;
        },
      },
    },
  });

  // Mid-handshake failure must clean up listeners and disconnect GATT server.
  failStartNotifications = true;
  await assert.rejects(() => driver.connectAsync({ mode: "ble" }), /GATT notify failed/);
  assert.equal(gattListeners.size, 0, "Mid-handshake error must remove gattserverdisconnected listener");
  assert.equal(rxListeners.size, 0, "Mid-handshake error must remove characteristicvaluechanged listener");
  assert.equal(disconnectCount, 1, "Mid-handshake error must disconnect GATT server");
  failStartNotifications = false;

  const t1 = createBadgeTransport({ uart: driver, rpcTimeoutMs: 500 });
  await t1.connect("ble");
  assert.equal(t1.isConnected(), true);

  // Reconnect to the SAME BluetoothDevice while beforeOpen disconnects t1.
  txWriteMode = "writeValueWithResponse";
  const t2 = createBadgeTransport({ uart: driver, rpcTimeoutMs: 500 });
  await t2.connect("ble", {
    beforeOpen: async () => {
      await t1.disconnect();
    },
  });
  assert.equal(connectCount, 3);
  assert.equal(disconnectCount, 2);
  assert.equal(t2.isConnected(), true, "New BLE connection must stay open after beforeOpen disconnects previous server");

  // Verify DataView byteOffset/byteLength slicing + 512B MTU clamp.
  const received = [];
  t2.onEvent((ev) => {
    if (ev.type === "console") received.push(ev.line);
  });
  const backing = new Uint8Array(700).fill(65); // 'A'
  backing[10] = 72; backing[11] = 73; backing[12] = 10; // "HI\n" at offset 10
  const subDv = new DataView(backing.buffer, 10, 3);
  for (const fn of rxListeners) fn({ target: { value: subDv } });
  assert.deepEqual(received, ["HI"]);

  // Oversized 600B RX notification must clamp TX chunkSize to 512B.
  const bigDv = new DataView(backing.buffer, 0, 600);
  for (const fn of rxListeners) fn({ target: { value: bigDv } });
  await t2.rawWrite("x".repeat(600));
  assert.deepEqual(txSizes, [512, 88], "BLE TX chunk size must clamp at 512B");

  await t2.disconnect();
  assert.equal(gattListeners.size, 0, "gattserverdisconnected listener must be removed on close");
  assert.equal(rxListeners.size, 0, "characteristicvaluechanged listener must be removed on close");
});

test("Web Serial web_uart closes newly opened SerialPort on pending open AbortSignal and unexpected readLoop exit", async () => {
  let resolveOpen;
  let portOpen = false;
  let portCloseCalls = 0;

  const slowPort = {
    open() {
      return new Promise((resolve) => {
        resolveOpen = () => {
          portOpen = true;
          resolve();
        };
      });
    },
    async close() {
      portCloseCalls += 1;
      portOpen = false;
    },
    readable: null,
    writable: null,
  };

  const driver = createWebUartDriver({
    window: { isSecureContext: true, location: { protocol: "https:", hostname: "googlechromelabs.github.io" } },
    navigator: {
      serial: {
        async requestPort() {
          return slowPort;
        },
      },
    },
  });

  const ac = new AbortController();
  const connectPromise = driver.connectAsync({ mode: "serial", signal: ac.signal });
  await new Promise((r) => setTimeout(r, 10));
  // Abort while port.open() is still pending.
  ac.abort();
  resolveOpen();
  await assert.rejects(() => connectPromise, (err) => err && err.name === "AbortError");
  assert.equal(portOpen, false, "Newly opened SerialPort must be closed and not leaked");
  assert.equal(portCloseCalls, 1, "port.close() must be invoked once after delayed open resolves");

  // Verify unexpected readLoop error (e.g. cable unplug) triggers close() and emits 'close'.
  let unplugCloseCalls = 0;
  let closeEvents = 0;
  const unplugPort = {
    async open() {},
    async close() { unplugCloseCalls += 1; },
    readable: {
      getReader() {
        return {
          read: () => Promise.reject(new Error("NetworkError: Device has been lost")),
          cancel: async () => {},
          releaseLock() {},
        };
      },
    },
    writable: null,
  };
  const conn = await driver.connectAsync({ mode: "serial", serialPort: unplugPort });
  conn.on("close", () => { closeEvents += 1; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(unplugCloseCalls, 1, "Unexpected readLoop failure must close port");
  assert.equal(closeEvents, 1, "Unexpected readLoop failure must emit close once");
});

test("installBadgeApp while .boot0 polyfill render is mid-epdInit does not write diag.json or invoke Badge.showError", async (t) => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    boot0Code: POLYFILL_CODE,
    firmwareVersion: "2v29",
    omitNativeBadge: true,
    useFakeTimers: true,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());

  await mock.flushMicrotasks();
  assert.equal(mock.sandbox.Badge.epaperBusy, true);
  assert.equal(mock.sandbox.FUGU._status().renderBusy, true);

  let spiWrites = 0;
  const origSpiWrite = mock.sandbox.SPI1.write.bind(mock.sandbox.SPI1);
  mock.sandbox.SPI1.write = (data) => {
    spiWrites += 1;
    return origSpiWrite(data);
  };
  let rstCalls = 0;
  const origReset = mock.sandbox.D1.reset.bind(mock.sandbox.D1);
  mock.sandbox.D1.reset = () => {
    rstCalls += 1;
    return origReset();
  };

  const oldBadge = mock.sandbox.Badge;
  let showErrorCalls = 0;
  const origShowError = oldBadge.showError.bind(oldBadge);
  oldBadge.showError = (err) => {
    showErrorCalls += 1;
    return origShowError(err);
  };

  // Pause mid-epdInit (during the initial 20ms delay before RST.reset()).
  await mock.advanceTimeAsync(5);

  const transport = createBadgeTransport({
    customConnection: mock.connection,
    rpcTimeoutMs: 2000,
  });
  const spritesPackBytes = buildSpritesPack([
    { width: SPRITE_SIZE, height: SPRITE_SIZE, indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE) },
  ]);

  const installRes = await transport.installBadgeApp({
    bootCode: BOOT_CODE,
    polyfillCode: POLYFILL_CODE,
    spritesPackBytes,
    preserveGuestbook: true,
  });
  assert.equal(installRes.installedPolyfill, true);
  assert.equal(showErrorCalls, 0, "handleRenderFault must not call Badge.showError after _teardown()");
  assert.equal(oldBadge.epaperBusy, false, "Torn-down Badge.epaperBusy must remain false");
  assert.equal(mock.storage.read("diag.json"), undefined, "handleRenderFault must not write diag.json after _teardown()");
  assert.equal(rstCalls, 0, "Torn-down render must not drive RST during firmware install");
  assert.equal(spiWrites, 0, "Torn-down render must not write to SPI1 during firmware install");
  mock.destroy();
});

test("Corrupted Base64 chunk in writeRawStorageFile & writeChunkedViaFugu suppresses ACK, skips flash write, retries cleanly, and verifies full .bootcde CRC32", async (t) => {
  assert.equal(crc32Bytes(new Uint8Array(Buffer.from("123456789"))), 0xcbf43926);

  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());

  assert.throws(() => mock.sandbox.E.CRC32("123456789"), /Uint8Array/);

  // Intercept wire commands and drop 4 chars from Base64 on the first attempt of chunk 0.
  let dropRawOnce = true;
  let dropWrOnce = true;
  const corruptingConn = {
    isOpen: true,
    on: (ev, fn) => mock.connection.on(ev, fn),
    write(str, cb) {
      let wire = str;
      if (dropRawOnce && wire.includes("__fw(")) {
        dropRawOnce = false;
        wire = wire.replace(/__fw\((\d+),"([A-Za-z0-9+/=]{8,})"/, (_, off, b64) => `__fw(${off},"${b64.slice(4)}"`);
      } else if (dropWrOnce && wire.includes("FUGU.wr(")) {
        dropWrOnce = false;
        wire = wire.replace(/FUGU\.wr\((\d+),"([A-Za-z0-9+/=]{8,})"/, (_, off, b64) => `FUGU.wr(${off},"${b64.slice(4)}"`);
      }
      return mock.connection.write(wire, cb);
    },
    close: () => mock.connection.close(),
  };

  let rawWritesOnCorruptFile = 0;
  const origWrite = mock.storage.write;
  mock.storage.write = (name, data, off, totalSize) => {
    if (name === "crc_raw.bin") rawWritesOnCorruptFile += 1;
    return origWrite(name, data, off, totalSize);
  };

  const transport = createBadgeTransport({
    customConnection: corruptingConn,
    ackTimeoutMs: 60,
    rpcTimeoutMs: 1000,
    maxRetries: 3,
  });

  const payload = new Uint8Array(400);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 13 + 5) & 0xff;

  await transport.writeRawStorageFile("crc_raw.bin", payload);
  assert.equal(dropRawOnce, false, "Wire corruption hook must actually trigger on __fw(...)");
  assert.equal(rawWritesOnCorruptFile, 2, "Corrupted attempt must never touch Storage.write; clean retries write both chunks");
  assert.equal(crc32Bytes(new Uint8Array(mock.storage.readArrayBuffer("crc_raw.bin"))), crc32Bytes(payload));

  const fvPayload = new Uint8Array(PORTHOLE_BYTES);
  fvPayload[0] = 0x46;
  fvPayload[1] = 0x56;
  fvPayload[2] = PORTHOLE_SIZE & 0xff;
  fvPayload[3] = (PORTHOLE_SIZE >> 8) & 0xff;
  for (let i = 4; i < fvPayload.length; i++) fvPayload[i] = (i * 13 + 5) & 0xff;

  let wrWritesOnSlot0 = 0;
  mock.storage.write = (name, data, off, totalSize) => {
    if (name === "p_0.img") wrWritesOnSlot0 += 1;
    return origWrite(name, data, off, totalSize);
  };
  await transport.writeChunkedViaFugu(fvPayload, { name: "porthole", direct: 1 });
  assert.equal(dropWrOnce, false, "Wire corruption hook must actually trigger on FUGU.wr(...)");
  assert.equal(wrWritesOnSlot0, Math.ceil(PORTHOLE_BYTES / 384), "Corrupted FUGU.wr attempt must never touch Storage.write");
  assert.equal(crc32Bytes(new Uint8Array(mock.storage.readArrayBuffer("p_0.img"))), crc32Bytes(fvPayload));

  // Verify full-file .bootcde CRC32 mismatch rejects BEFORE eval() runs.
  mock.storage.write = (name, data, off, totalSize) => {
    const res = origWrite(name, data, off, totalSize);
    if (name === ".bootcde" && (off || 0) === 0) {
      // Corrupt stored .bootcde byte cleanly after chunk 0 write.
      const existing = mock.files.get(".bootcde");
      mock.files.set(".bootcde", "X" + existing.slice(1));
    }
    return res;
  };
  let evalAttempted = false;
  const spyConn = {
    isOpen: true,
    on: (ev, fn) => mock.connection.on(ev, fn),
    write(str, cb) {
      if (str.includes('eval(require("Storage").read(".bootcde"))')) evalAttempted = true;
      return mock.connection.write(str, cb);
    },
    close: () => mock.connection.close(),
  };
  const installTransport = createBadgeTransport({
    customConnection: spyConn,
    ackTimeoutMs: 500,
    rpcTimeoutMs: 1000,
  });
  const spritesPackBytes = buildSpritesPack([
    { width: SPRITE_SIZE, height: SPRITE_SIZE, indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE) },
  ]);
  await assert.rejects(
    () => installTransport.installBadgeApp({ bootCode: BOOT_CODE, spritesPackBytes, preserveGuestbook: true }),
    /Flash CRC mismatch on \.bootcde/
  );
  assert.equal(evalAttempted, false, "Corrupted .bootcde on flash must never be evaluated");
});

test(".boot0 polyfill and fugu_badge_app.js set D2/D3 input_pullup AFTER SPI1.setup on ESP32C3_IDF4", async (t) => {
  const mock = createMockBadgeRuntime({
    bootCode: null,
    boot0Code: POLYFILL_CODE,
    firmwareVersion: "2v29",
    omitNativeBadge: true,
    boardName: "ESP32C3_IDF4",
    useFakeTimers: true,
    autoStart: true,
  });
  t.after(() => mock.destroy());

  const spiIdx = mock.log.pinOps.findIndex((e) => e.op === "SPI1.setup");
  const d2Idx = mock.log.pinOps.findIndex((e) => e.op === "pinMode" && e.pin === "D2" && e.mode === "input_pullup");
  const d3Idx = mock.log.pinOps.findIndex((e) => e.op === "pinMode" && e.pin === "D3" && e.mode === "input_pullup");
  assert.ok(spiIdx >= 0, "SPI1.setup must run");
  assert.ok(d2Idx > spiIdx, "pinMode(D2, 'input_pullup') must run AFTER SPI1.setup on ESP32C3_IDF4");
  assert.ok(d3Idx > spiIdx, "pinMode(D3, 'input_pullup') must run AFTER SPI1.setup on ESP32C3_IDF4");
  assert.equal(mock.getPinMode("D2"), "input_pullup");
  assert.equal(mock.getPinMode("D3"), "input_pullup");

  // Even if SPI1.setup clobbers D2 before .bootcde starts, fugu_badge_app.js start() restores input_pullup.
  mock.sandbox.SPI1.setup({ baud: 4000000, sck: mock.sandbox.D7, mosi: mock.sandbox.D8 });
  assert.equal(mock.getPinMode("D2"), "SPI1_MISO_output");
  mock.storage.write(".bootcde", compactBootCode(BOOT_CODE));
  mock.connection.write('\x10eval(require("Storage").read(".bootcde"))\n');
  assert.equal(mock.getPinMode("D2"), "input_pullup");
  assert.equal(mock.getPinMode("D3"), "input_pullup");
});

test("RpcStreamParser suppresses standalone >ACK lines from onConsole while preserving mixed lines", () => {
  const acks = [];
  const consoleLines = [];
  const parser = new RpcStreamParser({
    onAck: (a) => acks.push(a),
    onConsole: (l) => consoleLines.push(l),
  });
  parser.feed(">ACK:21120\r\nACK:384\r\n  > ACK:512  \nnoise ACK:768 done\nreal output\r\n");
  assert.deepEqual(acks, [21120, 384, 512, 768]);
  assert.deepEqual(consoleLines, ["noise ACK:768 done", "real output"]);
});

test("Web Serial web_uart single-writes <=120B, sub-chunks >120B at 48B with serialized getWriter(), and closes cleanly mid-yield", async () => {
  let portOpen = false;
  let concurrentWriters = 0;
  let maxConcurrentWriters = 0;
  const subChunkSizes = [];
  const mockSerialPort = {
    async open() { portOpen = true; },
    async close() { portOpen = false; },
    readable: {
      locked: false,
      getReader() {
        return {
          read() {
            return new Promise((resolve) => {
              mockSerialPort._resolveRead = resolve;
            });
          },
          cancel() {
            if (mockSerialPort._resolveRead) mockSerialPort._resolveRead({ value: undefined, done: true });
            return Promise.resolve();
          },
          releaseLock() {},
        };
      },
    },
    writable: {
      locked: false,
      getWriter() {
        assert.equal(mockSerialPort.writable.locked, false, "getWriter() must never be called while writable.locked");
        mockSerialPort.writable.locked = true;
        concurrentWriters += 1;
        maxConcurrentWriters = Math.max(maxConcurrentWriters, concurrentWriters);
        return {
          write(bytes) {
            subChunkSizes.push(bytes.byteLength);
            return Promise.resolve();
          },
          abort() { return Promise.resolve(); },
          releaseLock() {
            concurrentWriters -= 1;
            mockSerialPort.writable.locked = false;
          },
        };
      },
    },
  };
  let yieldTimers = 0;
  const driver = createWebUartDriver({
    window: { isSecureContext: true, location: { protocol: "https:", hostname: "googlechromelabs.github.io" } },
    navigator: { serial: { async requestPort() { return mockSerialPort; } } },
    document: { hidden: false },
    setTimeout(fn, ms) {
      yieldTimers += 1;
      return setTimeout(fn, ms);
    },
    clearTimeout,
  });
  const conn = await driver.connectAsync({ mode: "serial" });
  assert.equal(conn.chunkSize, SERIAL_FALLBACK_CHUNK_SIZE);
  assert.equal(portOpen, true);

  // <= 120B writes transmit in a single write with zero sub-chunking and zero yield timers.
  await Promise.all([conn.write("a".repeat(SERIAL_FALLBACK_THRESHOLD)), conn.write("b".repeat(40))]);
  assert.deepEqual(subChunkSizes, [120, 40]);
  assert.equal(yieldTimers, 0);
  assert.equal(maxConcurrentWriters, 1);

  // > 120B fallback sub-chunks at 48B and closes cleanly mid-yield.
  subChunkSizes.length = 0;
  const writeP = conn.write("c".repeat(140));
  await new Promise((r) => setTimeout(r, 0));
  await conn.close();
  await writeP.catch(() => {});
  assert.equal(portOpen, false);
  assert.ok(subChunkSizes[0] === 48);
});

test("512-byte rolling verifyFlashFileCrc catches corruption across .boot0, .bootcde, and fugu_sprites.bin without readArrayBuffer", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 10 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE),
    }))
  );

  for (const target of [".bootcde-mid", ".bootcde-tail", ".bootcde-swap", "fugu_sprites.bin", ".boot0"]) {
    const isBoot0Case = target === ".boot0";
    const mock = createMockBadgeRuntime({
      bootCode: null,
        firmwareVersion: "2v29",
      omitNativeBadge: isBoot0Case,
      boardName: isBoot0Case ? "ESP32C3_IDF4" : "EPAPER_BADGE",
      noEchoNoise: true,
    });
    t.after(() => mock.destroy());

    let readArrayBufferCalls = 0;
    const origReadBuf = mock.storage.readArrayBuffer;
    mock.storage.readArrayBuffer = (name) => {
      readArrayBufferCalls += 1;
      return origReadBuf(name);
    };

    const origWrite = mock.storage.write;
    let bootEvaluated = false;
    let corrupted = false;
    mock.storage.write = (name, data, off, totalSize) => {
      const res = origWrite(name, data, off, totalSize);
      const cur = mock.files.get(name);
      const endOff = (off || 0) + (data ? data.length : 0);
      if (!corrupted && target === ".bootcde-mid" && name === ".bootcde" && endOff >= compactBootCode(BOOT_CODE).length) {
        corrupted = true;
        const flipped = String.fromCharCode(cur.charCodeAt(700) ^ 1);
        mock.files.set(name, cur.slice(0, 700) + flipped + cur.slice(701));
      } else if (!corrupted && target === ".bootcde-tail" && name === ".bootcde" && endOff >= compactBootCode(BOOT_CODE).length) {
        corrupted = true;
        const idx = cur.length - 10;
        const flipped = String.fromCharCode(cur.charCodeAt(idx) ^ 1);
        mock.files.set(name, cur.slice(0, idx) + flipped + cur.slice(idx + 1));
      } else if (!corrupted && target === ".bootcde-swap" && name === ".bootcde" && endOff >= compactBootCode(BOOT_CODE).length) {
        corrupted = true;
        mock.files.set(name, cur.slice(512, 1024) + cur.slice(0, 512) + cur.slice(1024));
      } else if (!corrupted && target === "fugu_sprites.bin" && name === "fugu_sprites.bin" && endOff >= spritesPackBytes.length) {
        corrupted = true;
        const idx = cur.length - 12;
        const flipped = String.fromCharCode(cur.charCodeAt(idx) ^ 1);
        mock.files.set(name, cur.slice(0, idx) + flipped + cur.slice(idx + 1));
      } else if (!corrupted && target === ".boot0" && name === ".boot0" && endOff >= compactBootCode(POLYFILL_CODE).length) {
        corrupted = true;
        const idx = cur.length - 10;
        const flipped = String.fromCharCode(cur.charCodeAt(idx) ^ 1);
        mock.files.set(name, cur.slice(0, idx) + flipped + cur.slice(idx + 1));
      }
      return res;
    };

    const spyConn = {
      isOpen: true,
      on: (ev, fn) => mock.connection.on(ev, fn),
      write(str, cb) {
        if (str.includes('eval(require("Storage").read(')) bootEvaluated = true;
        return mock.connection.write(str, cb);
      },
      close: () => mock.connection.close(),
    };

    const transport = createBadgeTransport({
      customConnection: spyConn,
        ackTimeoutMs: 500,
      rpcTimeoutMs: 1000,
    });

    const expectFile = target.startsWith(".bootcde") ? ".bootcde" : target;
    await assert.rejects(
      () =>
        transport.installBadgeApp({
          bootCode: BOOT_CODE,
          polyfillCode: POLYFILL_CODE,
          spritesPackBytes,
          preserveGuestbook: true,
        }),
      new RegExp(`Flash CRC mismatch on ${expectFile.replace(".", "\\.")}`)
    );
    assert.equal(bootEvaluated, false, `Must reject ${target} corruption before eval()`);
    assert.equal(readArrayBufferCalls, 0, "Streaming CRC verification must never call readArrayBuffer");
  }
});

test("bleSleeping gates NRF.wake() across cold boot, bleSleep(), and USB-C hot-reload under strict 2v29", async (t) => {
  // 1. Cold boot with strict 2v29 BLE already advertising must NOT call NRF.wake().
  const coldMock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    boot0Code: POLYFILL_CODE,
    nrfWakeStrict2v29: true,
    useFakeTimers: true,
    autoStart: true,
  });
  t.after(() => coldMock.destroy());
  await coldMock.flushMicrotasks();
  assert.equal(coldMock.log.nrfWakes, 0);
  assert.equal(coldMock.log.nrfWakeErrors, 0);
  assert.equal(coldMock.sandbox.FUGU._status().booted, true);
  assert.throws(() => coldMock.sandbox.NRF.wake(), /BLE: ERROR 0x1 \(:774\)/);

  // 2. BTN1 wakeup puts BLE to sleep; pressing BTN2 wakes BLE cleanly once.
  const wakeMock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    nrfWakeStrict2v29: true,
    initialCause: 7,
    initialPin: 3,
    useFakeTimers: true,
    autoStart: true,
  });
  t.after(() => wakeMock.destroy());
  await wakeMock.flushMicrotasks();
  assert.equal(wakeMock.log.nrfSleeps, 1);
  assert.equal(wakeMock.log.nrfWakes, 0);
  wakeMock.triggerBtn2();
  await wakeMock.flushMicrotasks();
  assert.equal(wakeMock.log.nrfWakes, 1);
  assert.equal(wakeMock.log.nrfWakeErrors, 0);

  // 3. USB-C hot-reload while bleSleeping === true preserves sleep state and wakes cleanly in Phase 2.
  const reloadMock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    nrfWakeStrict2v29: true,
    initialCause: "timer",
    useFakeTimers: true,
    autoStart: true,
    noEchoNoise: true,
  });
  t.after(() => reloadMock.destroy());
  await reloadMock.advanceTimeAsync(50);
  assert.equal(reloadMock.log.nrfSleeps, 1);

  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 10 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE),
    }))
  );
  const transport = createBadgeTransport({
    customConnection: reloadMock.connection,
    rpcTimeoutMs: 1000,
  });
  const res = await transport.installBadgeApp({
    bootCode: BOOT_CODE,
    spritesPackBytes,
    preserveGuestbook: true,
  });
  assert.equal(res.state.ok, true);
  assert.equal(res.state.booted, true);
  assert.equal(reloadMock.log.nrfWakes, 1, "Hot-reload after bleSleep() must wake BLE in Phase 2");
  assert.equal(reloadMock.log.nrfWakeErrors, 0);
});

test("Two-phase installBadgeApp drains sticky E.getErrorFlags() pre-eval and rejects boot OOM / LOW_MEMORY faults", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 10 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE),
    }))
  );

  // 1. Pre-eval sticky error flags are drained before boot so clean installs succeed.
  const cleanMock = createMockBadgeRuntime({
    bootCode: null,
    firmwareVersion: "2v29",
    omitNativeBadge: true,
    boardName: "ESP32C3_IDF4",
    nrfWakeStrict2v29: true,
    noEchoNoise: false,
  });
  t.after(() => cleanMock.destroy());
  cleanMock.injectErrorFlags(["STALE_MEMORY_FLAG"]);

  const cleanTransport = createBadgeTransport({
    customConnection: cleanMock.connection,
    rpcTimeoutMs: 2000,
  });
  const okRes = await cleanTransport.installBadgeApp({
    bootCode: BOOT_CODE,
    polyfillCode: POLYFILL_CODE,
    spritesPackBytes,
    preserveGuestbook: false,
  });
  assert.equal(okRes.state.ok, true);
  assert.equal(okRes.state.booted, true);
  const diag = await cleanTransport.probeDeviceDiagnostics(1500);
  assert.deepEqual(diag.errFlags, []);

  // 2. Boot-time OUT OF MEMORY + LOW_MEMORY,MEMORY flags must reject installBadgeApp with fault details.
  const oomMock = createMockBadgeRuntime({
    bootCode: null,
    firmwareVersion: "2v29",
    noEchoNoise: true,
  });
  t.after(() => oomMock.destroy());
  oomMock.injectBootFault({
    errorFlags: ["LOW_MEMORY", "MEMORY"],
    consoleError: "ERROR: Out of Memory!\r\nUncaught Error: Execution Interrupted",
  });
  const oomTransport = createBadgeTransport({
    customConnection: oomMock.connection,
    rpcTimeoutMs: 1000,
  });
  await assert.rejects(
    () => oomTransport.installBadgeApp({ bootCode: BOOT_CODE, spritesPackBytes, preserveGuestbook: false }),
    (err) => {
      assert.match(err.message, /Post-install verification failed/);
      assert.match(err.message, /LOW_MEMORY/);
      assert.match(err.message, /Out of Memory/i);
      return true;
    }
  );

  // 3. Aborted .bootcde eval leaving FUGU undefined rejects immediately with missing FUGU details.
  const abortedMock = createMockBadgeRuntime({
    bootCode: null,
    firmwareVersion: "2v29",
    noEchoNoise: true,
  });
  t.after(() => abortedMock.destroy());
  abortedMock.injectBootFault({
    errorFlags: ["MEMORY"],
    consoleError: "OUT OF MEMORY",
    skipBootExec: true,
  });
  const abortedTransport = createBadgeTransport({
    customConnection: abortedMock.connection,
    rpcTimeoutMs: 1000,
  });
  await assert.rejects(
    () => abortedTransport.installBadgeApp({ bootCode: BOOT_CODE, spritesPackBytes, preserveGuestbook: false }),
    (err) => {
      assert.match(err.message, /FUGU global missing/);
      assert.match(err.message, /MEMORY/);
      assert.match(err.message, /OUT OF MEMORY/);
      return true;
    }
  );
});

test("idle/pair missing-photo fallback preloads 4x Reef Sticker sprite and renders crisp 352x352 artwork", async (t) => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    autoStart: false,
    slicedRendering: true,
  });
  t.after(() => mock.destroy());

  // Color sprite index 4 ("puffed-fugu" in 8-sprite pack) solid red (3) so 4x fallback sprite pixels are unmistakable.
  const entries = Array.from({ length: 8 }, (_, k) => {
    const idx = new Uint8Array(SPRITE_SIZE * SPRITE_SIZE);
    idx.fill(k === 4 ? 3 : 0);
    return { width: SPRITE_SIZE, height: SPRITE_SIZE, indices: idx };
  });
  mock.storage.write("fugu_sprites.bin", buildSpritesPack(entries));
  // Visitor #2 has slot: 3, but p_3.img is missing from flash; pickSticker(2) === "puffed-fugu" (sprite 4).
  mock.storage.writeJSON("guestbook.json", {
    totalVisitors: 2,
    head: 4,
    archiveCount: 0,
    entries: [{ num: 2, name: "Coral", note: "Missing photo fallback", slot: 3 }],
  });

  let readArrayBufferCalls = 0;
  const origReadBuf = mock.storage.readArrayBuffer;
  mock.storage.readArrayBuffer = (name) => {
    readArrayBufferCalls += 1;
    return origReadBuf(name);
  };

  mock.sandbox.FUGU.enqueueRender({ screen: "idle", stage: 0 });
  await mock.flushMicrotasks();

  assert.equal(readArrayBufferCalls, 0);
  const render = mock.log.renders[0];
  assert.equal(render.imageEntries.every((e) => !e.scaled), true);
  // Square left card sits at (15, 13) size 352x352 -> center (191, 189) must be sprite red (3).
  assert.equal(render.framebuffer[189 * 800 + 191], 3, "Missing photo must render preloaded 4x Reef Sticker sprite");
});

test("100-entry hot/cold guestbook retains entries across 16 hot ring slots, evicts oldest photos under flash/ring limits, and pages via get_guestbook", async (t) => {
  const compactApp = compactBootCode(BOOT_CODE);
  const mock = createMockBadgeRuntime({
    bootCode: compactApp,
    firmwareVersion: "2v29",
    maxFlashBytes: 195 * 1024,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());

  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE),
    }))
  );
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);

  const transport = createBadgeTransport({
    customConnection: mock.connection,
    rpcTimeoutMs: 2000,
    ackTimeoutMs: 1000,
  });

  // 1. Add 22 sticker visitors: zero p_*.img files created, gb.head remains 0, hot=16 + archive=6.
  for (let i = 1; i <= 22; i++) {
    const res = await transport.uploadGuestbookEntry({
      name: `St${i}`,
      note: `Sticker ${i}`,
      sticker: "starfish",
    });
    assert.equal(res.ok, true);
    assert.equal(res.slot, null);
    assert.equal(res.guestbook.length, Math.min(i, 16));
    assert.equal(res.guestbookCount, i);
  }
  assert.equal(mock.getGuestbook().head, 0);
  assert.equal(mock.storage.list(/^p_\d+\.img$/).length, 0);

  // 2. Upload 6 352x352 portraits (~186 KB > 185 KB flash -> triggers pre-upload eviction + compact).
  const makePortrait = (seed) => {
    const idx = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE);
    for (let k = 0; k < idx.length; k++) {
      idx[k] = ((k * 31 + seed * 17) ^ (k >> 4)) & 3;
    }
    return idx;
  };
  for (let p = 1; p <= 6; p++) {
    const res = await transport.uploadGuestbookEntry({
      name: `Cam${p}`,
      note: `Photo ${p}`,
      indices: makePortrait(p),
    });
    assert.equal(res.ok, true);
    assert.equal(typeof res.slot, "number");
  }
  assert.ok(mock.log.compacts >= 1, "Low flash pressure must trigger Storage.compact() during pre-upload photo eviction");
  const retainedPhotos = mock.storage.list(/^p_\d+\.img$/);
  assert.ok(retainedPhotos.length < 6 && retainedPhotos.length >= 1, "Oldest photos must be evicted under constrained flash");

  // 3. Push total entries past 100 (add 79 more stickers -> totalVisitors = 107, capped at 100 entries: 16 hot + 84 archive).
  for (let s = 1; s <= 79; s++) {
    await transport.uploadGuestbookEntry({
      name: `Tail${s}`,
      note: `Tail ${s}`,
      sticker: "crab",
    });
  }

  const stateRes = await transport.rpc("get_state");
  assert.equal(stateRes.totalVisitors, 107);
  assert.equal(stateRes.guestbookCount, 100);
  assert.equal(stateRes.guestbook.length, 16, "Hot RPC payload must cap at 16 entries");

  // Page through all 100 entries using get_guestbook.
  const collected = [...stateRes.guestbook];
  while (collected.length < stateRes.guestbookCount) {
    const page = await transport.rpc("get_guestbook", { offset: collected.length, limit: 16 });
    assert.equal(page.ok, true);
    assert.ok(page.entries.length > 0);
    collected.push(...page.entries);
  }
  assert.equal(collected.length, 100);
  assert.equal(collected[0].num, 107);
  assert.equal(collected[99].num, 8);
  const recycledPhotos = collected.filter((e) => e.evicted === 1);
  assert.ok(recycledPhotos.length >= 1, "Evicted photo entries must preserve text and convert to Reef Stickers");
  for (const r of recycledPhotos) {
    assert.equal(r.slot, null);
    assert.ok(typeof r.sticker === "string" && r.sticker.length > 0);
  }

  // 4. Ring wrap past 16 photos on 896 KB flash preserves all visitor entries and recycles slots 0..1.
  const fullMock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    noEchoNoise: true,
  });
  t.after(() => fullMock.destroy());
  fullMock.storage.write("fugu_sprites.bin", spritesPackBytes);
  const fullTransport = createBadgeTransport({
    customConnection: fullMock.connection,
    rpcTimeoutMs: 2000,
    ackTimeoutMs: 1000,
  });
  const smallIdx = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE);
  for (let p = 1; p <= 18; p++) {
    smallIdx.fill(p & 3);
    const res = await fullTransport.uploadGuestbookEntry({
      name: `Ring${p}`,
      note: `Ring ${p}`,
      indices: smallIdx,
    });
    assert.equal(res.ok, true);
  }
  assert.equal(fullMock.storage.list(/^p_\d+\.img$/).length, 16);
  assert.equal(fullMock.getGuestbook().head, 18);
  const pageArchive = await fullTransport.rpc("get_guestbook", { offset: 16, limit: 10 });
  assert.equal(pageArchive.entries.length, 2);
  assert.equal(pageArchive.entries[0].num, 2);
  assert.equal(pageArchive.entries[0].slot, null);
  assert.equal(pageArchive.entries[0].evicted, 1);
  assert.equal(pageArchive.entries[1].num, 1);
  assert.equal(pageArchive.entries[1].slot, null);
  assert.equal(pageArchive.entries[1].evicted, 1);
});

test("Web UI links Espressif+Flash & Badge firmware updates cleanly with zero typographic dashes", () => {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const appJs = fs.readFileSync(path.join(ROOT, "js/app.js"), "utf8");
  assert.equal(/<code>espruino\.com\/Espressif\+Flash<\/code>/.test(html), false);
  assert.match(html, /href="https:\/\/www\.espruino\.com\/Espressif\+Flash"[^>]*>espruino\.com\/Espressif\+Flash<\/a>/);
  assert.match(html, /href="https:\/\/www\.espruino\.com\/Badge#firmware-updates"[^>]*>espruino\.com\/Badge#firmware-updates<\/a>/);
  assert.match(html, /id="install-error-banner"/);
  assert.match(html, /id="btn-install-copy-diag"/);
  assert.match(html, /id="btn-gb-more"/);
  assert.match(html, /id="btn-overlay-camera"[^>]*>Turn on Camera<\/button>/);
  assert.match(html, /id="gb-contrast"[^>]*min="-100"[^>]*max="180"[^>]*value="38"/);
  assert.match(html, /id="gb-zoom"/);
  assert.equal(/id="gb-payload-badge"/.test(html), false);
  assert.equal(/id="btn-connect-demo"/.test(html), false);
  assert.equal(/<textarea[^>]*id="gb-note"[^>]*required/.test(html), false);
  assert.equal(/connectDemoBadge|btn-connect-demo|gb-payload-badge/.test(appJs), false);
  assert.match(appJs, /https:\/\/www\.espruino\.com\/Espressif\+Flash/);
  assert.match(appJs, /https:\/\/www\.espruino\.com\/Badge#firmware-updates/);

  const files = [
    "index.html",
    "styles.css",
    "README.md",
    "badge/fugu_badge_app.js",
    "badge/epaper_badge_polyfill.js",
    "js/app.js",
    "js/ble_transport.js",
    "js/epaper.js",
    "js/games.js",
    "tests/epaper_and_firmware.test.mjs",
    "tests/games.test.mjs",
  ];
  for (const rel of files) {
    const content = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.equal(/[\u2013\u2014]/.test(content), false, `Disallowed en/em dash found in ${rel}`);
  }
  assert.equal(/\bcurrently\b/i.test(html), false, "Avoid timeless 'currently' in firmware instructions");
  assert.match(html, /As of 2026-Nov/);
  assert.match(appJs, /As of 2026-Nov/);
});

test("ESP32C3_IDF4 2v29 without Graphics.setOffset renders all 10 slices cleanly and drives GRB ocean-cyan LEDs", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(3),
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: null,
    firmwareVersion: "2v29",
    omitNativeBadge: true,
    boardName: "ESP32C3_IDF4",
    slicedRendering: true,
    nrfWakeStrict2v29: true,
    omitGraphicsSetOffset: true,
    spiMaxTransferBytes: 4092,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());

  const transport = createBadgeTransport({
    customConnection: mock.connection,
    rpcTimeoutMs: 2500,
    ackTimeoutMs: 1200,
  });

  const res = await transport.installBadgeApp({
    bootCode: BOOT_CODE,
    polyfillCode: POLYFILL_CODE,
    spritesPackBytes,
    preserveGuestbook: true,
  });
  assert.equal(res.installedPolyfill, true);
  await new Promise((r) => setTimeout(r, 80));

  const diag = await transport.probeDeviceDiagnostics();
  assert.equal(diag.status.booted, true);
  assert.equal(diag.status.lastFault, null, "Polyfill setOffset shim must prevent 'Function setOffset not found!'");
  assert.equal(diag.status.slicesDrawn, 40, "All 40 12px display slices must complete cleanly on 2v29");
  assert.equal(mock.log.renders.length >= 1, true);
  const fb = mock.log.renders[0].framebuffer;
  assert.equal(fb[140 * 800 + 580], 3, "LUT2X 2x mascot sprite must paint red pixels cleanly");

  // Verify WS2812 [G, R, B] byte order for ocean-cyan wake chase (green > 0, blue > green > red = 0).
  const badgeObj = mock.sandbox.Badge || mock.sandbox.global.Badge;
  const leds = badgeObj.led_rgb || badgeObj.ledArray;
  let hasOceanLed = false;
  for (let i = 0; i < 30; i += 3) {
    if (leds[i] > 0 && leds[i + 1] === 0 && leds[i + 2] > leds[i]) hasOceanLed = true;
  }
  assert.equal(hasOceanLed, true, "Ocean-cyan LEDs must use GRB byte order with R=0 and B>G>0");
});

test("installBadgeApp catches delayed async render_err faults thrown after epdInit", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 10 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE),
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: null,
    firmwareVersion: "2v29",
    omitNativeBadge: false,
    boardName: "EPAPER_BADGE",
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.setRenderDelayMs(120);
  mock.setRenderFailureNext(true);

  const transport = createBadgeTransport({
    customConnection: mock.connection,
    rpcTimeoutMs: 2500,
    ackTimeoutMs: 1200,
  });

  await assert.rejects(
    () =>
      transport.installBadgeApp({
        bootCode: BOOT_CODE,
        polyfillCode: POLYFILL_CODE,
        spritesPackBytes,
        preserveGuestbook: true,
      }),
    /Post-install verification failed:.*render_err/
  );
});

test("Guestbook allows explicit empty Reef Note cleanly while preserving Hello Reef default when omitted", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 10 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE),
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);

  const transport = createBadgeTransport({
    customConnection: mock.connection,
    rpcTimeoutMs: 2500,
    ackTimeoutMs: 1000,
  });

  const emptyRes = await transport.uploadGuestbookEntry({
    name: "Victor",
    note: "",
    sticker: "happy-fugu",
  });
  assert.equal(emptyRes.ok, true);
  assert.equal(mock.getGuestbook().entries[0].note, "");
  const emptyRender = mock.log.renders[mock.log.renders.length - 1];
  assert.equal(emptyRender.texts.some((s) => s.includes("Signed the Reef Guestbook!")), true);
  assert.equal(emptyRender.texts.includes('""'), false);

  const omittedRes = await transport.uploadGuestbookEntry({
    name: "Maya",
    note: undefined,
    sticker: "happy-fugu",
  });
  assert.equal(omittedRes.ok, true);
  assert.equal(mock.getGuestbook().entries[0].note, "Hello Reef!");
  const defaultRender = mock.log.renders[mock.log.renders.length - 1];
  assert.equal(defaultRender.texts.some((s) => s.includes('"Hello Reef!"')), true);
});

test("applyAtkinsonEPAPER4 handles wide contrast range -100 to 180 cleanly", () => {
  const w = 16;
  const h = 16;
  const makeGradient = () => {
    const data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const v = (i * 255) / (w * h - 1);
      data[i * 4] = v;
      data[i * 4 + 1] = Math.round(v * 0.8);
      data[i * 4 + 2] = Math.round(255 - v * 0.5);
      data[i * 4 + 3] = 255;
    }
    return data;
  };
  for (const contrast of [-100, 0, 38, 180, 260, -250]) {
    const data = makeGradient();
    const indices = applyAtkinsonEPAPER4(data, w, h, { brightness: 0, contrast });
    assert.equal(indices.length, w * h);
    for (let i = 0; i < indices.length; i++) {
      assert.ok(Number.isInteger(indices[i]) && indices[i] >= 0 && indices[i] <= 3);
      assert.ok(!Number.isNaN(data[i * 4]));
    }
  }
});

test("Telemetry strip removes Standby/sensor/disconnect/dp-holder and supports toggleable BLE/Serial connect buttons", () => {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const appJs = fs.readFileSync(path.join(ROOT, "js/app.js"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "styles.css"), "utf8");

  assert.equal(/id="tel-power"/.test(html), false, "#tel-power Standby pill must be removed completely");
  assert.equal(/id="tel-sensor"/.test(html), false, "#tel-sensor pill must be removed completely");
  assert.equal(/id="btn-disconnect"/.test(html), false, "#btn-disconnect must be removed completely");
  assert.equal(/id="dp-holder-name"/.test(html), false, "#dp-holder-name must be removed completely");
  assert.match(html, /id="btn-connect-ble"[^>]*aria-pressed="false"/);
  assert.match(html, /id="btn-connect-serial"[^>]*aria-pressed="false"/);
  assert.match(html, /<span class="pill" id="tel-fw" hidden><\/span>/);
  assert.match(appJs, /\$\("tel-fw"\)\.hidden\s*=\s*!showFw/);
  assert.match(css, /\.porthole-ring\s*\{[^}]*border-radius:\s*18px/);
  assert.match(appJs, /composeVictorianPorthole352/);
  assert.equal(/rMaxSq|applyCircularMaskAndDither/.test(appJs + css), false, "Must reuse epaper helpers cleanly without stale duplicate code");
  assert.equal(/heatshrink\.js/.test(html), false, "index.html must not load unused heatshrink.js");
  assert.match(html, /id="btn-diag-probe-leds"[^>]*>Probe LED Strip \(0\.\.9\)<\/button>/);

  assert.match(html, /id="btn-install-hello"[^>]*aria-describedby="install-test-desc"[^>]*>Test Display \(Basic Page\)<\/button>/);
  assert.match(html, /id="install-test-desc"[^>]*>.*confirm the screen and firmware work without installing or overwriting the Fugu app/);
});

test("probeDeviceDiagnostics wire command is <= 400 bytes, supports FUGU & blank ESP32C3_IDF4, and retries once on timeout", async (t) => {
  // 1. Blank ESP32C3_IDF4 runtime with 128-byte line capture + 1 simulated dropped response before retry.
  const blankMock = createMockBadgeRuntime({
    bootCode: null,
    firmwareVersion: "2v29",
    omitNativeBadge: true,
    boardName: "ESP32C3_IDF4",
    noEchoNoise: true,
  });
  t.after(() => blankMock.destroy());

  const capturedWrites = [];
  let dropFirstWrite = true;
  const flakyConn = {
    isOpen: true,
    on: (ev, fn) => blankMock.connection.on(ev, fn),
    close: () => blankMock.connection.close(),
    write(data, cb) {
      const s = String(data);
      capturedWrites.push(s);
      if (dropFirstWrite && s.includes("print(")) {
        dropFirstWrite = false;
        if (cb) cb();
        return Promise.resolve();
      }
      return blankMock.connection.write(data, cb);
    },
  };
  const flakyTransport = createBadgeTransport({
    customConnection: flakyConn,
    rpcTimeoutMs: 60,
  });
  const blankDiag = await flakyTransport.probeDeviceDiagnostics(60);
  assert.equal(blankDiag.ok, true);
  assert.equal(blankDiag.board, "ESP32C3_IDF4");
  assert.equal(blankDiag.hasFugu, false);
  const firstWireCmd = capturedWrites.find((w) => w.includes("print("));
  assert.ok(firstWireCmd && Buffer.byteLength(firstWireCmd, "utf8") <= 400, `Expected <= 400B wire cmd, got ${firstWireCmd?.length}`);
  assert.ok(capturedWrites.includes("\x03\x10\n"), "Expected Ctrl-C + newline cleanup retry after timeout");

  // 2. Loaded FUGU runtime delegates cleanly to FUGU._diag() with flogBank/flogOff and <= 400B command.
  const fuguMock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    boot0Code: POLYFILL_CODE,
    noEchoNoise: true,
  });
  t.after(() => fuguMock.destroy());
  const fuguWrites = [];
  const wrappedConn = {
    isOpen: true,
    on: (ev, fn) => fuguMock.connection.on(ev, fn),
    close: () => fuguMock.connection.close(),
    write(data, cb) {
      fuguWrites.push(String(data));
      return fuguMock.connection.write(data, cb);
    },
  };
  const fuguTransport = createBadgeTransport({ customConnection: wrappedConn });
  const diag = await fuguTransport.probeDeviceDiagnostics();
  assert.equal(diag.ok, true);
  assert.equal(diag.hasFugu, true);
  assert.equal(typeof diag.flogBank, "number");
  assert.ok(diag.flogOff > 0);
  assert.ok(Buffer.byteLength(fuguWrites[0], "utf8") <= 400);
});

test("runFactoryHelloWorld paints white fillRect background, draws Badge Display Test, and omits clear(1)", async (t) => {
  const mock = createMockBadgeRuntime({
    bootCode: null,
    firmwareVersion: "2v29",
    boardName: "EPAPER_BADGE",
    slicedRendering: true,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());

  const wires = [];
  const origWrite = mock.connection.write.bind(mock.connection);
  mock.connection.write = (data, cb) => {
    wires.push(String(data));
    return origWrite(data, cb);
  };
  const transport = createBadgeTransport({
    customConnection: mock.connection,
  });

  const res = await transport.runFactoryHelloWorld();
  assert.equal(res.ok, true);
  assert.equal(/\.clear\(/.test(wires[0]), false, "Must never call g.clear() inside showRendering user callback");
  assert.equal(mock.log.renders.length, 1);
  const render = mock.log.renders[0];
  assert.ok(render.texts.includes("Badge Display Test"));
  assert.equal(render.framebuffer[10 * 800 + 10], 1, "Top margin pixel must be white (color 1)");
  assert.equal(render.framebuffer[470 * 800 + 790], 1, "Bottom-right pixel must be white (color 1)");
});

test("Idle stage 2 leaderboard fits all lines inside right column (x=384..788) and omits temp/humidity", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(2),
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: null,
    firmwareVersion: "2v29",
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    boot0Code: POLYFILL_CODE,
    slicedRendering: true,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  mock.storage.writeJSON("state.json", {
    bestMemory: 42,
    bestMemoryHolder: "MMMMWWWW123456",
    bestPearls: 20,
    bestHolder: "MMMMWWWW123456",
  });
  mock.storage.write(".bootcde", BOOT_CODE);
  mock.coldBoot({ cause: "", pin: null });
  for (let w = 0; w < 20 && mock.log.renders.length < 1; w++) {
    await new Promise((r) => setTimeout(r, 30));
  }

  const transport = createBadgeTransport({
    customConnection: mock.connection,
    rpcTimeoutMs: 2500,
  });
  const stateRes = await transport.rpc("get_state");
  assert.equal(stateRes.temp, undefined);
  assert.equal(stateRes.humidity, undefined);

  const idle0 = mock.log.renders[0];
  assert.equal(idle0.texts.some((s) => s.includes("23.8") || s.includes("BTN1") || s.includes("BTN2")), false);

  mock.log.renders.length = 0;
  await transport.rpc("set_pose", { screen: "idle", stage: 2 });
  for (let w = 0; w < 20 && mock.log.renders.length < 1; w++) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.ok(mock.log.renders.length >= 1);
  const lb = mock.log.renders[mock.log.renders.length - 1];
  for (const entry of lb.textEntries) {
    if (entry.x >= 384 && entry.y >= 56 && entry.y <= 340) {
      const estW = Math.round(entry.text.length * (entry.fontSize || 18) * 0.56);
      assert.ok(entry.x + estW <= 788, `Leaderboard line "${entry.text}" overflowed right edge: x=${entry.x} w=${estW}`);
    }
  }
});

test("led_fx skips e-ink refresh while fin_porthole pulses LEDs until render completes", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(2),
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: false,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  mock.sandbox.FUGU.start();
  await mock.flushMicrotasks();
  const initialRenders = mock.log.renders.length;

  const transport = createBadgeTransport({
    customConnection: mock.connection,
    rpcTimeoutMs: 2500,
    ackTimeoutMs: 1200,
  });

  // 1. led_fx animates perimeter C-arc LEDs without queueing an e-ink render.
  mock.sandbox.Badge.setLEDs(0);
  const gsRes = await transport.rpc("led_fx", { kind: "turn_human", cell: 0, outcome: "human" });
  assert.equal(gsRes.ok, true);
  assert.equal(mock.sandbox.Badge.ledOn, true);
  const tfRes = await transport.rpc("led_fx", { kind: "turn_fugu", cell: 4, outcome: "fugu" });
  assert.equal(tfRes.ok, true);
  assert.equal(mock.sandbox.Badge.ledOn, true);
  assert.equal(mock.log.renders.length, initialRenders, "led_fx must not lock display in e-ink refresh");
  await mock.advanceTimeAsync(3400);
  assert.equal(mock.sandbox.Badge.ledOn, false, "led_fx must fade out and turn off cleanly");

  // 2. fin_porthole pulses LEDs during active delayed render, then shuts LEDs off at settle.
  mock.setRenderDelayMs(900);
  mock.sandbox.Badge.setLEDs(0);
  await transport.rpc("fin_porthole", { name: "Ada", note: "Pulse check", sticker: "happy-fugu" });
  assert.equal(mock.sandbox.Badge.ledOn, true, "fin_porthole must light LEDs while showRendering is active");
  await mock.advanceTimeAsync(400);
  assert.equal(mock.sandbox.Badge.ledOn, true, "fin_porthole LEDs must stay pulsing mid-render");
  assert.ok(mock.sandbox.Badge.ledArray.some((v) => v > 0), "fin_porthole must animate NeoPixel RGB values mid-render");
  await mock.advanceTimeAsync(600);
  assert.equal(mock.sandbox.Badge.ledOn, false, "fin_porthole must turn LEDs off when showRendering completes");
  assert.equal(mock.sandbox.Badge.ledArray.every((v) => v === 0), true, "fin_porthole must zero LED array at render settle");
});

test("uploadGuestbookEntry streams direct:1 352x352 FP photos without upload.tmp or heatshrink and renders 2-up pair", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(1),
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    boot0Code: POLYFILL_CODE,
    slicedRendering: true,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  mock.storage.write("upload.tmp", "stale-temp");
  mock.storage.write("diag.json", "{\"tag\":\"old\"}");

  const transport = createBadgeTransport({
    customConnection: mock.connection,
    rpcTimeoutMs: 2500,
    ackTimeoutMs: 1200,
  });
  await transport.installBadgeApp({
    bootCode: BOOT_CODE,
    polyfillCode: POLYFILL_CODE,
    spritesPackBytes,
    preserveGuestbook: true,
  });
  assert.equal(mock.files.has("upload.tmp"), false);
  assert.equal(mock.files.has("diag.json"), false);
  await new Promise((r) => setTimeout(r, 120));

  let tmpWrites = 0;
  const origWrite = mock.storage.write;
  mock.storage.write = (name, data, off, totalSize) => {
    if (name === "upload.tmp") tmpWrites += 1;
    return origWrite(name, data, off, totalSize);
  };

  // Upload photo #1 (solid yellow index 2 -> p_0.img) then photo #2 (solid red index 3 -> p_1.img).
  const yellowPortrait = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(2);
  const res1 = await transport.uploadGuestbookEntry({ name: "Visitor1", note: "First photo", indices: yellowPortrait });
  assert.equal(res1.ok, true);
  assert.equal(res1.slot, 0);
  await new Promise((r) => setTimeout(r, 120));

  mock.log.renders.length = 0;
  const redPortrait = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(3);
  const res2 = await transport.uploadGuestbookEntry({ name: "Visitor2", note: "Second photo", indices: redPortrait });
  assert.equal(res2.ok, true);
  assert.equal(res2.slot, 1);
  await new Promise((r) => setTimeout(r, 120));

  assert.equal(tmpWrites, 0, "Direct slot streaming must never touch upload.tmp");
  assert.equal(mock.files.has("upload.tmp"), false);

  // Verify both 352x352 circular portholes render side-by-side on pair: newest (#2 red) on left (16..368), #1 (yellow) on right (432..784).
  const pairRender = mock.log.renders[mock.log.renders.length - 1];
  assert.ok(pairRender, "Expected pair render after second photo upload");
  assert.equal(pairRender.framebuffer[200 * 800 + 180], 3, "Left porthole center area (x=180, y=200) must show latest Visitor #2 (red)");
  assert.equal(pairRender.framebuffer[200 * 800 + 600], 2, "Right porthole center area (x=600, y=200) must show previous Visitor #1 (yellow)");
  assert.ok(pairRender.texts.some((s) => s === "VISITOR2"));
  assert.ok(pairRender.texts.some((s) => s === "VISITOR1"));
});

test("Web UI uses native modal dialog without window.confirm/alert and keeps camera on during Snap Photo", () => {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "styles.css"), "utf8");
  const appJs = fs.readFileSync(path.join(ROOT, "js/app.js"), "utf8");

  assert.match(html, /<dialog\s+id="app-confirm-dialog"/);
  assert.equal(/<dialog[^>]+(role="dialog"|aria-modal)/.test(html), false, "Native <dialog> must not set role='dialog' or aria-modal");
  assert.match(html, /id="btn-snap-selfie"[^>]*>Snap Photo<\/button>/);

  assert.match(css, /dialog:modal\s*\{[^}]*overscroll-behavior:\s*contain/);
  assert.match(css, /dialog::backdrop\s*\{[^}]*overscroll-behavior:\s*contain/);
  assert.match(css, /dialog\.app-dialog\[open\]\s*\{[^}]*display:\s*flex/);

  assert.match(appJs, /cameraFrozen:\s*false/);
  assert.match(appJs, /showConfirmDialog\s*\(/);
  // Snapshot handler must freeze preview while keeping camera stream running.
  const snapStart = appJs.indexOf('"btn-snap-selfie").addEventListener');
  const snapBlock = appJs.slice(snapStart, appJs.indexOf('"gb-file-input"', snapStart));
  assert.equal(/stopCameraStream\s*\(/.test(snapBlock), false, "#btn-snap-selfie must keep camera active");
  assert.match(snapBlock, /appState\.cameraFrozen\s*=\s*true/);

  for (const rel of ["js/app.js", "js/ble_transport.js", "js/epaper.js", "js/games.js"]) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.equal(/\bwindow\.(alert|confirm|prompt)\b/.test(src), false, `Found blocking dialog call in ${rel}`);
  }
});


test("LUT2X E.mapInPlace and JS fallback produce bit-exact 2x (176x176) and 4x (352x352) sprite upscaling", async (t) => {
  const spriteIdx = new Uint8Array(SPRITE_SIZE * SPRITE_SIZE);
  for (let y = 0; y < SPRITE_SIZE; y++) {
    for (let x = 0; x < SPRITE_SIZE; x++) {
      spriteIdx[y * SPRITE_SIZE + x] = ((x + y * 3) ^ (x >> 2)) & 3;
    }
  }
  const pack = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: spriteIdx,
    }))
  );

  async function renderSpriteScreen(withMapInPlace, screen, stage) {
    const mock = createMockBadgeRuntime({
      bootCode: BOOT_CODE,
        firmwareVersion: "2v29",
      useFakeTimers: true,
      autoStart: false,
      slicedRendering: true,
    });
    t.after(() => mock.destroy());
    if (!withMapInPlace) delete mock.sandbox.E.mapInPlace;
    mock.storage.write("fugu_sprites.bin", pack);
    mock.sandbox.FUGU.enqueueRender({ screen, stage });
    await mock.flushMicrotasks();
    const r = mock.log.renders[0];
    assert.equal(r.imageEntries.every((e) => !e.scaled), true);
    return r.framebuffer;
  }

  // Verify 2x sprite (stage 0 cruising at 496, 56 -> 176x176) matches identically with & without E.mapInPlace.
  const fbMap2x = await renderSpriteScreen(true, "idle", 0);
  const fbJs2x = await renderSpriteScreen(false, "idle", 0);
  for (let y = 56; y < 56 + 176; y++) {
    for (let x = 496; x < 496 + 176; x++) {
      const i = y * 800 + x;
      assert.equal(fbMap2x[i], fbJs2x[i], `2x mismatch at (${x},${y})`);
      const sx = Math.floor((x - 496) / 2);
      const sy = Math.floor((y - 56) / 2);
      assert.equal(fbMap2x[i], spriteIdx[sy * SPRITE_SIZE + sx], `2x pixel mismatch at (${x},${y})`);
    }
  }

  // Verify 4x sprite (sleep cruising at 32, 64 -> 352x352) matches bit-for-bit across E.mapInPlace vs JS fallback.
  const fbMap4x = await renderSpriteScreen(true, "sleep", 0);
  const fbJs4x = await renderSpriteScreen(false, "sleep", 0);
  for (let y = 64; y < 64 + 352; y += 3) {
    for (let x = 32; x < 32 + 352; x += 3) {
      const i = y * 800 + x;
      assert.equal(fbMap4x[i], fbJs4x[i], `4x mismatch at (${x},${y})`);
      const sx = Math.floor((x - 32) / 4);
      const sy = Math.floor((y - 64) / 4);
      assert.equal(fbMap4x[i], spriteIdx[sy * SPRITE_SIZE + sx], `4x pixel mismatch at (${x},${y})`);
    }
  }
});

test("2v29 sets BLE name 'Espruino Badge' and renders Sleep QR screen BEFORE Badge.sleep() on idle expiry", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(1),
    }))
  );

  // 1. BLE idle timeout (20m) + 30m (2x15m) awake ambient rotation on 2v29 renders Sleep QR first, then sleeps.
  const bleMock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    boot0Code: POLYFILL_CODE,
    useFakeTimers: true,
    autoStart: false,
  });
  t.after(() => bleMock.destroy());
  bleMock.storage.write("fugu_sprites.bin", spritesPackBytes);
  bleMock.sandbox.FUGU.start();
  await bleMock.flushMicrotasks();

  assert.ok(bleMock.log.nrfAdvertising.some((a) => a.opts && a.opts.name === "Espruino Badge"));
  const sleepsBefore = bleMock.log.deepSleeps.length;
  bleMock.log.renders.length = 0;

  await bleMock.advanceTimeAsync(20 * 60 * 1000 + 2500);
  assert.equal(bleMock.log.deepSleeps.length, sleepsBefore, "2v29 20m BLE idle enters 30m (2x15m) ambient showcase instead of immediate deepSleep");
  for (let step = 0; step < 2; step++) {
    await bleMock.advanceTimeAsync(15 * 60 * 1000 + 2500);
    if (step < 1) assert.equal(bleMock.log.deepSleeps.length, sleepsBefore, `2v29 BLE ambient step ${step + 2} stays active`);
  }
  await bleMock.advanceTimeAsync(5000);
  assert.equal(bleMock.log.deepSleeps.length, sleepsBefore + 1, "2v29 30m ambient completion must enter Badge.sleep() / ext1 deepSleep");
  const lastSleep = bleMock.log.deepSleeps[bleMock.log.deepSleeps.length - 1];
  assert.equal(lastSleep.timeout, 0);
  const sleepRender = bleMock.log.renders[bleMock.log.renders.length - 1];
  assert.ok(sleepRender, "2v29 BLE idle expiry must render sleep screen before Badge.sleep()");
  const allTxt = sleepRender.texts.join(" ");
  assert.ok(allTxt.includes("FUGU REEF BADGE"));
  assert.ok(allTxt.includes("Scan to open Web App:"));
  assert.ok(allTxt.includes("googlechromelabs.github.io/fugu-badge"));
  assert.equal(/BTN1|BTN2|mA|0\.1/.test(allTxt), false, "Sleep QR screen must contain zero button or mA strings");

  // 2. BTN1 awake window (15m) + 30m (2x15m) ambient expiry on 2v29 renders Sleep QR before Badge.sleep(), and BTN2 sets Espruino Badge name.
  const btnMock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    useFakeTimers: true,
    autoStart: true,
    initialCause: "ext1",
    initialPin: "D3",
  });
  t.after(() => btnMock.destroy());
  btnMock.storage.write("fugu_sprites.bin", spritesPackBytes);
  await btnMock.flushMicrotasks();
  assert.equal(btnMock.log.badgeSleeps, 0);
  btnMock.log.renders.length = 0;

  await btnMock.advanceTimeAsync(15 * 60 * 1000 + 100);
  assert.equal(btnMock.log.badgeSleeps, 0, "BTN1 15m expiry enters 30m (2x15m) ambient rotation, not premature Badge.sleep()");
  await btnMock.advanceTimeAsync(2 * 15 * 60 * 1000 + 100);
  assert.equal(btnMock.log.badgeSleeps, 1);
  assert.ok(btnMock.log.renders[btnMock.log.renders.length - 1].texts.some((s) => s.includes("FUGU REEF BADGE")));

  btnMock.log.nrfAdvertising.length = 0;
  btnMock.triggerBtn2();
  assert.ok(btnMock.log.nrfAdvertising.some((a) => a.opts && a.opts.name === "Espruino Badge"));
});

test("BTN1 cycles Fisher-Yates pairDeck non-repeating pairs across Guestbook visitors", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(1),
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: true,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  const transport = createBadgeTransport({ customConnection: mock.connection });

  for (let i = 1; i <= 6; i++) {
    await transport.uploadGuestbookEntry({ name: `Guest${i}`, note: `Note ${i}`, sticker: "crab" });
  }
  await mock.flushMicrotasks();

  const seenNums = new Set();
  for (let step = 0; step < 3; step++) {
    mock.log.renders.length = 0;
    mock.triggerBtn1();
    await mock.flushMicrotasks();
    const r = mock.log.renders[mock.log.renders.length - 1];
    const headers = r.texts.filter((s) => /^GUEST\d+$/.test(s));
    assert.equal(headers.length, 2, `Pair render must display 2 guest titles, got ${JSON.stringify(headers)}`);
    assert.notEqual(headers[0], headers[1], "Pair must contain two distinct guests");
    seenNums.add(headers[0]);
    seenNums.add(headers[1]);
  }
  assert.equal(seenNums.size, 6, "3 pair draws from 6-guest Fisher-Yates deck must cover all 6 guests without repeats");
});

test("Guestbook editNum reuses photo slot, Keep Existing Photo skips upload, archive promotion excludes Guest, and record_score/show_guest work", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(2),
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  const transport = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2500 });

  // Upload visitor #1 Alice (photo -> p_0.img) + record scores, then add 18 sticker visitors so Alice moves to archive!
  const aliceIdx = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(3);
  const aRes = await transport.uploadGuestbookEntry({ name: "Alice", note: "Original note", indices: aliceIdx });
  assert.equal(aRes.num, 1);
  assert.equal(aRes.slot, 0);

  await transport.rpc("record_score", { game: "dont-puff", outcome: "banked", pearls: 15, num: 1, name: "Alice" });
  await transport.rpc("record_score", { game: "memory", score: 6, num: 1, name: "Alice" });

  for (let i = 2; i <= 19; i++) {
    await transport.uploadGuestbookEntry({ name: i === 2 ? "Guest" : `V${i}`, note: `Hi ${i}`, sticker: "starfish" });
  }
  assert.equal(mock.getGuestbook().entries.some((e) => e.num === 1), false, "Alice should now be archived after >16 newer visitors");

  // Calling record_score with name "Guest" must NOT promote or overwrite Alice, while name "Alice" promotes her back to hot slot 0!
  const guestRes = await transport.rpc("record_score", { game: "dont-puff", outcome: "banked", pearls: 3, name: "Guest" });
  assert.equal(guestRes.entry, null, "Name 'Guest' must be ignored when looking up guest entries");

  const promScore = await transport.rpc("record_score", { game: "dont-puff", outcome: "banked", pearls: 19, name: "Alice" });
  assert.equal(promScore.promoted, true);
  assert.equal(mock.getGuestbook().entries[0].num, 1);
  assert.equal(mock.getGuestbook().entries[0].bestPearls, 19);
  assert.equal(mock.getGuestbook().entries[0].bestMemory, 6);

  // Edit Alice (#1) with keepPhoto: true -> preserves p_0.img, slot 0, and scores without increasing totalVisitors.
  const keepRes = await transport.uploadGuestbookEntry({
    name: "Alice",
    note: "Updated note keep photo",
    editNum: 1,
    keepPhoto: true,
  });
  assert.equal(keepRes.num, 1);
  assert.equal(keepRes.slot, 0);
  assert.equal(keepRes.totalVisitors, 19);
  assert.equal(mock.getGuestbook().entries[0].note, "Updated note keep photo");
  assert.equal(mock.getGuestbook().entries[0].bestPearls, 19);
  assert.equal(mock.files.get("p_0.img").length, 30980);

  // Edit Alice (#1) with a new photo -> reuses p_0.img in place without advancing head or evicting other slots!
  const headBefore = mock.getGuestbook().head;
  const aliceIdx2 = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(2);
  const newPhotoEdit = await transport.uploadGuestbookEntry({
    name: "Alice2",
    note: "New photo same slot",
    editNum: 1,
    indices: aliceIdx2,
  });
  assert.equal(newPhotoEdit.num, 1);
  assert.equal(newPhotoEdit.slot, 0);
  assert.equal(mock.getGuestbook().head, headBefore, "In-place editNum upload must reuse slot 0 without incrementing head");
  assert.equal(mock.getGuestbook().entries[0].bestPearls, 19, "Scores must survive photo update");

  // show_guest displays chosen entry & random pair cleanly, including personal high scores on e-ink banners.
  mock.log.renders.length = 0;
  const showSingle = await transport.rpc("show_guest", { num: 1 });
  assert.equal(showSingle.screen, "idle");
  assert.equal(showSingle.num, 1);
  await new Promise((r) => setTimeout(r, 80));
  const singleTexts = mock.log.renders[mock.log.renders.length - 1].texts;
  assert.ok(singleTexts.some((s) => s.includes("ALICE2 * 6M 19P")), `Expected personal scores on idle banner, got ${JSON.stringify(singleTexts)}`);

  mock.log.renders.length = 0;
  const showRand = await transport.rpc("show_guest", { screen: "pair", num: 1, num2: 3 });
  assert.equal(showRand.screen, "pair");
  assert.equal(showRand.nums.length, 2);
  await new Promise((r) => setTimeout(r, 80));
  const pairTexts = mock.log.renders[mock.log.renders.length - 1].texts;
  assert.ok(pairTexts.some((s) => s.includes("ALICE2 * 6M 19P")), `Expected personal scores on pair banner, got ${JSON.stringify(pairTexts)}`);

  const showRandDeck = await transport.rpc("show_guest", { random: true });
  assert.equal(showRandDeck.screen, "pair");
  assert.equal(showRandDeck.nums.length, 2);
});

test("Persistent 8KB two-bank flash log (flog0/flog1) buffers uploads in RAM, rotates banks, and reads via raw Storage without read_log RPC", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(1),
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  const transport = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2500 });

  await transport.rpc("ping");
  assert.equal(mock.files.has("flog0"), true);
  assert.equal(mock.files.get("flog0").length, 4096, "Flash log bank must pre-allocate exact 4096B size");
  assert.equal(mock.files.get("flog0").charCodeAt(4095), 0xff, "Unused flash log tail must be 0xFF-padded");

  // Verify no flash writes to flog0/flog1 occur while up !== null during chunked upload or on led_fx/read_log.
  let flogWritesDuringUp = 0;
  const origWrite = mock.storage.write;
  await transport.rpc("wr_start", { name: "porthole", size: 30980, direct: 1 });
  mock.storage.write = (name, data, off, total) => {
    if (name === "flog0" || name === "flog1") flogWritesDuringUp += 1;
    return origWrite(name, data, off, total);
  };
  await transport.rpc("ping"); // Triggers diagLog while up !== null -> buffered in logRing!
  assert.equal(flogWritesDuringUp, 0, "Active upload (up !== null) must buffer log entries in RAM without writing flash");
  mock.storage.write = origWrite;

  // Complete a sticker entry so fin_porthole clears up and flushes RAM ring, wait for async idle render, confirm led_fx skips flog, and push ping RPCs to rotate to flog1.
  await transport.rpc("fin_porthole", { name: "LogFlusher", note: "Flush upload ring", sticker: "happy-fugu" });
  await new Promise((r) => setTimeout(r, 40));
  const beforeNoise = mock.files.get("flog0");
  await transport.rpc("led_fx", { kind: "ble" });
  assert.equal(mock.files.get("flog0"), beforeNoise, "led_fx must not persist to flash log");

  for (let i = 0; i < 85; i++) {
    await transport.rpc("ping");
  }
  assert.equal(mock.files.has("flog1"), true, "Exceeding 4096B in flog0 must rotate cleanly to flog1");
  const fetched = await transport.fetchDeviceLog();
  assert.equal(fetched.activeBank, 1);
  assert.equal(fetched.seq1, 2);
  assert.ok(mock.files.get("flog1").startsWith("#seq=2\n"));
  assert.equal(fetched.text1.includes("#seq="), false, "fetchDeviceLog must strip #seq= header line");
  assert.ok(fetched.lines.some((l) => l.includes("ping")));
  assert.equal(fetched.lines.some((l) => l.includes("led_fx")), false, "led_fx must be omitted from flash logs");
  await assert.rejects(() => transport.rpc("read_log"), /unknown op read_log/);
  assert.equal(mock.files.has("diag.json"), false);
});

test("Zero-alloc setUploadLeds updates perimeter progress cleanly and index/app include diagnostics + profile controls without dashes", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(1),
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  const transport = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2500 });

  await transport.rpc("wr_start", { name: "porthole", size: 30980, direct: 1 });
  const halfChunk = Buffer.alloc(384, 1).toString("base64");
  await transport.rawWrite(`\x10FUGU.wr(0,"${halfChunk}",384)\n`);
  await mock.flushMicrotasks();
  assert.equal(mock.sandbox.Badge.ledOn, true);
  assert.ok(mock.sandbox.Badge.ledArray.some((v) => v > 0));

  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const appJs = fs.readFileSync(path.join(ROOT, "js/app.js"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "styles.css"), "utf8");
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  const polyfill = fs.readFileSync(path.join(ROOT, "badge/epaper_badge_polyfill.js"), "utf8");

  assert.match(html, /id="gb-profile-bar"/);
  assert.match(html, /id="gb-keep-photo"/);
  assert.match(html, /id="btn-gb-random-pair"/);
  assert.match(html, /width="352" height="352"/);
  assert.match(appJs, /Send Name & Photo/);
  assert.match(appJs, /Send Name & Sticker/);
  assert.match(appJs, /flushMemoryScoreToBadge/);
  assert.match(appJs, /mem_tap/);
  assert.match(appJs, /mem_err/);
  assert.match(appJs, /mem_seq/);
  assert.match(appJs, /fetchDeviceLog/);
  assert.match(appJs, /Log In \/ Edit/);

  const gamesJs = fs.readFileSync(path.join(ROOT, "js/games.js"), "utf8");
  const simJs = fs.readFileSync(path.join(ROOT, "js/simulator.js"), "utf8");
  for (const [label, txt] of [
    ["index.html", html],
    ["styles.css", css],
    ["js/app.js", appJs],
    ["js/games.js", gamesJs],
    ["js/simulator.js", simJs],
    ["badge/fugu_badge_app.js", BOOT_CODE],
    ["README.md", readme],
  ]) {
    assert.equal(
      /tictactoe|TicTacToeGame|Puffer Tac Toe|fuguWins|humanWins|REEF XO|topTtt/i.test(txt),
      false,
      `Removed Tic Tac Toe reference found in ${label}`
    );
  }

  for (const [label, txt] of [
    ["index.html", html],
    ["styles.css", css],
    ["js/app.js", appJs],
    ["js/epaper.js", fs.readFileSync(path.join(ROOT, "js/epaper.js"), "utf8")],
    ["js/ble_transport.js", fs.readFileSync(path.join(ROOT, "js/ble_transport.js"), "utf8")],
    ["js/games.js", fs.readFileSync(path.join(ROOT, "js/games.js"), "utf8")],
    ["README.md", readme],
    ["badge/fugu_badge_app.js", BOOT_CODE],
    ["badge/epaper_badge_polyfill.js", polyfill],
    ["tests/games.test.mjs", fs.readFileSync(path.join(ROOT, "tests/games.test.mjs"), "utf8")],
  ]) {
    assert.equal(/[\u2013\u2014]/.test(txt), false, `Disallowed typographic en/em dash found in ${label}`);
  }
});

test("Strobe-free 8-LED C-arc engine never calls setLEDs(1), drives ARC_IDX 1..8, and supports probe_idx & win_human/mem LED cues", async (t) => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: false,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());

  // 1. MockBadge.setLEDs(1) simulates white flash strobe (0xFF); firmware must never call it when setLEDArray exists.
  mock.sandbox.Badge.setLEDs(1);
  assert.equal(mock.sandbox.Badge.ledArray.every((v) => v === 0xff), true, "MockBadge.setLEDs(1) must fill white strobe");
  mock.sandbox.Badge.setLEDs(0);
  assert.equal(mock.sandbox.Badge.ledOn, false);

  let whiteStrobeCalls = 0;
  const origSetLEDs = mock.sandbox.Badge.setLEDs;
  mock.sandbox.Badge.setLEDs = (r, g, b) => {
    if (r && g === undefined) whiteStrobeCalls += 1;
    return origSetLEDs(r, g, b);
  };

  mock.sandbox.FUGU.start();
  await mock.flushMicrotasks();
  const transport = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2500 });

  function readStripRgb(arr) {
    const out = [];
    for (let i = 0; i < 10; i++) out.push([arr[i * 3 + 1], arr[i * 3], arr[i * 3 + 2]]);
    return out;
  }

  // Upload frontier breathing keeps occluded indices 0 & 9 zero and frontier >= 30% floor.
  await transport.rpc("wr_start", { name: "porthole", size: PORTHOLE_BYTES, direct: 1 });
  const halfChunk = Buffer.alloc(384, 1).toString("base64");
  await transport.rawWrite(`\x10FUGU.wr(0,"${halfChunk}",384)\n`);
  await mock.flushMicrotasks();
  let strip = readStripRgb(mock.sandbox.Badge.ledArray);
  assert.deepEqual(strip[0], [0, 0, 0], "Occluded LED 0 must stay dark during normal C-arc effects");
  assert.deepEqual(strip[9], [0, 0, 0], "Occluded LED 9 must stay dark during normal C-arc effects");
  assert.ok(strip[1][2] > 0 && strip[1][2] <= 115, "C-arc LEDs scale comfort brightness");
  await transport.rpc("wr_abort");
  assert.equal(mock.sandbox.Badge.ledOn, false);
  assert.equal(mock.sandbox.LED_EN.value, 0);

  // win_human -> kelp emerald ripple; mem_tap -> corner cyan; mem_err -> red/orange across all 10 LEDs.
  await transport.rpc("led_fx", { kind: "win_human", outcome: "banked" });
  await mock.advanceTimeAsync(400);
  strip = readStripRgb(mock.sandbox.Badge.ledArray);
  assert.equal(strip[0].every((v) => v === 0) && strip[9].every((v) => v === 0), true);
  assert.ok(strip[4][1] > strip[4][0], "Human banked victory must pulse kelp emerald ripple");

  await transport.rpc("led_fx", { kind: "mem_tap", s: "0" });
  strip = readStripRgb(mock.sandbox.Badge.ledArray);
  assert.ok(strip[0][2] > 0 && strip[0][1] > 0 && strip[0][0] === 0, "mem_tap corner 0 must start with soft cyan glow at frame 0");
  await mock.advanceTimeAsync(75);
  strip = readStripRgb(mock.sandbox.Badge.ledArray);
  assert.ok(strip[0][2] > 150 && strip[0][1] > 120, "mem_tap corner 0 must reach peak cyan glow after 60ms fade-in");

  await transport.rpc("led_fx", { kind: "mem_err", r: 255, g: 60, b: 20 });
  await mock.advanceTimeAsync(150);
  strip = readStripRgb(mock.sandbox.Badge.ledArray);
  assert.ok(strip[0][0] > 70 && strip[9][0] > 70, "mem_err must pulse red/orange across all 10 LEDs");

  // probe_idx lights ONLY the requested physical index (including 0 and 9!).
  for (const probeIdx of [0, 5, 9]) {
    await transport.rpc("led_fx", { kind: "probe_idx", idx: probeIdx });
    strip = readStripRgb(mock.sandbox.Badge.ledArray);
    for (let i = 0; i < 10; i++) {
      if (i === probeIdx) assert.ok(strip[i].some((v) => v > 0), `probe_idx ${probeIdx} must light physical index ${i}`);
      else assert.deepEqual(strip[i], [0, 0, 0], `probe_idx ${probeIdx} must keep index ${i} dark`);
    }
  }
  await mock.advanceTimeAsync(2200);
  assert.equal(mock.sandbox.Badge.ledOn, false);
  assert.equal(mock.sandbox.LED_EN.value, 0);
  assert.equal(whiteStrobeCalls, 0, "Firmware must never call Badge.setLEDs(1) white strobe when setLEDArray exists");
});

test("Boot wakeup latch (__FUGU_BOOT_BTN__ & peek32) captures brief BTN1/BTN2 taps, removes steady blue boot flash, and cleans up renderLedDelayTimer", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(1),
    }))
  );
  // 1. Hardware latch peek32 & zero steady-blue boot flash on ESP32C3_IDF4 .boot0 + .bootcde coldBoot.
  let activeBootBtnTest = 0;
  const polyMock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    boot0Code: POLYFILL_CODE,
    useFakeTimers: true,
    autoStart: false,
    noEchoNoise: true,
  });
  t.after(() => polyMock.destroy());
  polyMock.storage.write("fugu_sprites.bin", spritesPackBytes);
  polyMock.sandbox.peek32 = (addr) => {
    if (addr !== 0x60008110) return 0;
    return activeBootBtnTest === 1 ? 8 : (activeBootBtnTest === 2 ? 4 : 0);
  };
  polyMock.D3.set();
  polyMock.D2.set();

  // BTN1 hardware latch (GPIO3 -> bit 3 = 8) while pin already released!
  activeBootBtnTest = 1;
  polyMock.coldBoot({ cause: 0, pin: null });
  assert.equal(polyMock.sandbox.__FUGU_BOOT_BTN__, 1, "peek32 bit 3 (GPIO3) must capture brief BTN1 deep-sleep tap");
  assert.equal(polyMock.sandbox.D4.read(), 0, ".boot0 must hold LED_EN=0 across boot");
  assert.equal(!polyMock.sandbox.Badge.ledArray || polyMock.sandbox.Badge.ledArray.every((v) => v === 0), true, ".boot0 must never pulse NeoPixels on wake");
  polyMock.sandbox.FUGU.start();
  assert.equal(polyMock.sandbox.__FUGU_BOOT_BTN__, undefined, "start() must read and clear __FUGU_BOOT_BTN__");
  assert.equal(polyMock.sandbox.FUGU._status().mode, "awake");
  assert.equal(polyMock.sandbox.Badge.ledOn, true, "BTN1 wake must start top-down cascade");

  // BTN2 hardware latch (GPIO2 -> bit 2 = 4) boots directly into BLE mode.
  activeBootBtnTest = 2;
  polyMock.coldBoot({ cause: 0, pin: null });
  assert.equal(polyMock.sandbox.__FUGU_BOOT_BTN__, 2, "peek32 bit 2 (GPIO2) must capture brief BTN2 deep-sleep tap");
  polyMock.sandbox.FUGU.start();
  assert.equal(polyMock.sandbox.FUGU._status().mode, "ble", "BTN2 latch must boot into BLE mode");

  // 2. Pre-seeded __FUGU_BOOT_BTN__ = 1, ledHoldUntil handoff, and renderLedDelayTimer cleanup on slow/fast/failed renders.
  const mockPre = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    useFakeTimers: true,
    autoStart: false,
    noEchoNoise: true,
  });
  t.after(() => mockPre.destroy());
  mockPre.storage.write("fugu_sprites.bin", spritesPackBytes);
  mockPre.sandbox.__FUGU_BOOT_BTN__ = 1;
  mockPre.setRenderDelayMs(1800);
  mockPre.sandbox.FUGU.start();
  assert.equal(mockPre.sandbox.__FUGU_BOOT_BTN__, undefined);
  assert.equal(mockPre.sandbox.FUGU._status().mode, "awake");
  assert.equal(mockPre.sandbox.Badge.ledOn, true, "BTN1 wake must start top-down cascade");
  await mockPre.advanceTimeAsync(600);
  assert.equal(mockPre.sandbox.Badge.ledOn, true);
  await mockPre.advanceTimeAsync(500); // > 900ms -> renderLedDelayTimer transitions to render wave
  assert.equal(mockPre.sandbox.Badge.ledOn, true);
  await mockPre.advanceTimeAsync(850); // render finishes at 1800ms
  assert.equal(mockPre.sandbox.Badge.ledOn, false);
  assert.equal(mockPre.sandbox.LED_EN.value, 0);

  // Fast render (< 900ms): "btn1" LED animation intentionally stays alive across fast render_done until its 1300ms duration completes.
  mockPre.setRenderDelayMs(100);
  mockPre.triggerBtn1();
  await mockPre.advanceTimeAsync(200);
  assert.equal(mockPre.sandbox.Badge.ledOn, true, "btn1 LED animation must stay alive across fast render_done");
  await mockPre.advanceTimeAsync(1150);
  assert.equal(mockPre.sandbox.Badge.ledOn, false, "btn1 LED animation must turn off cleanly once 1300ms duration elapses");

  mockPre.setRenderDelayMs(1200);
  mockPre.setRenderFailureNext(true);
  mockPre.triggerBtn1();
  await mockPre.advanceTimeAsync(1500);
  assert.equal(mockPre.sandbox.Badge.ledOn, false, "Failed render must leave LEDs dark");
  assert.equal(mockPre.sandbox.LED_EN.value, 0);
  assert.deepEqual(
    mockPre.activeWatches().map((w) => ({ edge: w.opts.edge, debounce: w.opts.debounce })),
    [{ edge: "both", debounce: 20 }, { edge: "rising", debounce: 20 }]
  );
  assert.deepEqual(
    polyMock.activeWatches().map((w) => ({ edge: w.opts.edge, debounce: w.opts.debounce })),
    [{ edge: "both", debounce: 5 }, { edge: "falling", debounce: 5 }]
  );
});

test("Offset-0 pinning, native .boot0 preservation, fugu_sprites CRC skip, crash-safe pre-code relocation, and wr_start 32-slot trash-first compaction", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(2),
    }))
  );
  // Scenario A: Native EPAPER_BADGE with user's unrelated .boot0, matching fugu_sprites.bin, and pre-code p_0.img (352x352 FP) + p_1.img (legacy 250x250) + JSON ahead of .bootcde.
  const mock = createMockBadgeRuntime({
    bootCode: null,
    firmwareVersion: "2v30",
    boardName: "EPAPER_BADGE",
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());

  const userBoot0 = "// custom user boot0 script\nglobal.__USER_BOOT0__ = 42;\n";
  mock.storage.write(".boot0", userBoot0);
  const p352 = new Uint8Array(PORTHOLE_BYTES);
  p352[0] = 0x46; p352[1] = 0x56; p352[2] = 0x60; p352[3] = 0x01;
  p352[4] = 0xAA; p352[PORTHOLE_BYTES - 1] = 0x55;
  const p352Arch = new Uint8Array(PORTHOLE_BYTES);
  p352Arch[0] = 0x46; p352Arch[1] = 0x56; p352Arch[2] = 0x60; p352Arch[3] = 0x01;
  p352Arch[4] = 0x33; p352Arch[PORTHOLE_BYTES - 1] = 0x77;
  const legacyFp = new Uint8Array(PORTHOLE_BYTES);
  legacyFp[0] = 0x46; legacyFp[1] = 0x50; legacyFp[2] = 0x60; legacyFp[3] = 0x01;

  mock.storage.write("p_0.img", p352);
  mock.storage.write("p_1.img", p352Arch);
  mock.storage.write("p_7.img", legacyFp);
  mock.storage.writeJSON("state.json", { fuguWins: 3, humanWins: 2, draws: 1, bestPearls: 17, bestHolder: "Mia", ambientPose: 1 });
  mock.storage.writeJSON("guestbook.json", {
    totalVisitors: 2,
    head: 0,
    archiveCount: 1,
    entries: [{ num: 2, name: "Mia", note: "Pre-code FV", slot: 0 }],
  });
  mock.storage.writeJSON("gb_archive.json", [{ num: 1, name: "Old", note: "Archived FV", slot: 1 }]);
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  mock.storage.write(".bootcde", "// old bootcde\n");

  // Track invariants across EVERY flash mutation during installBadgeApp:
  // 1) state.json/guestbook.json/gb_archive.json must NEVER disappear from flash!
  // 2) No chunks may stream to fugu_sprites.bin when flash CRC already matches!
  let metadataMissingMidReloc = false;
  let spriteChunksUploaded = 0;
  let relocSeen = false;
  const origWrite = mock.storage.write;
  const origErase = mock.storage.erase;
  const checkMetaIntact = () => {
    if (relocSeen && (!mock.files.has("guestbook.json") || !mock.files.has("state.json") || !mock.files.has("gb_archive.json"))) {
      metadataMissingMidReloc = true;
    }
  };
  mock.storage.write = (name, data, off, totalSize) => {
    if (name === "fugu_sprites.bin") spriteChunksUploaded += 1;
    if (/^p_\d+\.img$/.test(name) && Number(name.match(/\d+/)[0]) >= 2) relocSeen = true;
    const res = origWrite(name, data, off, totalSize);
    checkMetaIntact();
    return res;
  };
  mock.storage.erase = (name) => {
    const res = origErase(name);
    checkMetaIntact();
    return res;
  };

  const transport = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2500 });
  const res = await transport.installBadgeApp({
    bootCode: BOOT_CODE,
    spritesPackBytes,
    preserveGuestbook: true,
  });
  assert.equal(res.spritesSkipped, true, "Matching fugu_sprites.bin CRC must skip re-upload");
  assert.equal(spriteChunksUploaded, 0);
  assert.equal(metadataMissingMidReloc, false, "Metadata must stay intact on flash throughout relocation");
  assert.equal(mock.files.get(".boot0"), userBoot0, "Unrelated user .boot0 on EPAPER_BADGE must be preserved");
  assert.equal(mock.files.has("p_mv.tmp"), false);

  const ls = mock.storage.list();
  const bootIdx = ls.indexOf(".bootcde");
  assert.ok(bootIdx >= 0);
  for (const fn of ls) {
    if (/^(state\.json|guestbook\.json|gb_archive\.json|p_\d+\.img|flog0|flog1)$/.test(fn)) {
      assert.ok(ls.indexOf(fn) > bootIdx, `Mutable file ${fn} must sit behind .bootcde in flash (${JSON.stringify(ls)})`);
    }
  }
  const gbAfter = mock.getGuestbook();
  assert.equal(gbAfter.entries[0].slot >= 2 && gbAfter.entries[0].slot < 32, true);
  assert.equal(mock.files.get(`p_${gbAfter.entries[0].slot}.img`).length, PORTHOLE_BYTES);
  const archAfter = mock.storage.readJSON("gb_archive.json");
  assert.equal(archAfter[0].slot >= 2 && archAfter[0].slot < 32, true);
  assert.equal(mock.files.get(`p_${archAfter[0].slot}.img`).length, PORTHOLE_BYTES);
  assert.equal(mock.files.has("p_7.img"), false, "Pre-firmware legacy FP photo must be erased rather than relocated");

  // Scenario B: Only p_0.img precedes .bootcde while guestbook.json sits behind .bootcde -> host still updates post-code JSON to relocated slot.
  mock.storage.erase(`p_${gbAfter.entries[0].slot}.img`);
  const entriesB = mock.getGuestbook();
  entriesB.entries[0].slot = 0;
  mock.storage.write("p_0.img", p352);
  mock.storage.write(".bootcde", "// old2");
  mock.storage.writeJSON("guestbook.json", entriesB);
  await transport.installBadgeApp({ bootCode: BOOT_CODE, spritesPackBytes, preserveGuestbook: true });
  const lsB = mock.storage.list();
  const bIdxB = lsB.indexOf(".bootcde");
  const movedSlot = mock.getGuestbook().entries[0].slot;
  assert.notEqual(movedSlot, 0);
  assert.ok(lsB.indexOf(`p_${movedSlot}.img`) > bIdxB);

  // Scenario C: !preserveGuestbook erases all 0..31 slots.
  mock.storage.write("p_27.img", p352);
  await transport.installBadgeApp({ bootCode: BOOT_CODE, spritesPackBytes, preserveGuestbook: false });
  assert.equal(mock.storage.list(/^p_\d+\.img$/).length, 0);

  // Scenario D: wr_start trash-first compaction & 32-slot <=16 photo cap + js/app.js slot 0..31 preservation.
  const lowMock = createMockBadgeRuntime({
    bootCode: compactBootCode(BOOT_CODE),
    firmwareVersion: "2v30",
    maxFlashBytes: 240 * 1024,
    noEchoNoise: true,
  });
  t.after(() => lowMock.destroy());
  lowMock.storage.write("fugu_sprites.bin", spritesPackBytes);
  const lowTx = createBadgeTransport({ customConnection: lowMock.connection, rpcTimeoutMs: 2500 });
  const samplePortrait = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(2);
  await lowTx.uploadGuestbookEntry({ name: "Keep1", note: "1", indices: samplePortrait });
  await lowTx.uploadGuestbookEntry({ name: "Keep2", note: "2", indices: samplePortrait });
  // Create 85 KB of reclaimed-on-compact trash without lowering active space -> trash-first compact retains Keep1 & Keep2!
  lowMock.storage.write("trash_filler.bin", "X".repeat(85 * 1024));
  lowMock.storage.erase("trash_filler.bin");
  assert.ok(lowMock.storage.getFree() < 56000);
  const res3 = await lowTx.uploadGuestbookEntry({ name: "Keep3", note: "3", indices: samplePortrait });
  assert.equal(res3.ok, true);
  assert.equal(lowMock.storage.list(/^p_\d+\.img$/).length, 3, "Trash-first compact() must reclaim trash before evicting valid photos");

  // Large 896KB flash: uploading 18 portraits enforces <= 16 active photo files and picks unused slots in 0..31!
  const poolMock = createMockBadgeRuntime({ bootCode: BOOT_CODE, firmwareVersion: "2v30", noEchoNoise: true });
  t.after(() => poolMock.destroy());
  poolMock.storage.write("fugu_sprites.bin", spritesPackBytes);
  const poolTx = createBadgeTransport({ customConnection: poolMock.connection, rpcTimeoutMs: 2500 });
  const assignedSlots = new Set();
  for (let i = 1; i <= 18; i++) {
    const r = await poolTx.uploadGuestbookEntry({ name: `P${i}`, note: `N${i}`, indices: samplePortrait });
    assignedSlots.add(r.slot);
    assert.ok(poolMock.storage.list(/^p_\d+\.img$/).length <= 16, "Active photo count must never exceed 16");
  }
  assert.ok(Math.max(...assignedSlots) >= 16, "32-slot pool must allocate slots 16..31");
  const appJs = fs.readFileSync(path.join(ROOT, "js/app.js"), "utf8");
  assert.equal(/\.slot\s*%\s*16/.test(appJs), false, "js/app.js must not truncate 0..31 photo slots with % 16");
});

test("FV-only circular portholes, 1.5x randomized pair Fugu + mod=3 QR, and 2x-4x Guestbook typography", async (t) => {
  // 1. applyPortholeCornerMask + encodePortholePortrait prevents colored/dark corners from bleeding Atkinson noise inward.
  const rgba = new Uint8ClampedArray(PORTHOLE_SIZE * PORTHOLE_SIZE * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 0; rgba[i + 1] = 0; rgba[i + 2] = 0; rgba[i + 3] = 255; // solid black
  }
  const maskedIndices = encodePortholePortrait(rgba, PORTHOLE_SIZE, PORTHOLE_SIZE, { brightness: -20, contrast: 38, rInner: 166 });
  assert.equal(maskedIndices[0], 1, "Top-left corner outside rInner=166 must be EPAPER4 white");
  assert.equal(maskedIndices[PORTHOLE_SIZE * PORTHOLE_SIZE - 1], 1, "Bottom-right corner outside rInner=166 must be EPAPER4 white");
  const midIdx = maskedIndices[176 * PORTHOLE_SIZE + 176];
  assert.equal(midIdx, 0, "Interior black center must remain pure black without white/noise distortion");
  // Check top interior pixel near (176, 12) has zero inward bleeding from black corners (stays black=0).
  assert.equal(maskedIndices[12 * PORTHOLE_SIZE + 176], 0);

  // 2. Render idle (empty, photo, sticker), puff, and pair across 10 bands in MockBadge sliced mode.
  const fuguSprite0 = new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(0);
  fuguSprite0[0] = 1; // white pixel at (0,0) to verify transparent:1 skips overwriting white/bg!
  const stickerWithWhiteCorners = applyPortholeCornerMask(new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(2), SPRITE_SIZE, SPRITE_SIZE, 41);
  const pack = buildSpritesPack(
    Array.from({ length: 8 }, (_, idx) => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: idx === 0 ? fuguSprite0 : stickerWithWhiteCorners,
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    autoStart: false,
    slicedRendering: true,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", pack);
  mock.sandbox.FUGU.start();
  await mock.flushMicrotasks();

  // Empty guestbook invite card & puff mascot must remain ring-free (zero fillCircle/drawCircle calls).
  mock.log.renders.length = 0;
  mock.sandbox.FUGU.enqueueRender({ screen: "idle", stage: 0 });
  await mock.flushMicrotasks();
  let emptyRender = mock.log.renders[0];
  assert.equal(emptyRender.ops.some((o) => o[0] === "drawCircle" || o[0] === "fillCircle"), false, "Empty-guestbook invite card must remain ring-free");
  assert.equal(emptyRender.ops.some((o) => o[0] === "drawRect" && o[2] < 360 && o[1] < 20 && o[3] > 300), false, "Square photo frame border must not be drawn");

  const transport = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2500 });
  await transport.uploadGuestbookEntry({ name: "Coral", note: "Short note", indices: new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(3) });
  await transport.uploadGuestbookEntry({ name: "Wave", note: "A much longer 38-char visitor greeting", sticker: "starfish" });
  await mock.flushMicrotasks();

  // Check drawPhotoCard has zero Math.sqrt or legacy 4-circle vector bezel fallback.
  const drawPhotoSrc = BOOT_CODE.slice(BOOT_CODE.indexOf("function drawPhotoCard"), BOOT_CODE.indexOf("function resolveEntryCard"));
  assert.equal(drawPhotoSrc.includes("Math.sqrt"), false, "drawPhotoCard must have zero Math.sqrt loops");
  assert.equal(drawPhotoSrc.includes("drawCircle"), false, "drawPhotoCard must not draw legacy 4-circle bezel fallback");
  mock.log.renders.length = 0;
  await transport.rpc("set_pose", { screen: "puff", featuredNum: 2 });
  await mock.flushMicrotasks();
  const puffRender = mock.log.renders[mock.log.renders.length - 1];
  assert.equal(puffRender.ops.some((o) => o[0] === "fillCircle" || o[0] === "drawCircle"), false, "FV-only build draws zero firmware bezel circles on puff");
  const idleBanner = puffRender.textEntries.find((t) => t.text === "WAVE");
  assert.ok(idleBanner && idleBanner.fontSize >= 28 && idleBanner.fontSize <= 30, "Name banner must use ~28-30px Vector font");
  const idleNote = puffRender.textEntries.find((t) => t.text.includes("A much longer"));
  assert.ok(idleNote && idleNote.fontSize === 24, "Idle visitor note must use 24px Vector font");
  const idleCounter = puffRender.textEntries.find((t) => t.text.startsWith("Reef Guests:"));
  assert.ok(idleCounter && idleCounter.fontSize === 22);

  // Check pair screen: FV photo + sticker with 1.5x (132x132) transparent Fugu & mod=3 (99x99) QR via passthrough opts.
  mock.log.renders.length = 0;
  await transport.rpc("show_guest", { screen: "pair", num: 2, num2: 1, fuguSlot: 0, qrTop: true, flipX: false });
  await mock.flushMicrotasks();
  const pairRender = mock.log.renders[mock.log.renders.length - 1];
  assert.equal(pairRender.ops.some((o) => o[0] === "fillCircle" || o[0] === "drawCircle"), false, "Pair screen draws zero firmware bezel circles");
  assert.equal(pairRender.framebuffer[55 * 800 + 628], 3, "Right FV-framed photo blits untouched without firmware bezel overwrite");
  const fugu15Strips = pairRender.imageEntries.filter((e) => e.width === 132 && e.x === 336);
  const fugu15Height = fugu15Strips.reduce((sum, e) => sum + e.height, 0);
  assert.equal(fugu15Height, 132, `Pair layout must draw 1.5x (132x132) Fugu at x=336 (got h=${fugu15Height})`);
  assert.equal(fugu15Strips.every((e) => e.transparent === 1), true, "1.5x pair Fugu must set transparent: 1");
  assert.equal(fugu15Strips[0].y, 260, "qrTop:true places center slot-0 Fugu at y=260");
  // Check mod=3 QR border (99x99 at x=350, y=40)
  assert.equal(pairRender.ops.some((o) => o[0] === "drawRect" && o[1] === 350 && o[2] === 40 && o[3] === 448 && o[4] === 138), true, "Pair screen must draw 99x99 mod=3 QR at (350,40)");

  // Legacy unframed "FP" file on flash is rejected by inspectPhotoFile and falls back cleanly to Reef Sticker (zero bezel circles).
  const legacyFpBytes = new Uint8Array(PORTHOLE_BYTES);
  legacyFpBytes[0] = 0x46; legacyFpBytes[1] = 0x50; legacyFpBytes[2] = 0x60; legacyFpBytes[3] = 0x01;
  legacyFpBytes.fill(0x55, 4);
  mock.storage.write("p_5.img", legacyFpBytes);
  const gbLeg = mock.getGuestbook();
  gbLeg.entries.unshift({ num: 99, name: "LegacyFP", note: "Unframed FP rejected", slot: 5, sticker: null });
  gbLeg.totalVisitors = 99;
  mock.storage.writeJSON("guestbook.json", gbLeg);
  mock.log.renders.length = 0;
  await transport.rpc("show_guest", { screen: "idle", num: 99 });
  await mock.flushMicrotasks();
  const fpRender = mock.log.renders[mock.log.renders.length - 1];
  assert.equal(fpRender.ops.some((o) => o[0] === "drawCircle"), false, "Rejected legacy FP falls back to sticker with zero bezel circles");
  assert.equal(fpRender.framebuffer[184 * 800 + 188], 2, "Rejected legacy FP renders fallback yellow Reef Sticker");

  // Corner pixels outside left sticker must remain clean white (1).
  assert.equal(pairRender.framebuffer[42 * 800 + 18], 1);
  // Check banner & note sizes within 800x480 bounds.
  const pairBanner = pairRender.textEntries.find((t) => t.text === "WAVE");
  assert.ok(pairBanner && pairBanner.fontSize >= 26 && pairBanner.fontSize <= 30);
  const pairCounter = pairRender.textEntries.find((t) => t.text.includes("2 Visitors"));
  assert.ok(pairCounter && pairCounter.fontSize >= 20 && pairCounter.fontSize <= 22);
});

test("wr_abort cleans up failed chunked uploads immediately over USB-C/BLE and 30s inactivity timer clears partial uploads", async (t) => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());

  // 1. Late FUGU.wr() chunk when up === null must be ignored cleanly without creating upload.tmp.
  await mock.connection.write(`\x10FUGU.wr(0,"${Buffer.alloc(384, 1).toString("base64")}",384)\n`);
  assert.equal(mock.files.has("upload.tmp"), false);
  assert.equal(mock.files.has("p_0.img"), false);

  // 2. Simulate ACK failure mid-upload in _writeChunkedViaFugu -> transport sends wr_abort immediately without disconnecting.
  let failChunkOnce = true;
  const flakyConn = {
    isOpen: true,
    on: (ev, fn) => mock.connection.on(ev, fn),
    close: () => mock.connection.close(),
    write(str, cb) {
      if (failChunkOnce && str.includes("FUGU.wr(384,")) {
        failChunkOnce = false;
        // Simulate unrecoverable failure after exhausting single retry by throwing transport error
        return Promise.reject(new Error("USB-C Serial write aborted"));
      }
      return mock.connection.write(str, cb);
    },
  };
  const transport = createBadgeTransport({
    customConnection: flakyConn,
    ackTimeoutMs: 50,
    rpcTimeoutMs: 1000,
    maxRetries: 1,
  });

  const portrait = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(2);
  await assert.rejects(
    () => transport.uploadGuestbookEntry({ name: "Drop", note: "Mid-chunk fail", indices: portrait }),
    /USB-C Serial write aborted/
  );
  await mock.flushMicrotasks();
  assert.equal(mock.files.has("p_0.img"), false, "wr_abort must erase partial p_0.img immediately");
  assert.equal(mock.sandbox.Badge.ledOn, false, "wr_abort must turn LEDs off");

  // 3. 30-second upload inactivity timeout also triggers abortUpload cleanly and unblocks flushLogRing.
  await transport.rpc("wr_start", { name: "porthole", size: PORTHOLE_BYTES, direct: 1 });
  await transport.rawWrite(`\x10FUGU.wr(0,"${Buffer.alloc(384, 1).toString("base64")}",384)\n`);
  assert.equal(mock.files.has("p_0.img"), true);
  assert.equal(mock.sandbox.Badge.ledOn, true);
  await mock.advanceTimeAsync(31000);
  assert.equal(mock.files.has("p_0.img"), false, ">30s stalled upload must erase partial slot file");
  assert.equal(mock.sandbox.Badge.ledOn, false);
  const logAfter = await transport.fetchDeviceLog();
  assert.ok(logAfter.lines.some((l) => l.includes("wr_abort")));
});

test("Fix 1: Espruino unquoted Storage.writeJSON handling in MockStorage, fugu_badge_app, and installBadgeApp relocation", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(1),
    }))
  );
  const mock = createMockBadgeRuntime({
    boardName: "ESP32C3",
    firmwareVersion: "2v29",
    boot0Code: POLYFILL_CODE,
    bootCode: BOOT_CODE,
    omitNativeBadge: true,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);

  // 1. MockStorage.writeJSON reproduces Espruino's unquoted identifier keys, while readJSON parses both formats.
  mock.storage.writeJSON("tmp_unquoted.json", { ambientPose: 0, shakeCount: 2, note: "reef" });
  const rawMockJson = mock.files.get("tmp_unquoted.json");
  assert.match(rawMockJson, /^\{ambientPose:0,shakeCount:2,note:"reef"\}$/);
  assert.throws(() => JSON.parse(rawMockJson));
  assert.deepEqual(mock.storage.readJSON("tmp_unquoted.json", true), {
    ambientPose: 0,
    shakeCount: 2,
    note: "reef",
  });
  mock.storage.erase("tmp_unquoted.json");

  // 2. Real fugu_badge_app.js wJ() writes strict RFC 8259 JSON via Storage.write(..., JSON.stringify(...)).
  const trVerify = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2500 });
  await trVerify.rpc("fin_porthole", { name: "StrictJson", note: "Quoted keys", sticker: "happy-fugu" });
  const writtenGb = mock.files.get("guestbook.json");
  assert.ok(writtenGb && writtenGb.includes('"totalVisitors"'), "fugu_badge_app must write quoted JSON keys");
  assert.doesNotThrow(() => JSON.parse(writtenGb));

  // 3. Reconstruct exact ESP32C3 hardware flash layout where state.json (unquoted keys!) precedes .boot0/.bootcde.
  const seededPhoto = packEPAPER4WithHeader(PORTHOLE_SIZE, PORTHOLE_SIZE, new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(1));
  mock.files.clear();
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  mock.storage.writeJSON("state.json", { ambientPose: 0, shakeCount: 0, ttt: { humanWins: 1, fuguWins: 0, draws: 0 } });
  mock.storage.write(".boot0", compactBootCode(POLYFILL_CODE));
  mock.storage.write(".bootcde", compactBootCode(BOOT_CODE));
  mock.storage.write("p_4.img", seededPhoto);
  mock.storage.write("p_5.img", seededPhoto);
  mock.storage.write("p_6.img", seededPhoto);
  mock.storage.writeJSON("guestbook.json", {
    totalVisitors: 3,
    head: 7,
    archiveCount: 0,
    entries: [
      { num: 3, name: "Coral", note: "Hi!", slot: 6 },
      { num: 2, name: "Bubbles", note: "Reef", slot: 5 },
      { num: 1, name: "Finn", note: "Wave", slot: 4 },
    ],
  });
  assert.deepEqual(mock.storage.list(), [
    "fugu_sprites.bin",
    "state.json",
    ".boot0",
    ".bootcde",
    "p_4.img",
    "p_5.img",
    "p_6.img",
    "guestbook.json",
  ]);

  const res = await trVerify.installBadgeApp({
    bootCode: BOOT_CODE,
    polyfillCode: POLYFILL_CODE,
    spritesPackBytes,
    preserveGuestbook: true,
  });
  assert.equal(res.state.ok, true);
  assert.equal(res.state.totalVisitors, 3);
  assert.equal(res.state.guestbook.length, 3);
  assert.equal(mock.sandbox.__FUGU_J__, undefined, "__FUGU_J__ temporary global must be deleted cleanly");
  assert.doesNotThrow(() => JSON.parse(mock.files.get("state.json")), "Relocated state.json must be strict JSON");

  const finalList = mock.storage.list();
  const bootIdx = Math.min(finalList.indexOf(".boot0"), finalList.indexOf(".bootcde"));
  assert.ok(finalList.indexOf("state.json") > bootIdx, "state.json must relocate after firmware");

  // 4. Corrupt pre-code state.json is erased and recovered, whereas corrupt guestbook.json aborts relocation.
  const gbSnapshot = mock.files.get("guestbook.json");
  mock.files.clear();
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  mock.storage.write("state.json", "{broken_unterminated");
  mock.storage.write(".boot0", compactBootCode(POLYFILL_CODE));
  mock.storage.write(".bootcde", compactBootCode(BOOT_CODE));
  mock.storage.write("guestbook.json", gbSnapshot);

  const installLogs = [];
  const offLog = trVerify.onEvent((ev) => {
    if (ev.type === "console") installLogs.push(ev.line);
  });
  const recovered = await trVerify.installBadgeApp({
    bootCode: BOOT_CODE,
    polyfillCode: POLYFILL_CODE,
    spritesPackBytes,
    preserveGuestbook: true,
  });
  offLog();
  assert.equal(recovered.state.totalVisitors, 3);
  assert.ok(installLogs.some((l) => l.includes("Erasing invalid pre-firmware state.json.")));
  const recoveredLs = mock.storage.list();
  const recoveredBootIdx = Math.min(recoveredLs.indexOf(".boot0"), recoveredLs.indexOf(".bootcde"));
  assert.ok(
    !recoveredLs.includes("state.json") || recoveredLs.indexOf("state.json") > recoveredBootIdx,
    "Corrupt pre-firmware state.json must be erased before boot"
  );
  if (mock.files.has("state.json")) {
    assert.doesNotThrow(() => JSON.parse(mock.files.get("state.json")), "Recreated state.json must be valid JSON");
  }

  mock.files.clear();
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  mock.storage.write("state.json", '{"ambientPose":0}');
  mock.storage.write(".boot0", compactBootCode(POLYFILL_CODE));
  mock.storage.write(".bootcde", compactBootCode(BOOT_CODE));
  mock.storage.write("guestbook.json", "{corrupt_guestbook");

  await assert.rejects(
    () =>
      trVerify.installBadgeApp({
        bootCode: BOOT_CODE,
        polyfillCode: POLYFILL_CODE,
        spritesPackBytes,
        preserveGuestbook: true,
      }),
    /Refusing flash relocation: corrupt guestbook\.json/
  );
});

test("Fix 2: fetchDeviceLog works without global.FUGU (1 round-trip when empty) and pre-fetches on install failure", async (t) => {
  const mock = createMockBadgeRuntime({
    boardName: "ESP32C3",
    firmwareVersion: "2v29",
    omitNativeBadge: true,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());

  let writeCount = 0;
  const countedConn = {
    isOpen: true,
    on: (ev, fn) => mock.connection.on(ev, fn),
    close: () => mock.connection.close(),
    write(data, cb) {
      writeCount += 1;
      assert.equal(String(data).includes("FUGU.rpc("), false, "fetchDeviceLog must never invoke FUGU.rpc directly");
      return mock.connection.write(data, cb);
    },
  };
  const transport = createBadgeTransport({ customConnection: countedConn, rpcTimeoutMs: 2000 });

  // 1. Blank board (hasFugu: false, no flog0/flog1): completes in 1 round-trip cleanly.
  const emptyLog = await transport.fetchDeviceLog();
  assert.equal(writeCount, 1, "Empty board fetchDeviceLog must finish in 1 round-trip");
  assert.deepEqual(emptyLog.lines, []);
  assert.equal(emptyLog.text, "");

  // 2. Orphaned flog0 after failed .bootcde boot (still hasFugu: false): reads via Storage and strips #seq header.
  const flogPayload = '#seq=4\n{"t":101,"m":"idle","tag":"boot_err","info":"OOM"}\n';
  mock.storage.write("flog0", flogPayload, 0, 4096);
  const recovered = await transport.fetchDeviceLog();
  assert.equal(recovered.activeBank, 0);
  assert.equal(recovered.seq0, 4);
  assert.equal(recovered.text0.includes("#seq="), false);
  assert.equal(recovered.lines.length, 1);
  assert.equal(recovered.entries[0].tag, "boot_err");

  // 3. app.js install failure handler invokes fetchDeviceLog().
  const appSrc = fs.readFileSync(path.join(ROOT, "js/app.js"), "utf8");
  const catchSlice = appSrc.slice(appSrc.indexOf("Badge update did not verify cleanly:"));
  assert.ok(catchSlice.includes("transport.fetchDeviceLog()"), "Install catch handler must pre-fetch device logs");
});

test("Fix 3: copyDiagnosticsReport copies synchronously before await with legacyCopyText fallback on unfocused documents", async (t) => {
  const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origSkip = globalThis.__FUGU_SKIP_AUTO_INIT__;

  const elements = new Map([
    ["diag-summary", { textContent: "Board: EPAPER_BADGE | FW: 2v29" }],
    ["tel-connection", { textContent: "USB-C Serial" }],
    ["tel-fw", { hidden: false, textContent: "FW 2v29" }],
  ]);
  let createdTa = null;
  let execCopyResult = true;
  let execCopyCount = 0;
  let restoredFocus = false;
  const prevFocusedEl = {
    isConnected: true,
    focus() { restoredFocus = true; },
  };
  const bodyChildren = [];
  const mockDoc = {
    activeElement: prevFocusedEl,
    body: {
      appendChild(el) { bodyChildren.push(el); },
      removeChild(el) {
        const idx = bodyChildren.indexOf(el);
        if (idx >= 0) bodyChildren.splice(idx, 1);
      },
    },
    getElementById: (id) => elements.get(id) || null,
    createElement(tag) {
      if (tag === "canvas") return { width: 0, height: 0, getContext: () => null };
      createdTa = {
        tagName: tag.toUpperCase(),
        value: "",
        style: {},
        attrs: {},
        selected: false,
        focused: false,
        setAttribute(k, v) { this.attrs[k] = v; },
        focus() { this.focused = true; },
        select() { this.selected = true; },
        setSelectionRange() {},
        remove() { mockDoc.body.removeChild(this); },
      };
      return createdTa;
    },
    execCommand(cmd) {
      if (cmd === "copy") {
        execCopyCount += 1;
        return execCopyResult;
      }
      return false;
    },
  };

  let asyncCalls = 0;
  let liveProbeCalled = false;
  let firstCallSeenBeforeLiveProbe = false;
  let writeMode = "reject_unfocused";
  const writtenPayloads = [];
  const mockNav = {
    clipboard: {
      writeText(text) {
        asyncCalls += 1;
        if (asyncCalls === 1) firstCallSeenBeforeLiveProbe = !liveProbeCalled;
        if (writeMode === "resolve_then_reject_refresh") {
          if (asyncCalls === 1) {
            writtenPayloads.push(text);
            return Promise.resolve();
          }
          return Promise.reject(new DOMException("Transient activation expired.", "NotAllowedError"));
        }
        return Promise.reject(new DOMException("Document is not focused.", "NotAllowedError"));
      },
    },
  };

  globalThis.__FUGU_SKIP_AUTO_INIT__ = true;
  Object.defineProperty(globalThis, "document", { value: mockDoc, configurable: true, writable: true });
  Object.defineProperty(globalThis, "navigator", { value: mockNav, configurable: true, writable: true });
  t.after(() => {
    globalThis.__FUGU_SKIP_AUTO_INIT__ = origSkip;
    if (origDocDesc) Object.defineProperty(globalThis, "document", origDocDesc);
    else delete globalThis.document;
    if (origNavDesc) Object.defineProperty(globalThis, "navigator", origNavDesc);
    else delete globalThis.navigator;
  });

  const appMod = await import(`../js/app.js?fix3=${Date.now()}`);
  const { appState, legacyCopyText, copyDiagnosticsReport } = appMod;
  appState.consoleLines = ["[install] Update verified cleanly!"];
  appState.deviceLogText = "";
  appState.diagData = null;
  appState.diagBusy = false;
  appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    async probeDeviceDiagnostics() {
      liveProbeCalled = true;
      return { ok: true, board: "EPAPER_BADGE", fw: "2v29", free: 240000 };
    },
    async fetchDeviceLog() {
      return { text: '{"t":1,"tag":"ok"}' };
    },
  };

  const statusEl = { textContent: "" };
  await copyDiagnosticsReport(statusEl);
  assert.equal(firstCallSeenBeforeLiveProbe, true, "clipboard.writeText must be invoked synchronously before awaiting probe");
  assert.equal(asyncCalls, 1);
  assert.equal(execCopyCount, 1, "Unfocused NotAllowedError must fall back to legacyCopyText execCommand");
  assert.ok(createdTa && createdTa.value.includes("Board: EPAPER_BADGE"));
  assert.equal(bodyChildren.length, 0, "Temporary textarea must be removed after copy");
  assert.equal(restoredFocus, true, "Previous focus must be restored cleanly");
  assert.equal(
    statusEl.textContent,
    "Copied diagnostics to clipboard.",
    "Post-activation refresh failure must not clobber copy success status"
  );

  // Repeat clicks toggle non-breaking space so screen readers and users always observe fresh feedback,
  // and post-activation async clipboard refresh rejection also preserves initial confirmation cleanly.
  writeMode = "resolve_then_reject_refresh";
  asyncCalls = 0;
  appState.deviceLogText = "";
  appState.diagData = null;
  await copyDiagnosticsReport(statusEl);
  assert.equal(asyncCalls, 2);
  assert.equal(statusEl.textContent, "Copied diagnostics to clipboard.\u00A0");
  execCopyResult = false;
  assert.equal(legacyCopyText("x"), false);

  const appSrc = fs.readFileSync(path.join(ROOT, "js/app.js"), "utf8");
  const busyFn = appSrc.slice(appSrc.indexOf("function setTransferUiBusy"), appSrc.indexOf("function getActivePlayerName"));
  assert.equal(busyFn.includes("btn-install-copy-diag"), false);
  assert.equal(busyFn.includes("btn-diag-copy"), false);
  appState.transport = null;
});



test("Fix 4: appendConsoleLine strips ANSI/prompt noise, installBadgeApp emits milestones, and serial hints guide user", async (t) => {
  const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origSkip = globalThis.__FUGU_SKIP_AUTO_INIT__;
  globalThis.__FUGU_SKIP_AUTO_INIT__ = true;
  Object.defineProperty(globalThis, "document", {
    value: { getElementById: () => null, createElement: () => ({ width: 0, height: 0, getContext: () => null }) },
    configurable: true,
    writable: true,
  });
  t.after(() => {
    globalThis.__FUGU_SKIP_AUTO_INIT__ = origSkip;
    if (origDocDesc) Object.defineProperty(globalThis, "document", origDocDesc);
    else delete globalThis.document;
  });

  const { appState, appendConsoleLine } = await import(`../js/app.js?fix4=${Date.now()}`);
  appState.consoleLines = [];
  for (const raw of ["\x1b[J", ">\x1b[J", "> ", "> >  ", "\r\n", "\x1b[32m[install] Target: ESP32C3\x1b[0m", "hello > world"]) {
    appendConsoleLine(raw);
  }
  assert.deepEqual(appState.consoleLines, ["[install] Target: ESP32C3", "hello > world"]);

  // Verify installBadgeApp emits structured [install] milestones and passes phase string to onProgress.
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(1),
    }))
  );
  const mock = createMockBadgeRuntime({
    boardName: "EPAPER_BADGE",
    firmwareVersion: "2v29",
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  const transport = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2500 });
  const consoleMilestones = [];
  const progressPhases = [];
  transport.onEvent((ev) => {
    if (ev.type === "console" && ev.line.startsWith("[install]")) {
      consoleMilestones.push(ev.line);
    }
  });
  await transport.installBadgeApp({
    bootCode: BOOT_CODE,
    spritesPackBytes,
    preserveGuestbook: true,
    onProgress(_done, _total, phase) {
      if (phase) progressPhases.push(phase);
    },
  });
  for (const needle of [
    "[install] Target:",
    "[install] Preparing & compacting flash...",
    "[install] Writing .bootcde",
    ".bootcde: 25%",
    ".bootcde: 100%",
    "[install] Verifying flash CRC32 checksums...",
    "[install] Booting & verifying FUGU firmware...",
    "[install] Update verified cleanly!",
  ]) {
    assert.ok(consoleMilestones.some((l) => l.includes(needle)), `Missing install milestone: ${needle}`);
  }
  assert.ok(progressPhases.some((p) => p.includes("Writing .bootcde")));
  assert.ok(progressPhases.includes("Update verified cleanly!"));

  // Verify serial port hint across UI/docs and confirm zero typographic en/em dashes anywhere in modified files.
  const indexHtml = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const appSrc = fs.readFileSync(path.join(ROOT, "js/app.js"), "utf8");
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  for (const [name, content] of [["index.html", indexHtml], ["js/app.js", appSrc]]) {
    assert.ok(content.includes("USB JTAG/serial debug unit"), `${name} must mention USB JTAG/serial debug unit`);
    assert.ok(content.includes("ttyACM0"), `${name} must mention ttyACM0`);
  }
  for (const [name, content] of [["index.html", indexHtml], ["js/app.js", appSrc], ["README.md", readme]]) {
    assert.equal(/[\u2013\u2014]/.test(content), false, `${name} must not contain typographic en/em dashes`);
  }
});

test("Round 1 Firmware LED effects & custom refinements execute cleanly at 82% master scale", async (t) => {
  const mock = createMockBadgeRuntime({ bootCode: BOOT_CODE, firmwareVersion: "2v30", useFakeTimers: true, autoStart: false, noEchoNoise: true });
  t.after(() => mock.destroy());
  mock.sandbox.FUGU.start();
  await mock.flushMicrotasks();
  const tr = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2500 });
  const rgbAt = (p) => { const idx = [1, 2, 3, 4, 5, 6, 7, 8][p], a = mock.sandbox.Badge.ledArray; return [a[idx * 3 + 1], a[idx * 3], a[idx * 3 + 2]]; };

  await tr.rpc("wr_start", { name: "porthole", size: PORTHOLE_BYTES, direct: 1 });
  await tr.rawWrite(`\x10FUGU.wr(0,"${Buffer.alloc(384, 1).toString("base64")}",384)\n`);
  await mock.flushMicrotasks();
  assert.ok(Math.max(...mock.sandbox.Badge.ledArray) <= Math.round(255 * 0.82) + 1);
  assert.ok(rgbAt(0)[0] > rgbAt(0)[2] && rgbAt(7)[1] > rgbAt(7)[0], "Upload horizon fills reef_gold -> kelp_emerald");
  await tr.rpc("wr_abort");

  await tr.rpc("led_fx", { kind: "render" });
  assert.ok(Math.max(...mock.sandbox.Badge.ledArray) > 0 && Math.max(...mock.sandbox.Badge.ledArray) <= 96);
  await tr.rpc("led_fx", { kind: "btn1" });
  assert.ok(rgbAt(7)[2] > rgbAt(0)[2], "BTN1 ripple starts near BTN1 at top LED 7");

  await tr.rpc("led_fx", { kind: "ble" });
  const blePeak0 = Math.max(...mock.sandbox.Badge.ledArray);
  await mock.advanceTimeAsync(4500);
  const bleLate = Math.max(...mock.sandbox.Badge.ledArray);
  assert.ok(bleLate > 0 && bleLate < blePeak0 * 0.3, "BLE rocker fades linearly to 0 over 5000ms");
  await mock.advanceTimeAsync(600);
  assert.equal(mock.sandbox.Badge.ledOn, false);

  await tr.rpc("led_fx", { kind: "new_match" });
  await mock.advanceTimeAsync(300);
  assert.ok(rgbAt(3)[1] > rgbAt(3)[0]);
  await tr.rpc("led_fx", { kind: "pearl", pearls: 3, outcome: "safe" });
  await mock.advanceTimeAsync(300);
  assert.ok(rgbAt(2)[2] > rgbAt(2)[0]);
  await tr.rpc("led_fx", { kind: "mercy_swap", pearls: 3, mercy: 1 });
  await mock.advanceTimeAsync(300);
  assert.ok(rgbAt(2)[2] > rgbAt(2)[1] && rgbAt(2)[0] > rgbAt(2)[1], "Mercy swap sweeps in mercy_purple");

  await tr.rpc("led_fx", { kind: "win_human", outcome: "banked" });
  await mock.advanceTimeAsync(400);
  assert.ok(rgbAt(3)[1] > rgbAt(3)[0], "Banked finale pulses kelp emerald");
  await mock.advanceTimeAsync(2500);
  assert.equal(mock.sandbox.Badge.ledOn, false);
});

test("Web app removes standalone LED Studio links and files cleanly", () => {
  assert.equal(fs.existsSync(path.join(ROOT, "led-studio.html")), false);
  assert.equal(fs.existsSync(path.join(ROOT, "js/led_studio.js")), false);
  for (const rel of ["index.html", "README.md"]) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.equal(/led-studio\.html|LED Effects Studio/i.test(src), false, `${rel} must not link to LED Studio`);
  }
});

test("Laptop external camera detection, constraint selection, NotReadableError/external swap, and mirror capture", async (t) => {
  const { buildCameraConstraintCandidates, classifyCameraDevice, formatCameraError, isFrameBlack, pickPreferredCameraDevice } = await import("../js/camera_utils.js");
  assert.equal(classifyCameraDevice("Logitech BRIO (046d:085e)").isExternal, true);
  assert.equal(classifyCameraDevice("Integrated Camera (04f2:b72b)").isIntegrated, true);
  const cams = [{ deviceId: "int-1", kind: "videoinput", label: "Integrated Camera" }, { deviceId: "ext-1", kind: "videoinput", label: "Logitech BRIO" }];
  assert.equal(pickPreferredCameraDevice(cams, "")?.deviceId, "ext-1");
  assert.equal(pickPreferredCameraDevice(cams, "int-1")?.deviceId, "int-1");
  assert.equal(Boolean(buildCameraConstraintCandidates({ userAgent: "Mozilla/5.0 (X11; Linux x86_64)" }).candidates[0].video.facingMode), false);
  assert.equal(buildCameraConstraintCandidates({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)" }).candidates[0].video.facingMode.ideal, "user");
  assert.equal(isFrameBlack(new Uint8ClampedArray(64 * 4)), true);
  assert.equal(isFrameBlack(new Uint8ClampedArray([120, 130, 140, 255, 120, 130, 140, 255])), false);
  assert.match(formatCameraError({ name: "NotReadableError" }), /closed|NotReadableError/i);

  const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document"), origNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origRaf = globalThis.requestAnimationFrame, origCaf = globalThis.cancelAnimationFrame, origSkip = globalThis.__FUGU_SKIP_AUTO_INIT__;
  const drawOps = [];
  const fakeVid = { readyState: 4, videoWidth: 1280, videoHeight: 720, style: {}, srcObject: null, play: async () => {}, addEventListener() {}, removeEventListener() {} };
  const fakeSel = { value: "", textContent: "", children: [], appendChild(c) { this.children.push(c); } };
  const fakeElMap = new Map([["gb-video", fakeVid], ["gb-camera-select", fakeSel], ["camera-device-bar", { hidden: true }], ["video-placeholder", { hidden: false }], ["camera-status-text", { textContent: "" }], ["gb-status", { textContent: "" }], ["btn-start-camera", { textContent: "" }], ["gb-preview-canvas", { getContext: () => ({ fillStyle: "", fillRect() {}, drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(PORTHOLE_SIZE * PORTHOLE_SIZE * 4) }), putImageData() {} }) }], ["gb-brightness", { value: "0" }], ["gb-brightness-val", { textContent: "" }], ["gb-contrast", { value: "0" }], ["gb-contrast-val", { textContent: "" }]]);
  const fakeCanvasCtx = { save() { drawOps.push("save"); }, restore() { drawOps.push("restore"); }, translate(x, y) { drawOps.push(["translate", x, y]); }, scale(x, y) { drawOps.push(["scale", x, y]); }, drawImage() { drawOps.push("drawImage"); }, clearRect() {}, getImageData: () => ({ data: new Uint8ClampedArray(64 * 4).fill(200) }) };
  let stoppedInt = false;
  const intStream = { getTracks: () => [{ stop() { stoppedInt = true; }, getSettings: () => ({ deviceId: "int-1" }), label: "Integrated Camera", addEventListener() {} }], getVideoTracks() { return this.getTracks(); } };
  const extStream = { getTracks: () => [{ stop() {}, getSettings: () => ({ deviceId: "ext-1" }), label: "Logitech BRIO", addEventListener() {} }], getVideoTracks() { return this.getTracks(); } };

  globalThis.__FUGU_SKIP_AUTO_INIT__ = true; globalThis.requestAnimationFrame = () => 1; globalThis.cancelAnimationFrame = () => {};
  Object.defineProperty(globalThis, "document", { value: { getElementById: (id) => fakeElMap.get(id) || null, createElement: (t) => t === "canvas" ? { width: 0, height: 0, getContext: () => fakeCanvasCtx } : { value: "", textContent: "" } }, configurable: true, writable: true });
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Mozilla/5.0 (X11; Linux x86_64)", mediaDevices: { enumerateDevices: async () => cams, getUserMedia: async (c) => c.video?.deviceId?.exact === "ext-1" ? extStream : intStream, addEventListener() {} } }, configurable: true, writable: true });
  t.after(() => {
    globalThis.__FUGU_SKIP_AUTO_INIT__ = origSkip; globalThis.requestAnimationFrame = origRaf; globalThis.cancelAnimationFrame = origCaf;
    if (origDocDesc) Object.defineProperty(globalThis, "document", origDocDesc); else delete globalThis.document;
    if (origNavDesc) Object.defineProperty(globalThis, "navigator", origNavDesc); else delete globalThis.navigator;
  });

  const appMod = await import(`../js/app.js?cam=${Date.now()}`);
  appMod.appState.route = "guestbook"; appMod.appState.portraitMode = "camera";
  await appMod.startCamera();
  assert.equal(stoppedInt, true, "Auto-switches from integrated camera to external Logitech webcam");
  assert.equal(appMod.appState.cameraDeviceId, "ext-1");
  assert.match(fakeElMap.get("gb-status").textContent, /Logitech BRIO/);
  drawOps.length = 0; appMod.appState.cameraMirrored = false; appMod.applyLiveVideoTransform();
  assert.ok(fakeVid.style.transform.includes("scaleX(1)"));
  appMod.captureLiveVideoToRaw();
  assert.equal(drawOps.some((op) => Array.isArray(op) && op[0] === "scale"), false);
  appMod.stopCameraStream();
});

test("Pre-install _teardown guard skips corrupted FlashString and runs safe C timer/watch cleanup", async (t) => {
  const spritesPackBytes = buildSpritesPack(Array.from({ length: 8 }, () => ({ width: SPRITE_SIZE, height: SPRITE_SIZE, indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(1) })));
  const mock = createMockBadgeRuntime({ boardName: "EPAPER_BADGE", firmwareVersion: "2v29", bootCode: null, noEchoNoise: true });
  t.after(() => mock.destroy());

  let corruptedCalled = false, clearedIntervals = false, clearedWatches = false;
  const badTeardown = function() { corruptedCalled = true; throw new Error("OUT OF MEMORY at _teardown"); };
  badTeardown.toString = () => "\xff\x01CORRUPTED_FLASH_STR";
  mock.sandbox.FUGU = { _teardown: badTeardown };
  const origCI = mock.sandbox.clearInterval, origCW = mock.sandbox.clearWatch;
  mock.sandbox.clearInterval = (id) => { if (id === undefined) clearedIntervals = true; origCI(id); };
  mock.sandbox.clearWatch = (id) => { if (id === undefined) clearedWatches = true; origCW(id); };

  const transport = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2500 });
  const res = await transport.installBadgeApp({ bootCode: BOOT_CODE, spritesPackBytes, preserveGuestbook: true });
  assert.equal(corruptedCalled, false);
  assert.equal(clearedIntervals, true);
  assert.equal(clearedWatches, true);
  assert.equal(res.state.ok, true);
});

test("Install relocates identical-byte pre-firmware state.json via reloc.tmp after .boot0 and .bootcde", async (t) => {
  const spritesPackBytes = buildSpritesPack(Array.from({ length: 8 }, () => ({ width: SPRITE_SIZE, height: SPRITE_SIZE, indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(1) })));
  const mock = createMockBadgeRuntime({ bootCode: null, firmwareVersion: "2v29", omitNativeBadge: true, noEchoNoise: true });
  t.after(() => mock.destroy());

  const storage = mock.sandbox.require("Storage");
  const preState = JSON.stringify({ guestCount: 1, ttt: [1, 0, 0], bestPearls: 2, bestHolder: "Ada", nextSlot: 0, customStickers: {} });
  storage.write("state.json", preState);
  storage.write(".boot0", "Badge={_fuguPolyfill:true};");
  storage.write(".bootcde", "var FUGU={};");
  // NOR flash retains pre-code slot when identical bytes are written without erase.
  storage.write("state.json", preState);
  assert.deepEqual(Array.from(mock.files.keys()).slice(0, 3), ["state.json", ".boot0", ".bootcde"]);

  const transport = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2500 });
  const res = await transport.installBadgeApp({
    bootCode: BOOT_CODE,
    polyfillCode: POLYFILL_CODE,
    spritesPackBytes,
    preserveGuestbook: true,
  });
  assert.equal(res.state.ok, true);
  assert.equal(mock.files.has("reloc.tmp"), false);
  const order = Array.from(mock.files.keys());
  const idxBoot0 = order.indexOf(".boot0");
  const idxBootcde = order.indexOf(".bootcde");
  const idxState = order.indexOf("state.json");
  assert.ok(idxBoot0 >= 0 && idxBootcde > idxBoot0 && idxState > idxBootcde, `Expected .boot0 < .bootcde < state.json, got ${order.join(",")}`);
});

test("Transport rpc() rejects immediately with clear Fugu-missing error when FUGU is not running", async (t) => {
  const mock = createMockBadgeRuntime({ bootCode: null, firmwareVersion: "2v29", omitNativeBadge: true, noEchoNoise: true });
  t.after(() => mock.destroy());
  assert.equal(mock.sandbox.FUGU, undefined);

  const transport = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 6500 });
  const t0 = Date.now();
  await assert.rejects(
    () => transport.rpc("wr_start", { name: "x.img", size: 4 }),
    /Fugu app is not running on badge yet/
  );
  assert.ok(Date.now() - t0 < 1500, "Missing-FUGU RPC must fail fast instead of waiting 6.5s");
});

test("handleGuestbookSubmit confirms missing photo snapshot when camera is off, live, or snapped", async (t) => {
  const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origRaf = globalThis.requestAnimationFrame;
  const origCaf = globalThis.cancelAnimationFrame;
  const origSkip = globalThis.__FUGU_SKIP_AUTO_INIT__;

  const dialogCalls = [];
  let nextDialogResult = "cancel";
  let focusedSnap = false;
  const fakeVid = { readyState: 4, videoWidth: 640, videoHeight: 480, style: {}, srcObject: null, play: async () => {}, addEventListener() {}, removeEventListener() {} };
  const fakeDialog = {
    open: false,
    returnValue: "",
    _listeners: [],
    addEventListener(type, fn) { if (type === "close") this._listeners.push(fn); },
    showModal() {
      dialogCalls.push({ title: fakeElMap.get("confirm-dialog-title").textContent, confirmLabel: fakeElMap.get("btn-dialog-confirm").textContent });
      this.returnValue = nextDialogResult;
      const fns = this._listeners.splice(0);
      queueMicrotask(() => { for (const fn of fns) fn(); });
    },
  };
  const fakeCanvasCtx = { save() {}, restore() {}, translate() {}, scale() {}, drawImage() {}, clearRect() {}, getImageData: () => ({ data: new Uint8ClampedArray(64 * 4).fill(200) }) };
  const fakePreviewCtx = { fillStyle: "", fillRect() {}, drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(PORTHOLE_SIZE * PORTHOLE_SIZE * 4) }), putImageData() {} };
  const fakeElMap = new Map([
    ["gb-video", fakeVid],
    ["gb-camera-select", { value: "", textContent: "", children: [], appendChild() {} }],
    ["camera-device-bar", { hidden: true }],
    ["video-placeholder", { hidden: false }],
    ["camera-status-text", { textContent: "" }],
    ["gb-status", { textContent: "" }],
    ["btn-start-camera", { textContent: "" }],
    ["btn-snap-selfie", { focus() { focusedSnap = true; } }],
    ["gb-preview-canvas", { getContext: () => fakePreviewCtx }],
    ["gb-brightness", { value: "0" }],
    ["gb-brightness-val", { textContent: "" }],
    ["gb-contrast", { value: "0" }],
    ["gb-contrast-val", { textContent: "" }],
    ["gb-name", { value: "Alice" }],
    ["gb-note", { value: "Ahoy Reef", focus() {} }],
    ["gb-keep-photo", { checked: false }],
    ["gb-keep-photo-row", { hidden: true }],
    ["gb-progress", { hidden: true, value: 0 }],
    ["gb-profile-text", { textContent: "" }],
    ["btn-profile-logout", { hidden: true }],
    ["btn-gb-submit", { textContent: "", disabled: false }],
    ["gb-log-list", { innerHTML: "", appendChild() {} }],
    ["btn-gb-more", { hidden: true, disabled: false }],
    ["tel-connection", { textContent: "", dataset: {} }],
    ["tel-fw", { hidden: true, textContent: "" }],
    ["hub-visitor-tally", { textContent: "" }],
    ["ttt-tally", { textContent: "" }],
    ["dp-record", { textContent: "" }],
    ["sr-announcer", { textContent: "" }],
    ["app-confirm-dialog", fakeDialog],
    ["confirm-dialog-title", { textContent: "" }],
    ["confirm-dialog-body", { textContent: "" }],
    ["btn-dialog-cancel", { textContent: "" }],
    ["btn-dialog-confirm", { textContent: "" }],
  ]);

  const cams = [{ deviceId: "cam-1", kind: "videoinput", label: "Webcam" }];
  const camStream = { getTracks: () => [{ stop() {}, getSettings: () => ({ deviceId: "cam-1" }), label: "Webcam", addEventListener() {} }], getVideoTracks() { return this.getTracks(); } };
  globalThis.__FUGU_SKIP_AUTO_INIT__ = true;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  Object.defineProperty(globalThis, "document", {
    value: {
      getElementById: (id) => fakeElMap.get(id) || null,
      createElement: (tag) => tag === "canvas"
        ? { width: 0, height: 0, getContext: () => fakeCanvasCtx }
        : { value: "", textContent: "", className: "", type: "", hidden: false, disabled: false, setAttribute() {}, addEventListener() {}, appendChild() {} },
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "navigator", {
    value: { userAgent: "Mozilla/5.0 (X11; Linux x86_64)", mediaDevices: { enumerateDevices: async () => cams, getUserMedia: async () => camStream, addEventListener() {} } },
    configurable: true,
    writable: true,
  });
  t.after(() => {
    globalThis.__FUGU_SKIP_AUTO_INIT__ = origSkip;
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCaf;
    if (origDocDesc) Object.defineProperty(globalThis, "document", origDocDesc); else delete globalThis.document;
    if (origNavDesc) Object.defineProperty(globalThis, "navigator", origNavDesc); else delete globalThis.navigator;
  });

  const appMod = await import(`../js/app.js?gb=${Date.now()}`);
  let uploadCalls = 0;
  appMod.appState.route = "guestbook";
  appMod.appState.portraitMode = "camera";
  appMod.appState.photoCaptured = false;
  appMod.appState.cameraStream = null;
  appMod.appState.latestIndices = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(3);
  appMod.appState.transport = {
    isConnected: () => true,
    isBusy: () => false,
    getMode: () => "serial",
    async uploadGuestbookEntry({ name, note }) {
      uploadCalls += 1;
      return { num: uploadCalls, slot: 0, totalVisitors: uploadCalls, guestbookCount: uploadCalls, guestbook: [{ num: uploadCalls, name, note, slot: 0 }] };
    },
  };

  nextDialogResult = "cancel";
  await appMod.handleGuestbookSubmit();
  assert.equal(dialogCalls.at(-1)?.title, "No Photo Snapshot Taken");
  assert.equal(uploadCalls, 0);

  nextDialogResult = "confirm";
  await appMod.handleGuestbookSubmit();
  assert.ok(appMod.appState.cameraStream, "Confirming opens live camera");
  assert.equal(uploadCalls, 0);

  nextDialogResult = "cancel";
  await appMod.handleGuestbookSubmit();
  assert.equal(dialogCalls.at(-1)?.title, "No Photo Snapshot Taken Yet");
  assert.equal(focusedSnap, true);
  assert.equal(uploadCalls, 0);

  nextDialogResult = "confirm";
  await appMod.handleGuestbookSubmit();
  assert.equal(appMod.appState.photoCaptured, true);
  assert.equal(uploadCalls, 1);

  const beforeDirect = dialogCalls.length;
  await appMod.handleGuestbookSubmit();
  assert.equal(dialogCalls.length, beforeDirect, "Snapped photo submits directly without snapshot prompt");
  assert.equal(uploadCalls, 2);
  appMod.stopCameraStream();
});

test("Zero-OOM slice rendering keeps FlashString sprites, caps slice buffers <=1056B, and matches pixels bit-exact", async (t) => {
  const mock = createMockBadgeRuntime({
    bootCode: null,
    boot0Code: POLYFILL_CODE,
    firmwareVersion: "2v29",
    omitNativeBadge: true,
    useFakeTimers: true,
    autoStart: false,
    slicedRendering: true,
  });
  t.after(() => mock.destroy());

  let trackingPhase = "idle";
  let captureAllocMax = 0;
  let sliceAllocMax = 0;
  const largeToUint8 = [];
  function noteAlloc(byteLen) {
    if (!(byteLen > 0)) return;
    if (trackingPhase === "capture" && byteLen > captureAllocMax) captureAllocMax = byteLen;
    if (trackingPhase === "slice" && byteLen > sliceAllocMax) sliceAllocMax = byteLen;
  }

  const NativeUint8Array = Uint8Array;
  const NativeArrayBuffer = ArrayBuffer;
  class TrackedUint8Array extends NativeUint8Array {
    constructor(a, b, c) {
      if (b !== undefined || c !== undefined) super(a, b, c);
      else super(a);
      noteAlloc(this.byteLength);
    }
  }
  class TrackedArrayBuffer extends NativeArrayBuffer {
    constructor(len, ...rest) {
      super(len, ...rest);
      noteAlloc(len | 0);
    }
  }
  mock.sandbox.Uint8Array = TrackedUint8Array;
  mock.sandbox.ArrayBuffer = TrackedArrayBuffer;
  const origToUint8 = mock.sandbox.E.toUint8Array;
  mock.sandbox.E.toUint8Array = (src) => {
    const out = origToUint8(src);
    if (typeof src === "string" && src.length >= 2200 && trackingPhase !== "idle") {
      largeToUint8.push({ phase: trackingPhase, len: src.length });
    }
    noteAlloc(out ? out.byteLength : 0);
    return out;
  };

  mock.storage.write(".bootcde", BOOT_CODE);
  await mock.connection.write('\x10eval(require("Storage").read(".bootcde"));\n');

  const origShow = mock.sandbox.Badge.showRendering;
  mock.sandbox.Badge.showRendering = (gfxCb) => {
    const prev = trackingPhase;
    trackingPhase = "slice_wait";
    return origShow((g) => {
      trackingPhase = "slice";
      try {
        return gfxCb(g);
      } finally {
        trackingPhase = "slice_wait";
      }
    }).then((res) => {
      trackingPhase = prev;
      return res;
    }, (err) => {
      trackingPhase = prev;
      throw err;
    });
  };

  const makePatternSprite = (salt) => {
    const idx = new Uint8Array(SPRITE_SIZE * SPRITE_SIZE);
    for (let y = 0; y < SPRITE_SIZE; y++) {
      for (let x = 0; x < SPRITE_SIZE; x++) {
        idx[y * SPRITE_SIZE + x] = ((x + y * 3 + salt) ^ (x >> 2)) & 3;
      }
    }
    return { width: SPRITE_SIZE, height: SPRITE_SIZE, indices: idx };
  };
  const sprites = Array.from({ length: 8 }, (_, k) => makePatternSprite(k * 7));
  mock.storage.write("fugu_sprites.bin", buildSpritesPack(sprites));

  const fpA = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE);
  const fpB = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE);
  for (let y = 0; y < PORTHOLE_SIZE; y++) {
    for (let x = 0; x < PORTHOLE_SIZE; x++) {
      fpA[y * PORTHOLE_SIZE + x] = ((x ^ (y * 5)) + (x >> 4)) & 3;
      fpB[y * PORTHOLE_SIZE + x] = ((x * 3 + y) ^ (y >> 3)) & 3;
    }
  }
  const leg250 = new Uint8Array(250 * 250);
  for (let y = 0; y < 250; y++) {
    for (let x = 0; x < 250; x++) {
      leg250[y * 250 + x] = ((x + y * 3) ^ (y >> 2)) & 3;
    }
  }
  mock.storage.write("p_0.img", packEPAPER4WithHeader(PORTHOLE_SIZE, PORTHOLE_SIZE, fpA));
  mock.storage.write("p_1.img", packEPAPER4WithHeader(PORTHOLE_SIZE, PORTHOLE_SIZE, fpB));
  mock.storage.write("p_2.img", packEspruinoImage2Bit(leg250, 250, 250));

  async function runRendered(job) {
    mock.log.renders.length = 0;
    trackingPhase = "capture";
    mock.sandbox.FUGU.enqueueRender(job);
    await mock.advanceTimeAsync(2000);
    await mock.flushMicrotasks();
    trackingPhase = "idle";
    assert.equal(mock.log.renders.length, 1);
    const st = mock.sandbox.FUGU._status();
    assert.equal(st.lastFault, null, `Unexpected fault during ${job.screen}`);
    assert.equal(mock.log.renders[0].sliceOps.length, 40);
    return mock.log.renders[0];
  }

  // 1) "pair" with two 4x Reef Sticker guests + 1.5x center Fugu.
  mock.storage.writeJSON("guestbook.json", {
    totalVisitors: 2,
    head: 2,
    entries: [
      { num: 2, name: "StB", note: "Sticker B", slot: null, sticker: "puffed-fugu" },
      { num: 1, name: "StA", note: "Sticker A", slot: null, sticker: "happy-fugu" },
    ],
  });
  const pairStickers = await runRendered({ screen: "pair", pairNums: [1, 2], fuguSlot: 0, qrTop: true, flipX: false });
  const assertCircleSprite = (fb, fx, fy, factor, spIdx, radiusSq) => {
    const half = (SPRITE_SIZE * factor) / 2;
    const cx = fx + half, cy = fy + half;
    for (let dy = 0; dy < SPRITE_SIZE * factor; dy += 5) {
      for (let dx = 0; dx < SPRITE_SIZE * factor; dx += 5) {
        const px = fx + dx, py = fy + dy;
        const ddx = px - cx, ddy = py - cy;
        if (ddx * ddx + ddy * ddy <= radiusSq) {
          const sx = Math.floor(dx / factor), sy = Math.floor(dy / factor);
          assert.equal(fb[py * 800 + px], spIdx[sy * SPRITE_SIZE + sx]);
        }
      }
    }
  };
  assertCircleSprite(pairStickers.framebuffer, 16, 40, 4, sprites[3].indices, 132 * 132);
  assertCircleSprite(pairStickers.framebuffer, 432, 40, 4, sprites[4].indices, 132 * 132);
  // Center 1.5x (132x132) Fugu (sprite 0, transparent: 1) at (336, 260).
  const colMap15 = [0, 0, 1, 2, 2, 3, 4, 4, 5, 6, 6, 7];
  for (let dy = 0; dy < 132; dy += 3) {
    const sy = Math.floor(dy / 3) * 2 + (dy % 3 === 2 ? 1 : 0);
    for (let dx = 0; dx < 132; dx += 3) {
      const sx = Math.floor(dx / 12) * 8 + colMap15[dx % 12];
      const exp = sprites[0].indices[sy * SPRITE_SIZE + sx];
      if (exp !== 1) assert.equal(pairStickers.framebuffer[(260 + dy) * 800 + (336 + dx)], exp);
    }
  }

  // 2) "pair" with two 352x352 FV photos + 1.5x center Fugu.
  mock.storage.writeJSON("guestbook.json", {
    totalVisitors: 3,
    head: 3,
    entries: [
      { num: 3, name: "Ada", note: "Photo A", slot: 0, sticker: null },
      { num: 2, name: "Lin", note: "Photo B", slot: 1, sticker: null },
      { num: 1, name: "Old", note: "Legacy 250", slot: 2, sticker: null },
    ],
  });
  const pairPhotos = await runRendered({ screen: "pair", pairNums: [3, 2], fuguSlot: 0, qrTop: true, flipX: false });
  const assertCirclePhoto352 = (fb, fx, fy, src) => {
    const cx = fx + 176, cy = fy + 176;
    for (let dy = 0; dy < 352; dy += 7) {
      for (let dx = 0; dx < 352; dx += 7) {
        const ddx = fx + dx - cx, ddy = fy + dy - cy;
        if (ddx * ddx + ddy * ddy <= 132 * 132) {
          assert.equal(fb[(fy + dy) * 800 + (fx + dx)], src[dy * 352 + dx]);
        }
      }
    }
  };
  assertCirclePhoto352(pairPhotos.framebuffer, 16, 40, fpA);
  assertCirclePhoto352(pairPhotos.framebuffer, 432, 40, fpB);

  // 3) "idle" (with 352x352 FV photo + 2x sprite), "leaderboard" (1.5x trophy sprite), "puff", and "sleep" (4x Fugu).
  const idleRender = await runRendered({ screen: "idle", featuredNum: 3, stage: 0, quipIdx: 0 });
  assertCirclePhoto352(idleRender.framebuffer, 12, 8, fpA);
  for (let dy = 0; dy < 176; dy += 4) {
    for (let dx = 0; dx < 176; dx += 4) {
      assert.equal(idleRender.framebuffer[(56 + dy) * 800 + (496 + dx)], sprites[0].indices[Math.floor(dy / 2) * SPRITE_SIZE + Math.floor(dx / 2)]);
    }
  }

  await runRendered({ screen: "leaderboard" });
  await runRendered({ screen: "puff", quipIdx: 0 });
  const sleepRender = await runRendered({ screen: "sleep" });
  for (let dy = 0; dy < 352; dy += 5) {
    for (let dx = 0; dx < 352; dx += 5) {
      assert.equal(sleepRender.framebuffer[(64 + dy) * 800 + (32 + dx)], sprites[0].indices[Math.floor(dy / 4) * SPRITE_SIZE + Math.floor(dx / 4)]);
    }
  }

  assert.equal(largeToUint8.length, 0, `Unexpected FlashString E.toUint8Array copy: ${JSON.stringify(largeToUint8)}`);
  assert.ok(captureAllocMax <= 64, `captureSnap must allocate <= 64B (FGSP header only), got ${captureAllocMax}B`);
  assert.ok(sliceAllocMax <= 1056, `Expected <= 1056B max slice allocation inside drawScene, got ${sliceAllocMax}B`);
  assert.ok(Array.isArray(mock.sandbox.__FUGU_DIAG__) && mock.sandbox.__FUGU_DIAG__.length <= 8);
  console.log(`OOM_REGRESSION_STATS maxCapture=${captureAllocMax}B maxSlice=${sliceAllocMax}B`);
});

test("Upload hardens USB-C serial: sync setUploadLeds without interval, shakeTimer skips I2C, .boot0 yields, idempotent FUGU.wr retry, fast NAK", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({ width: SPRITE_SIZE, height: SPRITE_SIZE, indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(1) }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: null,
    boot0Code: POLYFILL_CODE,
    firmwareVersion: "2v29",
    omitNativeBadge: true,
    useFakeTimers: true,
    autoStart: true,
    slicedRendering: true,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  let intervalCalls = 0;
  const origSI = mock.sandbox.setInterval;
  mock.sandbox.setInterval = (fn, ms) => {
    intervalCalls += 1;
    return origSI(fn, ms);
  };
  let accelReads = 0;
  const origGetAccel = mock.sandbox.Badge.getAccel;
  mock.sandbox.Badge.getAccel = () => {
    accelReads += 1;
    return origGetAccel ? origGetAccel() : Promise.resolve([0, 0, 1]);
  };
  mock.storage.write(".bootcde", BOOT_CODE);
  await mock.connection.write('\x10eval(require("Storage").read(".bootcde"));\n');
  mock.sandbox.FUGU.start();
  await mock.advanceTimeAsync(2000);
  await mock.flushMicrotasks();

  const transport = createBadgeTransport({
    customConnection: mock.connection,
    ackTimeoutMs: 5000,
    rpcTimeoutMs: 2500,
    maxRetries: 3,
  });

  // 1) wr_start sets __FUGU_UPLOADING__ and setUploadLeds uses zero background intervals; shakeTimer skips I2C while up !== null.
  intervalCalls = 0;
  accelReads = 0;
  await transport.rpc("wr_start", { name: "porthole", size: PORTHOLE_BYTES, direct: 1 });
  assert.equal(mock.sandbox.__FUGU_UPLOADING__, 1);
  assert.equal(intervalCalls, 0, "setUploadLeds must not start a 75ms setInterval");

  const chunk0 = Buffer.alloc(384, 5);
  const b64_0 = chunk0.toString("base64");
  const crc0 = crc32Bytes(new Uint8Array(chunk0));
  const serialOut = [];
  const trackData = (d) => serialOut.push(String(d));
  mock.connection.on("data", trackData);

  await transport.rawWrite(`\x10FUGU.wr(0,"${b64_0}",384,${crc0})\n`);
  await mock.flushMicrotasks();
  assert.equal(intervalCalls, 0);
  assert.equal(mock.sandbox.Badge.ledOn, true);
  assert.ok(mock.sandbox.Badge.ledArray.some((v) => v > 0));

  await mock.advanceTimeAsync(1000);
  assert.equal(accelReads, 0, "shakeTimer must skip I2C reads while upload is active");

  // 2) .boot0 nextSlice() yields while __FUGU_UPLOADING__ is active and resumes once upload clears.
  let sliceCallsDuringUpload = 0;
  const renderDone = mock.sandbox.Badge.showRendering(() => {
    sliceCallsDuringUpload += 1;
  });
  await mock.advanceTimeAsync(450);
  assert.equal(sliceCallsDuringUpload, 0, ".boot0 nextSlice must yield while __FUGU_UPLOADING__ is set");

  // 3) Idempotent retry ACK: repeating offset 0 with expectedLen re-ACKs without erasing or rewriting flash.
  const origWrite = mock.storage.write;
  const origErase = mock.storage.erase;
  let dupWrites = 0, dupErases = 0;
  mock.storage.write = (n, d, o, tsz) => { if (n === "p_0.img") dupWrites += 1; return origWrite(n, d, o, tsz); };
  mock.storage.erase = (n) => { if (n === "p_0.img") dupErases += 1; return origErase(n); };
  serialOut.length = 0;
  await transport.rawWrite(`\x10FUGU.wr(0,"${b64_0}",384,${crc0})\n`);
  await mock.flushMicrotasks();
  mock.storage.write = origWrite;
  mock.storage.erase = origErase;
  assert.equal(dupWrites, 0, "Duplicate chunk retry must not rewrite flash");
  assert.equal(dupErases, 0, "Duplicate chunk retry must not erase flash");
  assert.ok(serialOut.join("").includes("ACK:384"), "Duplicate chunk retry must re-emit ACK:384");

  await transport.rpc("wr_abort");
  assert.equal(mock.sandbox.__FUGU_UPLOADING__, undefined);
  await mock.advanceTimeAsync(1000);
  await renderDone;
  assert.equal(sliceCallsDuringUpload, 40, ".boot0 render must finish all 40 slices once upload ends");

  // 4) NAK: line rejects ackWaiter immediately and triggers fast retry well under ackTimeoutMs.
  let forceNakOnce = true;
  const nakConn = {
    isOpen: true,
    on: (ev, fn) => mock.connection.on(ev, fn),
    close: () => mock.connection.close(),
    write(str, cb) {
      if (forceNakOnce && str.includes("FUGU.wr(384,")) {
        forceNakOnce = false;
        if (cb) cb();
        mock.sandbox.print("\nNAK:384:crc\n");
        return Promise.resolve();
      }
      return mock.connection.write(str, cb);
    },
  };
  const fastTr = createBadgeTransport({
    customConnection: nakConn,
    ackTimeoutMs: 5000,
    rpcTimeoutMs: 2500,
    maxRetries: 3,
  });
  const t0 = Date.now();
  const payload = new Uint8Array(PORTHOLE_BYTES);
  payload[0] = 0x46; payload[1] = 0x56; payload[2] = 0x60; payload[3] = 0x01;
  await fastTr.writeChunkedViaFugu(payload, { name: "porthole", direct: 1 });
  assert.ok(Date.now() - t0 < 2000, "NAK-triggered retry must bypass 5000ms timeout");
});

test("Serial mode caps bulk chunks at 60B raw (<=120B wire lines inside 128B RX FIFO) for both FUGU.wr and __fw", async (t) => {
  assert.equal(SERIAL_CHUNK_RAW, 60);
  const sentChunkLens = [];
  const bulkWireLens = [];
  const allWireLens = [];
  let deletedHelper = false;
  let stagedQ = [];
  const listeners = { data: new Set(), close: new Set() };
  const handleSerialCmd = (cmd) => {
    if (cmd.includes("FUGU.rpc(")) {
      const req = JSON.parse(cmd.match(/FUGU\.rpc\((.*)\)/)[1]);
      queueMicrotask(() => { for (const fn of listeners.data) fn(`\x02${JSON.stringify({ ok: true, id: req.id })}\x03`); });
    } else if (cmd.includes("FUGU.wr(")) {
      bulkWireLens.push(cmd.length);
      const m = cmd.match(/FUGU\.wr\((\d+),"([^"]+)",(\d+),/);
      sentChunkLens.push(Buffer.from(m[2], "base64").length);
      const end = Number(m[1]) + Number(m[3]);
      queueMicrotask(() => { for (const fn of listeners.data) fn(`\nACK:${end}\n`); });
    } else if (cmd.includes("global.__fw=function")) {
      queueMicrotask(() => { for (const fn of listeners.data) fn("\nACK:0\n"); });
    } else if (cmd.includes("__fw(")) {
      bulkWireLens.push(cmd.length);
      const m = cmd.match(/__fw\((\d+),"([^"]+)",(\d+),/);
      sentChunkLens.push(Buffer.from(m[2], "base64").length);
      const end = Number(m[1]) + Number(m[3]);
      queueMicrotask(() => { for (const fn of listeners.data) fn(`\nACK:${end}\n`); });
    } else if (cmd.includes("delete global.__fw")) {
      deletedHelper = true;
      if (cmd.includes("ACK:0")) queueMicrotask(() => { for (const fn of listeners.data) fn("\nACK:0\n"); });
    }
  };
  const serialConn = {
    on(ev, fn) { if (listeners[ev]) listeners[ev].add(fn); },
    close() {},
    write(str, cb) {
      if (cb) cb();
      allWireLens.push(str.length);
      const sm0 = str.match(/global\.__q=\[atob\("([^"]+)"\)\];print\("\\nACK:(\d+)"\)/);
      if (sm0) {
        stagedQ = [Buffer.from(sm0[1], "base64").toString("latin1")];
        queueMicrotask(() => { for (const fn of listeners.data) fn(`\nACK:${sm0[2]}\n`); });
        return;
      }
      const smN = str.match(/global\.__q\[(\d+)\]=atob\("([^"]+)"\);print\("\\nACK:(\d+)"\)/);
      if (smN) {
        stagedQ[Number(smN[1])] = Buffer.from(smN[2], "base64").toString("latin1");
        queueMicrotask(() => { for (const fn of listeners.data) fn(`\nACK:${smN[3]}\n`); });
        return;
      }
      if (str.includes("eval(_q)")) {
        const cmd = stagedQ.join("");
        stagedQ = [];
        handleSerialCmd(cmd);
        return;
      }
      handleSerialCmd(str);
    },
  };
  const tr = createBadgeTransport({
    uart: { ports: [], async connectAsync() { return serialConn; } },
    ackTimeoutMs: 500,
    rpcTimeoutMs: 500,
  });
  await tr.connect("serial");
  await tr.writeChunkedViaFugu(new Uint8Array(140), { name: "porthole" });
  await tr.writeRawStorageFile("test_serial.bin", new Uint8Array(140));
  assert.deepEqual(sentChunkLens, [60, 60, 20, 60, 60, 20]);
  assert.ok(
    bulkWireLens.every((n) => n <= SERIAL_FALLBACK_THRESHOLD),
    `Every bulk serial wire line must stay <= ${SERIAL_FALLBACK_THRESHOLD}B, got ${bulkWireLens}`
  );
  assert.ok(
    allWireLens.every((n) => n <= SERIAL_FALLBACK_THRESHOLD),
    `Every serial wire line (including staged setup/RPC) must stay <= ${SERIAL_FALLBACK_THRESHOLD}B, got max ${Math.max(...allWireLens)}`
  );
  assert.equal(deletedHelper, true, "Transient global.__fw helper must be deleted in finally");
});

test("Browser console monitor, Guestbook failure Copy Diagnostics UI, and zero dashes", async (t) => {
  const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origWinDesc = Object.getOwnPropertyDescriptor(globalThis, "window");
  const origSkip = globalThis.__FUGU_SKIP_AUTO_INIT__;
  const monSym = Symbol.for("fugu.browserConsoleMonitor");
  const prevMon = globalThis[monSym];
  const origConsole = { log: console.log, info: console.info, warn: console.warn, error: console.error };

  const winListeners = { error: [], unhandledrejection: [] };
  const fakeElMap = new Map([
    ["gb-name", { value: "Ada" }],
    ["gb-note", { value: "Serial test", focus() {} }],
    ["gb-keep-photo", { checked: false }],
    ["gb-progress", { hidden: true, value: 0 }],
    ["gb-status", { textContent: "" }],
    ["gb-error-actions", { hidden: true }],
    ["gb-copy-status", { textContent: "" }],
    ["btn-gb-submit", { textContent: "", disabled: false }],
    ["btn-gb-more", { hidden: true, disabled: false }],
    ["btn-gb-random-pair", { disabled: false }],
    ["btn-diag-clear", { click: null }],
    ["diag-console", { textContent: "", scrollHeight: 0, scrollTop: 0, clientHeight: 100 }],
    ["diag-browser-console", { textContent: "", scrollHeight: 0, scrollTop: 0, clientHeight: 100 }],
    ["diag-summary", { textContent: "Initial summary" }],
    ["tel-connection", { textContent: "Connected (USB-C)", dataset: {} }],
    ["tel-fw", { hidden: false, textContent: "FW: 2v29 (ESP32C3)" }],
    ["hub-visitor-tally", { textContent: "" }],
    ["ttt-tally", { textContent: "" }],
    ["dp-record", { textContent: "" }],
    ["install-fw-notice", { hidden: true }],
    ["install-fw-text", { replaceChildren() {} }],
  ]);

  globalThis.__FUGU_SKIP_AUTO_INIT__ = true;
  delete globalThis[monSym];
  Object.defineProperty(globalThis, "window", {
    value: {
      location: { hash: "#guestbook" },
      addEventListener(type, fn) { if (winListeners[type]) winListeners[type].push(fn); },
    },
    configurable: true,
    writable: true,
  });
  const fakeCanvasCtx = { save() {}, restore() {}, translate() {}, scale() {}, drawImage() {}, clearRect() {}, fillRect() {}, getImageData: () => ({ data: new Uint8ClampedArray(64 * 4).fill(200) }), putImageData() {} };
  Object.defineProperty(globalThis, "document", {
    value: {
      title: "",
      getElementById: (id) => fakeElMap.get(id) || null,
      createElement: (tag) => tag === "canvas"
        ? { width: 0, height: 0, getContext: () => fakeCanvasCtx }
        : { textContent: "", style: {}, setAttribute() {}, appendChild() {} },
      createTextNode: (s) => String(s),
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "navigator", {
    value: { userAgent: "Mozilla/5.0" },
    configurable: true,
    writable: true,
  });
  t.after(() => {
    globalThis.__FUGU_SKIP_AUTO_INIT__ = origSkip;
    Object.assign(console, origConsole);
    if (prevMon !== undefined) globalThis[monSym] = prevMon; else delete globalThis[monSym];
    if (origDocDesc) Object.defineProperty(globalThis, "document", origDocDesc); else delete globalThis.document;
    if (origNavDesc) Object.defineProperty(globalThis, "navigator", origNavDesc); else delete globalThis.navigator;
    if (origWinDesc) Object.defineProperty(globalThis, "window", origWinDesc); else delete globalThis.window;
  });

  const appMod = await import(`../js/app.js?mon=${Date.now()}`);
  appMod.installBrowserConsoleMonitor();
  // Calling again does not stack double-wrappers.
  appMod.installBrowserConsoleMonitor();

  const circ = { ok: true };
  circ.self = circ;
  console.warn("slow serial chunk", circ);
  console.error(new Error("boom-browser-err"));
  for (const fn of winListeners.error) fn({ message: "uncaught-script-fault", filename: "app.js", lineno: 99 });
  for (const fn of winListeners.unhandledrejection) fn({ reason: new Error("async-drop-err") });

  const bPre = fakeElMap.get("diag-browser-console").textContent;
  assert.match(bPre, /\[WARN\] slow serial chunk/);
  assert.match(bPre, /\[Circular\]/);
  assert.match(bPre, /\[ERROR\].*boom-browser-err/);
  assert.match(bPre, /\[uncaught\].*uncaught-script-fault/);
  assert.match(bPre, /\[unhandledrejection\].*async-drop-err/);

  appMod.appState.route = "guestbook";
  appMod.appState.portraitMode = "camera";
  appMod.appState.photoCaptured = true;
  appMod.appState.latestIndices = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(1);
  appMod.appState.transport = {
    isConnected: () => true,
    isBusy: () => false,
    getMode: () => "serial",
    async uploadGuestbookEntry() {
      throw new Error("Chunk ACK:384 timeout");
    },
    async probeDeviceDiagnostics() {
      return { board: "ESP32C3", fw: "2v29", hasBadge: true, hasPolyfill: true, hasFugu: true, files: [".boot0", ".bootcde"] };
    },
    async fetchDeviceLog() {
      return { text: "flog-entry-after-fail\n" };
    },
  };

  await appMod.handleGuestbookSubmit();
  assert.equal(fakeElMap.get("gb-status").textContent, "Upload failed: Chunk ACK:384 timeout");
  assert.equal(fakeElMap.get("gb-error-actions").hidden, false, "Failed upload must reveal inline Copy Diagnostics");
  assert.equal(appMod.appState.diagData?.board, "ESP32C3");
  assert.equal(appMod.appState.deviceLogText, "flog-entry-after-fail\n");

  const payload = appMod.buildDiagnosticsPayload();
  assert.match(payload, /--- Persistent Flash Log \(flog0\/flog1\) ---[\s\S]*flog-entry-after-fail/);
  assert.match(payload, /--- Badge UART Console \(latest lines\) ---/);
  assert.match(payload, /--- Browser Console & Uncaught Errors \(latest lines\) ---[\s\S]*boom-browser-err[\s\S]*async-drop-err/);
  assert.equal(payload.includes("not probed"), false);

  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  assert.match(html, /id="gb-error-actions"/);
  assert.match(html, /id="btn-gb-copy-diag"/);
  assert.match(html, /id="gb-copy-status"/);
  assert.match(html, /id="diag-browser-console"/);

  for (const rel of ["index.html", "styles.css", "js/app.js", "js/ble_transport.js", "badge/fugu_badge_app.js", "badge/epaper_badge_polyfill.js", "tests/epaper_and_firmware.test.mjs"]) {
    assert.equal(/[\u2013\u2014\u2192]/.test(fs.readFileSync(path.join(ROOT, rel), "utf8")), false, `Unexpected en/em/arrow glyph in ${rel}`);
  }
});

test("24-row .boot0 slices, 60s busyAt auto-heal, Badge._abortSlice() wr_start preemption, and per-render LUT2X", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(3),
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    boot0Code: POLYFILL_CODE,
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    firmwareVersion: "2v29",
    useFakeTimers: true,
    autoStart: false,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  assert.equal(mock.sandbox.LUT2X, undefined, "Global permanent LUT2X table must not live in heap");

  mock.sandbox.FUGU.start();
  for (let tStep = 0; tStep < 40 && mock.sandbox.FUGU._status().slicesDrawn < 3; tStep++) {
    await mock.advanceTimeAsync(2);
  }
  const midStatus = mock.sandbox.FUGU._status();
  assert.equal(midStatus.renderBusy, true, "24-row sliced render must still be running mid-render");
  assert.equal(mock.sandbox.Badge.epaperBusy, true);
  assert.ok(midStatus.slicesDrawn >= 1 && midStatus.slicesDrawn < 20);

  // wr_start preempts in-flight sliced render silently via Badge._abortSlice() and accepts photo upload cleanly.
  const tr = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2500, ackTimeoutMs: 2500 });
  const wrRes = await tr.rpc("wr_start", { name: "porthole", size: PORTHOLE_BYTES, direct: 1 });
  assert.equal(wrRes.ready, true);
  await mock.flushMicrotasks();
  assert.equal(mock.sandbox.Badge.epaperBusy, false, "wr_start preemption must free Badge.epaperBusy immediately");
  assert.equal(mock.sandbox.FUGU._status().renderBusy, false);
  assert.equal(mock.sandbox.FUGU._status().lastFault, null, "Silent render_preempted must not record a fault");
  assert.equal(mock.sandbox.FUGU._status().pendingScreen, null);
  await tr.rpc("wr_abort");

  // 60s busyAt watchdog recovers if an active showRendering stays wedged past 60s (and stays locked at 33s).
  mock.sandbox.__FUGU_UPLOADING__ = 1;
  const wedged = mock.sandbox.Badge.showRendering(() => {});
  wedged.catch(() => {});
  await mock.advanceTimeAsync(200);
  await assert.rejects(mock.sandbox.Badge.showRendering(() => {}), /busy/);
  await mock.advanceTimeAsync(33000);
  await assert.rejects(mock.sandbox.Badge.showRendering(() => {}), /busy/);
  await mock.advanceTimeAsync(28000);
  delete mock.sandbox.__FUGU_UPLOADING__;
  let recoveredSlices = 0;
  let maxSliceH = 0;
  const recoverPromise = mock.sandbox.Badge.showRendering((g) => {
    recoveredSlices += 1;
    maxSliceH = Math.max(maxSliceH, g.getHeight());
  });
  await mock.advanceTimeAsync(2500);
  await recoverPromise;
  assert.equal(maxSliceH, 12, ".boot0 polyfill must allocate 12px slices");
  assert.equal(recoveredSlices, 40, "60s busyAt watchdog must heal wedged epaperBusy and draw all 40 slices");
});

test("Mid-render FUGU._diag(), debounce=5 on ESP32C3, immediate t=0 BTN1/BTN2 LEDs, and Setup skip of extra diag RPC", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(2),
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    boot0Code: POLYFILL_CODE,
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    firmwareVersion: "2v29",
    useFakeTimers: true,
    autoStart: false,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  mock.sandbox.FUGU.start();
  const c3Watches = mock.activeWatches();
  assert.equal(c3Watches.length >= 1 && c3Watches.every((w) => w.opts && w.opts.debounce === 5), true, "ESP32C3 buttons must use debounce: 5ms");

  // Mid-render _diag runs GC first and succeeds cleanly while renderBusy is true.
  for (let tStep = 0; tStep < 40 && mock.sandbox.FUGU._status().slicesDrawn < 3; tStep++) {
    await mock.advanceTimeAsync(2);
  }
  assert.equal(mock.sandbox.FUGU._status().renderBusy, true);
  const midDiag = mock.sandbox.FUGU._diag("mid");
  assert.equal(midDiag.ok, true);
  assert.equal(midDiag.hasFugu, true);
  assert.equal(midDiag.status.lastFault, null);
  assert.ok(Array.isArray(midDiag.ring) && midDiag.ring.length <= 5);
  await mock.advanceTimeAsync(1500);

  // Native EPAPER_BADGE retains debounce: 20ms, and fast 0ms mock checks immediate t=0 LEDs on BTN1 and BTN2.
  const fastMock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    boardName: "EPAPER_BADGE",
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: false,
    noEchoNoise: true,
  });
  t.after(() => fastMock.destroy());
  fastMock.storage.write("fugu_sprites.bin", spritesPackBytes);
  fastMock.sandbox.FUGU.start();
  const nativeWatches = fastMock.activeWatches();
  assert.equal(nativeWatches.length >= 2 && nativeWatches.every((w) => w.opts && w.opts.debounce === 20), true, "EPAPER_BADGE buttons must retain debounce: 20ms");
  await fastMock.flushMicrotasks();
  assert.equal(fastMock.sandbox.Badge.ledOn, true, "Boot/BTN2 BLE beacon must stay active across 0ms renders until 5s duration");

  fastMock.triggerBtn1();
  assert.equal(fastMock.sandbox.Badge.ledOn, true, "BTN1 must illuminate LEDs immediately at t=0 before timers tick");
  await fastMock.advanceTimeAsync(150);
  fastMock.triggerBtn2();
  assert.equal(fastMock.sandbox.Badge.ledOn, true, "BTN2 must illuminate BLE beacon immediately at t=0");
  await fastMock.flushMicrotasks();
  assert.equal(fastMock.sandbox.Badge.ledOn, true);

  // Also check Setup Badge button path skips extra post-install probeDeviceDiagnostics RPC on success.
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origWin = Object.getOwnPropertyDescriptor(globalThis, "window");
  const origFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  const origSkip = globalThis.__FUGU_SKIP_AUTO_INIT__;
  const listeners = new Map();
  const mkEl = (extra = {}) => ({
    textContent: "",
    innerHTML: "",
    value: "",
    hidden: false,
    disabled: false,
    dataset: {},
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute() {},
    addEventListener(ev, fn) {
      if (!listeners.has(this)) listeners.set(this, new Map());
      listeners.get(this).set(ev, fn);
    },
    click() { return listeners.get(this)?.get("click")?.(); },
    replaceChildren() {},
    appendChild() {},
    querySelectorAll: () => [],
    focus() {},
    getContext: () => ({ save() {}, restore() {}, translate() {}, scale() {}, drawImage() {}, clearRect() {}, fillRect() {}, getImageData: () => ({ data: new Uint8ClampedArray(64) }), putImageData() {} }),
    ...extra,
  });
  const elMap = new Map([
    ["btn-install-start", mkEl()],
    ["install-progress", mkEl({ hidden: true })],
    ["install-status", mkEl()],
    ["inst-preserve", mkEl({ checked: true })],
    ["top-session-bar", mkEl({ dataset: { loggedIn: "false" } })],
    ["install-fw-notice", mkEl({ hidden: true })],
  ]);
  globalThis.__FUGU_SKIP_AUTO_INIT__ = true;
  Object.defineProperty(globalThis, "fetch", {
    value: async (url) => ({ ok: true, text: async () => String(url).includes("polyfill") ? POLYFILL_CODE : BOOT_CODE }),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "window", { value: { location: { hash: "#install" }, addEventListener() {} }, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", {
    value: {
      title: "",
      body: { classList: { toggle() {} } },
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: (id) => {
        if (!elMap.has(id)) elMap.set(id, mkEl());
        return elMap.get(id);
      },
      createElement: () => mkEl(),
      createTextNode: (s) => String(s),
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Mozilla/5.0" }, configurable: true, writable: true });
  t.after(() => {
    globalThis.__FUGU_SKIP_AUTO_INIT__ = origSkip;
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc); else delete globalThis.document;
    if (origNav) Object.defineProperty(globalThis, "navigator", origNav); else delete globalThis.navigator;
    if (origWin) Object.defineProperty(globalThis, "window", origWin); else delete globalThis.window;
    if (origFetch) Object.defineProperty(globalThis, "fetch", origFetch); else delete globalThis.fetch;
  });
  const appMod = await import(`../js/app.js?setupSkip=${Date.now()}`);
  appMod.appState.spritesPackCache = new Uint8Array(128);
  let extraDiagCalls = 0;
  let installCalls = 0;
  appMod.appState.transport = {
    isConnected: () => true,
    isBusy: () => false,
    getMode: () => "serial",
    getDeviceInfo: () => ({ fw: "2v29", board: "ESP32C3", hasBadge: true, hasPolyfill: true, hasFugu: true }),
    async installBadgeApp() {
      installCalls += 1;
      return { bootBytes: 12000, spritesBytes: 4000, polyfillBytes: 2500, totalBytes: 18500 };
    },
    async probeDeviceDiagnostics() {
      extraDiagCalls += 1;
      return {};
    },
    async fetchDeviceLog() {
      extraDiagCalls += 1;
      return { text: "" };
    },
  };
  appMod.wireEvents();
  await elMap.get("btn-install-start").click();
  assert.equal(installCalls, 1);
  assert.equal(extraDiagCalls, 0, "Setup Badge success must not run extra post-install diagnostics RPCs");
});

test("Setup Badge branding (.btn-setup), #top-session-bar login/logout toggle, Victorian porthole SVG/150px mask, and guestbook copy", async (t) => {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "styles.css"), "utf8");
  const appSrc = fs.readFileSync(path.join(ROOT, "js/app.js"), "utf8");
  const transportSrc = fs.readFileSync(path.join(ROOT, "js/ble_transport.js"), "utf8");

  assert.match(html, /id="btn-install-start"[^>]*class="btn btn-setup btn-lg"[^>]*>[\s\S]*Setup Badge/);
  assert.match(html, /data-route="install" class="nav-tab">Setup Badge<\/a>/);
  assert.match(html, /id="top-session-bar"[^>]*data-logged-in="false"/);
  assert.match(html, /id="btn-top-signin"/);
  assert.match(html, /id="btn-top-profile"/);
  assert.match(html, /id="btn-top-logout"/);
  assert.match(html, /class="porthole-ring"[\s\S]*id="gb-preview-canvas"/);
  assert.equal(/class="porthole-frame-svg"/.test(html), false, "Duplicate outer SVG bezel must be removed for WYSIWYG canvas preview");
  assert.equal(/Install \/ Update Fugu App|Install Fugu App/.test(html + appSrc + transportSrc), false, "Legacy Install Fugu copy must be completely replaced with Setup Badge");
  assert.match(css, /\.btn-setup\s*\{/);
  assert.match(css, /\.session-banner\s*\{/);
  assert.match(css, /\.porthole-ring\s*\{[^}]*border-radius:\s*18px/);
  assert.match(css, /@media\s*\(forced-colors:\s*active\)/);

  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origWin = Object.getOwnPropertyDescriptor(globalThis, "window");
  const origSkip = globalThis.__FUGU_SKIP_AUTO_INIT__;
  const listeners = new Map();
  let ditherPutData = null;
  const previewCtx = {
    fillStyle: "#FFFFFF",
    fillRect() {},
    drawImage() {},
    getImageData: () => ({ data: new Uint8ClampedArray(PORTHOLE_SIZE * PORTHOLE_SIZE * 4) }),
    putImageData(imgData) { ditherPutData = imgData.data; },
  };
  const fakeGrad = { addColorStop() {} };
  const fakeCtx = new Proxy({
    getImageData: () => ({ data: new Uint8ClampedArray(PORTHOLE_SIZE * PORTHOLE_SIZE * 4) }),
    putImageData() {},
    createLinearGradient: () => fakeGrad,
    createRadialGradient: () => fakeGrad,
  }, {
    get(target, prop) {
      return prop in target ? target[prop] : () => {};
    },
  });
  const mkEl = (extra = {}) => ({
    textContent: "",
    innerHTML: "",
    value: "",
    hidden: false,
    disabled: false,
    dataset: {},
    attributes: {},
    setAttribute(k, v) { this.attributes[k] = v; },
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener(ev, fn) {
      if (!listeners.has(this)) listeners.set(this, new Map());
      listeners.get(this).set(ev, fn);
    },
    click() { return listeners.get(this)?.get("click")?.(); },
    replaceChildren() {},
    appendChild() {},
    querySelectorAll: () => [],
    focus() {},
    getContext: () => fakeCtx,
    ...extra,
  });
  const elMap = new Map([
    ["top-session-bar", mkEl({ dataset: { loggedIn: "false" } })],
    ["top-session-icon", mkEl()],
    ["top-session-state", mkEl()],
    ["top-session-text", mkEl()],
    ["btn-top-signin", mkEl()],
    ["btn-top-profile", mkEl()],
    ["btn-top-logout", mkEl()],
    ["gb-profile-pill", mkEl({ hidden: true })],
    ["gb-profile-label", mkEl()],
    ["btn-profile-logout", mkEl()],
    ["btn-gb-submit", mkEl()],
    ["gb-keep-photo-wrap", mkEl({ hidden: true })],
    ["gb-keep-photo", mkEl({ checked: false })],
    ["gb-name", mkEl({ value: "Nemo" })],
    ["gb-note", mkEl({ value: "Dive in!" })],
    ["gb-status", mkEl()],
    ["gb-error-actions", mkEl({ hidden: true })],
    ["gb-progress", mkEl({ hidden: true, value: 0 })],
    ["gb-preview-canvas", mkEl({ width: PORTHOLE_SIZE, height: PORTHOLE_SIZE, getContext: () => previewCtx })],
    ["sr-announcer", mkEl()],
    ["install-fw-notice", mkEl({ hidden: true })],
  ]);
  globalThis.__FUGU_SKIP_AUTO_INIT__ = true;
  Object.defineProperty(globalThis, "window", { value: { location: { hash: "#hub" }, addEventListener() {} }, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", {
    value: {
      title: "",
      body: { classList: { toggle() {} } },
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: (id) => {
        if (!elMap.has(id)) elMap.set(id, mkEl());
        return elMap.get(id);
      },
      createElement: () => mkEl({ width: PORTHOLE_SIZE, height: PORTHOLE_SIZE, getContext: () => fakeCtx }),
      createTextNode: (s) => String(s),
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Mozilla/5.0" }, configurable: true, writable: true });
  t.after(() => {
    globalThis.__FUGU_SKIP_AUTO_INIT__ = origSkip;
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc); else delete globalThis.document;
    if (origNav) Object.defineProperty(globalThis, "navigator", origNav); else delete globalThis.navigator;
    if (origWin) Object.defineProperty(globalThis, "window", origWin); else delete globalThis.window;
  });

  const appMod = await import(`../js/app.js?sessionUi=${Date.now()}`);
  appMod.wireEvents();
  appMod.updateProfileUi();
  assert.equal(elMap.get("top-session-bar").dataset.loggedIn, "false");
  assert.equal(elMap.get("btn-top-signin").hidden, false);
  assert.equal(elMap.get("btn-top-logout").hidden, true);
  assert.match(elMap.get("top-session-state").textContent, /Not Logged In/);

  appMod.setActiveProfile({ num: 4, name: "Nemo" });
  assert.equal(elMap.get("top-session-bar").dataset.loggedIn, "true");
  assert.equal(elMap.get("btn-top-signin").hidden, true);
  assert.equal(elMap.get("btn-top-profile").hidden, false);
  assert.equal(elMap.get("btn-top-logout").hidden, false);
  assert.match(elMap.get("top-session-state").textContent, /Logged In: #4/);
  assert.match(elMap.get("top-session-text").textContent, /#4 Nemo/);

  elMap.get("btn-top-logout").click();
  await Promise.resolve();
  assert.equal(elMap.get("top-session-bar").dataset.loggedIn, "false");
  assert.match(elMap.get("sr-announcer").textContent, /Logged out/);

  elMap.get("btn-top-signin").click();
  assert.equal(appMod.appState.route, "guestbook");
  assert.equal(globalThis.window.location.hash, "#guestbook");

  // Verify Victorian porthole bezel spans r=135..162.5 while outer corners/edges beyond rim stay crisp white (1) and r=130 dither black.
  appMod.applyCircularPortholeDither();
  assert.ok(ditherPutData !== null);
  const cx = Math.floor(PORTHOLE_SIZE / 2), cy = Math.floor(PORTHOLE_SIZE / 2);
  assert.equal(appMod.appState.latestIndices[(cy - 168) * PORTHOLE_SIZE + cx], 1, "Outside Victorian bezel r=168 must stay clean white");
  assert.notEqual(appMod.appState.latestIndices[(cy - 155) * PORTHOLE_SIZE + cx], 1, "Victorian bezel band r=155 must render shaded metal");
  assert.equal(appMod.appState.latestIndices[(cy - 130) * PORTHOLE_SIZE + cx], 0, "Inner glass r=130 must dither black portrait pixels");

  appMod.appState.portraitMode = "camera";
  appMod.appState.photoCaptured = true;
  appMod.appState.latestIndices = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(1);
  appMod.appState.transport = {
    isConnected: () => true,
    isBusy: () => false,
    getMode: () => "ble",
    async uploadGuestbookEntry() {
      return { num: 5, slot: 0, state: { fuguWins: 0, humanWins: 0, draws: 0, bestPearls: 0 } };
    },
  };
  await appMod.handleGuestbookSubmit();
  assert.match(elMap.get("gb-status").textContent, /Showing on badge now \(~12s e-ink refresh\)\./);
});

test("2v29 2-hour ambient showcase skips immediate sleep after 20m BLE idle & 15m BTN1 awake", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(2),
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    boot0Code: POLYFILL_CODE,
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    firmwareVersion: "2v29",
    useFakeTimers: true,
    autoStart: false,
    initialCause: "ext1",
    initialPin: "D3",
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  mock.sandbox.FUGU.start();
  await mock.flushMicrotasks();

  // BTN1 awake window must NOT deepSleep at 30s or 14m; enters 2-step (30m) awake ambient showcase at 15m on 2v29.
  await mock.advanceTimeAsync(35000);
  assert.equal(mock.log.badgeSleeps, 0);
  assert.equal(mock.log.deepSleeps.length, 0);
  assert.equal(mock.sandbox.FUGU._status().mode, "awake");

  await mock.advanceTimeAsync(15 * 60 * 1000 + 2000);
  assert.equal(mock.sandbox.FUGU._status().mode, "ambient");
  assert.equal(mock.log.badgeSleeps, 0, "Must step ambient showcase rather than jumping to Badge.sleep()");

  await mock.advanceTimeAsync(15 * 60 * 1000 + 2000);
  assert.equal(mock.log.deepSleeps.length, 0, "2v29 ambient rotation step 2 stays active without premature sleep");
  await mock.advanceTimeAsync(15 * 60 * 1000 + 5000);
  assert.equal(mock.log.badgeSleeps, 1);
  assert.equal(mock.log.deepSleeps.length, 1, "2v29 enters ext1/Badge.sleep() after 30-minute awake ambient showcase completes");
});

test("Captured photo stays ready across Logout, Login/Edit on another entry, and Sticker toggle", async (t) => {
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origWin = Object.getOwnPropertyDescriptor(globalThis, "window");
  const origSkip = globalThis.__FUGU_SKIP_AUTO_INIT__;
  const listeners = new Map();
  const dialogOpens = [];
  const previewCtx = {
    fillStyle: "#FFFFFF",
    fillRect() {},
    drawImage() {},
    getImageData: () => ({ data: new Uint8ClampedArray(PORTHOLE_SIZE * PORTHOLE_SIZE * 4) }),
    putImageData() {},
  };
  const fakeGrad = { addColorStop() {} };
  const fakeCtx = new Proxy({
    getImageData: () => ({ data: new Uint8ClampedArray(PORTHOLE_SIZE * PORTHOLE_SIZE * 4) }),
    putImageData() {},
    createLinearGradient: () => fakeGrad,
    createRadialGradient: () => fakeGrad,
  }, { get: (target, prop) => (prop in target ? target[prop] : () => {}) });
  const mkEl = (extra = {}) => ({
    textContent: "",
    innerHTML: "",
    value: "",
    hidden: false,
    disabled: false,
    checked: false,
    dataset: {},
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute() {},
    addEventListener(ev, fn) {
      if (!listeners.has(this)) listeners.set(this, new Map());
      listeners.get(this).set(ev, fn);
    },
    click() { return listeners.get(this)?.get("click")?.(); },
    showModal() { dialogOpens.push("open"); },
    replaceChildren() {},
    appendChild() {},
    querySelectorAll: () => [],
    focus() {},
    getContext: () => fakeCtx,
    ...extra,
  });
  const elMap = new Map([
    ["top-session-bar", mkEl({ dataset: { loggedIn: "false" } })],
    ["btn-top-logout", mkEl()],
    ["btn-profile-logout", mkEl()],
    ["gb-name", mkEl({ value: "Alice" })],
    ["gb-note", mkEl({ value: "Hello reef" })],
    ["gb-note-count", mkEl({ textContent: "10" })],
    ["gb-keep-photo", mkEl({ checked: false })],
    ["gb-status", mkEl()],
    ["gb-preview-canvas", mkEl({ width: PORTHOLE_SIZE, height: PORTHOLE_SIZE, getContext: () => previewCtx })],
    ["app-confirm-dialog", mkEl({
      returnValue: "",
      showModal() {
        dialogOpens.push(elMap.get("confirm-dialog-title").textContent);
        this.returnValue = "confirm";
        const closeFn = listeners.get(this)?.get("close");
        if (closeFn) {
          listeners.get(this).delete("close");
          queueMicrotask(() => closeFn());
        }
      },
    })],
  ]);
  globalThis.__FUGU_SKIP_AUTO_INIT__ = true;
  Object.defineProperty(globalThis, "window", { value: { location: { hash: "#guestbook" }, addEventListener() {} }, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", {
    value: {
      title: "",
      body: { classList: { toggle() {} } },
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: (id) => {
        if (!elMap.has(id)) elMap.set(id, mkEl());
        return elMap.get(id);
      },
      createElement: () => mkEl({ width: PORTHOLE_SIZE, height: PORTHOLE_SIZE, getContext: () => fakeCtx }),
      createTextNode: (s) => String(s),
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Mozilla/5.0" }, configurable: true, writable: true });
  t.after(() => {
    globalThis.__FUGU_SKIP_AUTO_INIT__ = origSkip;
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc); else delete globalThis.document;
    if (origNav) Object.defineProperty(globalThis, "navigator", origNav); else delete globalThis.navigator;
    if (origWin) Object.defineProperty(globalThis, "window", origWin); else delete globalThis.window;
  });

  const appMod = await import(`../js/app.js?photoPreserve=${Date.now()}`);
  appMod.wireEvents();
  const uploads = [];
  appMod.appState.transport = {
    isConnected: () => true,
    isBusy: () => false,
    getMode: () => "ble",
    async uploadGuestbookEntry(args) {
      uploads.push(args);
      return { num: args.editNum || 9, slot: 2, state: { fuguWins: 0, humanWins: 0, draws: 0, bestPearls: 0 } };
    },
  };

  // Sign in as #1 Alice while a fresh photo snapshot is captured.
  appMod.setActiveProfile({ num: 1, name: "Alice" });
  const sentinelIndices = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(3);
  appMod.appState.portraitMode = "camera";
  appMod.appState.photoCaptured = true;
  appMod.appState.latestIndices = sentinelIndices;

  // Click top Logout -> clears previous visitor's name & preserves captured photo cleanly.
  elMap.get("btn-top-logout").click();
  assert.equal(appMod.appState.photoCaptured, true, "Logout must preserve captured photo");
  assert.equal(appMod.appState.latestIndices, sentinelIndices);
  assert.equal(elMap.get("gb-name").value, "", "Logout clears prior visitor's name");
  assert.match(elMap.get("gb-status").textContent, /captured photo is still ready/);

  // Log in / edit #2 Bob (photo slot) or sticker visitor -> photo stays ready, keepPhoto stays unchecked!
  appMod.loginGuestbookEntry({ num: 2, name: "Bob", note: "Old note", slot: 0, sticker: null });
  assert.equal(appMod.appState.photoCaptured, true);
  assert.equal(elMap.get("gb-keep-photo").checked, false, "loginGuestbookEntry must not silently force keepPhoto over a captured photo");
  assert.match(elMap.get("gb-status").textContent, /captured photo ready to send/);

  // Submitting confirms Replace #2 (Bob) and sends captured photo directly with ZERO Missing Snapshot dialog.
  await appMod.handleGuestbookSubmit();
  assert.equal(dialogOpens.length, 1);
  assert.match(dialogOpens[0], /Replace #2 \(Bob\)/);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].editNum, 2);
  assert.equal(uploads[0].keepPhoto, false);
});

test("Host-rendered composeVictorianPorthole352 produces 4-color 3D FV payload, blits untouched, and relocates in installBadgeApp", async (t) => {
  const { composeVictorianPorthole352, unpackEspruinoImage2Bit } = await import("../js/epaper.js");
  const rgba = new Uint8ClampedArray(PORTHOLE_SIZE * PORTHOLE_SIZE * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 128; rgba[i + 1] = 128; rgba[i + 2] = 128; rgba[i + 3] = 255;
  }
  const indices = composeVictorianPorthole352(rgba, PORTHOLE_SIZE, PORTHOLE_SIZE, { contrast: 20 });

  // Clean white exterior corners.
  assert.equal(indices[0], 1);
  assert.equal(indices[351 * PORTHOLE_SIZE + 351], 1);

  // Bezel band r = 137..159 must contain all 4 EPAPER4 inks (0 black, 1 white highlight, 2 brass, 3 copper).
  const seenColors = new Set();
  for (let y = 0; y < PORTHOLE_SIZE; y++) {
    for (let x = 0; x < PORTHOLE_SIZE; x++) {
      const r = Math.hypot(x - 175.5, y - 175.5);
      if (r >= 137 && r <= 159) seenColors.add(indices[y * PORTHOLE_SIZE + x]);
    }
  }
  assert.deepEqual([...seenColors].sort((a, b) => a - b), [0, 1, 2, 3], "Victorian bezel dithering must use all 4 EPAPER4 colors");

  // Protruding left hinge (x=5..14, y=175) and right wing-screw (x=336..345, y=175) are drawn non-white.
  let hingeInk = false, screwInk = false;
  for (let x = 5; x <= 14; x++) if (indices[175 * PORTHOLE_SIZE + x] !== 1) hingeInk = true;
  for (let x = 336; x <= 345; x++) if (indices[175 * PORTHOLE_SIZE + x] !== 1) screwInk = true;
  assert.equal(hingeInk, true, "Protruding left double-barrel hinge must render");
  assert.equal(screwInk, true, "Protruding right winged dog-latch must render");

  // Packs with FV header [0x46, 0x56, 0x60, 0x01] at 30,980B and unpacks framed: true.
  const { rawBytes } = encodePortraitPayload(indices, { magic: "FV" });
  assert.equal(rawBytes.length, PORTHOLE_BYTES);
  assert.equal(rawBytes[0], 0x46);
  assert.equal(rawBytes[1], 0x56);
  const unpacked = unpackEspruinoImage2Bit(rawBytes);
  assert.equal(unpacked.width, 352);
  assert.equal(unpacked.framed, true);

  // Firmware drawPhotoCard blits FV payload pixel-exact without overlaying firmware bezel bolts.
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    autoStart: false,
    slicedRendering: true,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", buildSpritesPack(
    Array.from({ length: 8 }, () => ({ width: SPRITE_SIZE, height: SPRITE_SIZE, indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(2) }))
  ));
  const tr = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2500, ackTimeoutMs: 2500 });
  const upRes = await tr.uploadGuestbookEntry({ name: "Jules", note: "20000 Leagues", indices });
  assert.equal(upRes.ok, true);
  assert.equal(mock.files.get("p_0.img").charCodeAt(1), 0x56, "uploadGuestbookEntry must upload FV header");

  mock.log.renders.length = 0;
  await tr.rpc("show_guest", { screen: "idle", num: 1 });
  await mock.flushMicrotasks();
  const fvRender = mock.log.renders[mock.log.renders.length - 1];
  assert.equal(fvRender.ops.some((o) => o[0] === "fillCircle" || o[0] === "drawCircle"), false, "FV card must skip firmware bezel bolts/rings");
  // Protruding left hinge pixel on idle photo card origin (14, 8) -> (14+9, 8+175) matches composed index bit-exact!
  assert.equal(fvRender.framebuffer[(8 + 175) * 800 + (14 + 9)], indices[175 * PORTHOLE_SIZE + 9]);

  // Future installBadgeApp upgrade with preserveGuestbook: true relocates FV p_0.img cleanly!
  const relocRes = await tr.installBadgeApp({
    bootCode: BOOT_CODE,
    spritesPackBytes: mock.files.get("fugu_sprites.bin"),
    preserveGuestbook: true,
  });
  assert.ok(relocRes.bootBytes > 0);
  const relocated = Array.from(mock.files.keys()).find((k) => /^p_\d+\.img$/.test(k));
  assert.ok(relocated && mock.files.get(relocated).charCodeAt(1) === 0x56, "Relocated FV photo retains intact FV payload");
  assert.equal(mock.getGuestbook().entries[0].slot !== null, true, "installBadgeApp must keep FV photo slot linked in guestbook.json");
});

test("24-row .boot0 slices, Badge._timing, curRender/lastRender, & non-render LED preservation", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(2),
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    boot0Code: POLYFILL_CODE,
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    firmwareVersion: "2v29",
    useFakeTimers: true,
    autoStart: false,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);

  const allocDims = [];
  const origCreateBuf = mock.sandbox.Graphics.createArrayBuffer;
  mock.sandbox.Graphics.createArrayBuffer = (w, h, bpp) => {
    allocDims.push([w, h, bpp]);
    return origCreateBuf(w, h, bpp);
  };

  mock.sandbox.FUGU.start();
  for (let i = 0; i < 60 && mock.sandbox.FUGU._status().slicesDrawn < 4; i++) {
    await mock.advanceTimeAsync(2);
  }
  const mid = mock.sandbox.FUGU._status();
  assert.ok(allocDims.some(([w, h, bpp]) => w === 800 && h === 12 && bpp === 2), ".boot0 must allocate 800x12 2bpp slice buffer");
  assert.ok(mid.curRender, "curRender must be populated mid-render");
  assert.equal(mid.curRender.screen, "idle");
  assert.equal(mid.curRender.slicesTotal, 40);
  assert.ok(mid.curRender.slicesDone >= 1 && mid.curRender.slicesDone < 40);
  assert.equal(mid.curRender.phase, "slices");

  await mock.advanceTimeAsync(2500);
  const doneSt = mock.sandbox.FUGU._status();
  assert.equal(doneSt.renderBusy, false);
  assert.equal(doneSt.curRender, null);
  assert.equal(doneSt.slicesDrawn, 40);
  const lr = doneSt.lastRender;
  assert.ok(lr, "lastRender must be populated after render finishes");
  assert.equal(lr.screen, "idle");
  assert.equal(lr.ok, true);
  assert.equal(lr.slices, 40);
  for (const k of ["snapMs", "initMs", "slicesMs", "maxSliceMs", "spiMs", "updateMs", "sleepMs", "memMin"]) {
    assert.equal(typeof lr[k], "number", `lastRender.${k} must be numeric`);
  }

  const transport = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2500 });
  const logBeforeFault = await transport.fetchDeviceLog();
  const doneCountBefore = logBeforeFault.lines.filter((l) => l.includes('"tag":"render_done"')).length;
  assert.ok(doneCountBefore >= 1);

  // Trigger a render fault (simulate SPI error) and verify lastRender.ok === false and NO render_done is logged.
  const origShow = mock.sandbox.Badge.showRendering;
  mock.sandbox.Badge.showRendering = () => Promise.reject(new Error("Simulated panel fault"));
  mock.sandbox.FUGU.enqueueRender({ screen: "puff" });
  await mock.advanceTimeAsync(100);
  mock.sandbox.Badge.showRendering = origShow;
  const faultSt = mock.sandbox.FUGU._status();
  assert.equal(faultSt.lastRender.ok, false);
  const logAfterFault = await transport.fetchDeviceLog();
  const doneCountAfter = logAfterFault.lines.filter((l) => l.includes('"tag":"render_done"')).length;
  assert.equal(doneCountAfter, doneCountBefore, "Must NOT log render_done after a render fault");

  // Non-"render" LED animations (turn_human, new_match, btn1) stay alive when render_done fires on a showLedProgress:1 render.
  for (const [kind, dur] of [["turn_human", 1450], ["new_match", 1200]]) {
    mock.sandbox.FUGU.enqueueRender({ screen: "idle", stage: 1, showLedProgress: 1 });
    await mock.advanceTimeAsync(20);
    mock.sandbox.FUGU.fx(kind, { duration: dur });
    await mock.advanceTimeAsync(500);
    assert.equal(mock.sandbox.FUGU._status().renderBusy, false, `Render should finish before ${kind} ends`);
    assert.equal(mock.sandbox.Badge.ledOn, true, `${kind} LED animation must be preserved when render_done fires`);
    await mock.advanceTimeAsync(dur);
    assert.equal(mock.sandbox.Badge.ledOn, false, `${kind} LED animation must turn off once its duration elapses`);
  }
  mock.sandbox.FUGU.onBtn1();
  await mock.advanceTimeAsync(500);
  assert.equal(mock.sandbox.FUGU._status().renderBusy, false, "Fast render should finish before btn1 1300ms ends");
  assert.equal(mock.sandbox.Badge.ledOn, true, "btn1 LED animation must be preserved when render_done fires");
  await mock.advanceTimeAsync(900);
  assert.equal(mock.sandbox.Badge.ledOn, false, "btn1 LED animation must turn off once 1300ms duration elapses");
});

test("Coalesced sendLedFx queues rapid cues to latest without waiting for RPC ACKs and triggers FUGU.fx", async (t) => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: true,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  await mock.flushMicrotasks();

  const wireCmds = [];
  let holdFirstWrite = true;
  let releaseFirstWrite = null;
  const pacedConn = {
    isOpen: true,
    on: (ev, fn) => mock.connection.on(ev, fn),
    close: () => mock.connection.close(),
    write(str, cb) {
      wireCmds.push(String(str));
      if (holdFirstWrite && String(str).includes("FUGU.fx(")) {
        holdFirstWrite = false;
        return new Promise((resolve) => {
          releaseFirstWrite = () => {
            mock.connection.write(str, cb);
            resolve();
          };
        });
      }
      return mock.connection.write(str, cb);
    },
  };

  const transport = createBadgeTransport({ customConnection: pacedConn, rpcTimeoutMs: 2500 });
  mock.sandbox.Badge.setLEDs(0);

  const p1 = transport.sendLedFx("turn_human", { cell: 0 });
  await Promise.resolve();
  const p2 = transport.sendLedFx("pearl", { pearls: 1 });
  const p3 = transport.sendLedFx("mercy_swap", { mercy: 1 });
  const p4 = transport.sendLedFx("draw", {});
  const p5 = transport.sendLedFx("win_human", { pearls: 12 });

  // First write is still in flight; intermediate cues must coalesce without waiting for RPC ACKs.
  assert.equal(wireCmds.length, 1);
  assert.equal(wireCmds[0].includes("FUGU.rpc("), false, "sendLedFx must use FUGU.fx, not FUGU.rpc");
  releaseFirstWrite();
  await Promise.all([p1, p2, p3, p4, p5]);

  const fxLines = wireCmds.filter((w) => w.includes("FUGU.fx("));
  assert.equal(fxLines.length, 2, `Expected 1 initial + 1 coalesced FUGU.fx write, got ${fxLines.length}`);
  assert.match(fxLines[0], /FUGU\.fx\("turn_human"/);
  assert.match(fxLines[1], /FUGU\.fx\("win_human"/);
  assert.equal(mock.sandbox.Badge.ledOn, true, "Coalesced FUGU.fx must activate mock badge LEDs");
  await mock.advanceTimeAsync(2900);
  assert.equal(mock.sandbox.Badge.ledOn, false);
});

test("Guestbook clean rows (no [Photo #N]/#N), del_guest RPC + confirmation dialog, & ephemeral:1 protection", async (t) => {
  // Part A: UI renderGuestbookLog clean rows, Remove confirmation, del_guest updates, and photoCaptured preservation.
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origWin = Object.getOwnPropertyDescriptor(globalThis, "window");
  const origSkip = globalThis.__FUGU_SKIP_AUTO_INIT__;

  function makeNode(tag) {
    const node = {
      tagName: String(tag || "DIV").toUpperCase(),
      className: "",
      type: "",
      _text: "",
      value: "",
      hidden: false,
      disabled: false,
      checked: false,
      dataset: {},
      attrs: {},
      children: [],
      listeners: new Map(),
      style: {},
      classList: { toggle() {}, add() {}, remove() {} },
      setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener(ev, fn) { this.listeners.set(ev, fn); },
      async click() {
        const fn = this.listeners.get("click");
        if (fn) return fn();
      },
      appendChild(c) { this.children.push(c); return c; },
      replaceChildren(...c) { this.children = c; },
      querySelectorAll: () => [],
      focus() {},
      getContext: () => ({
        save() {}, restore() {}, translate() {}, scale() {}, drawImage() {}, clearRect() {}, fillRect() {},
        getImageData: () => ({ data: new Uint8ClampedArray(PORTHOLE_SIZE * PORTHOLE_SIZE * 4) }),
        putImageData() {},
      }),
    };
    Object.defineProperty(node, "textContent", {
      get() { return this._text; },
      set(v) { this._text = String(v ?? ""); },
    });
    Object.defineProperty(node, "innerHTML", {
      get() { return ""; },
      set(v) { if (v === "") this.children = []; },
    });
    return node;
  }
  function collectText(node) {
    if (!node) return "";
    if (typeof node === "string") return node;
    return [node.textContent || "", ...(node.children || []).map(collectText)].join(" ");
  }
  function findButtons(node, label, out = []) {
    if (!node || typeof node !== "object") return out;
    if (node.tagName === "BUTTON" && node.textContent === label) out.push(node);
    for (const c of node.children || []) findButtons(c, label, out);
    return out;
  }

  let nextDialogVal = "cancel";
  const dialogOpens = [];
  const elMap = new Map([
    ["gb-log-list", makeNode("ul")],
    ["btn-gb-more", makeNode("button")],
    ["hub-visitor-tally", makeNode("span")],
    ["ttt-tally", makeNode("span")],
    ["dp-record", makeNode("span")],
    ["tel-connection", makeNode("span")],
    ["tel-fw", makeNode("span")],
    ["gb-status", makeNode("div")],
    ["gb-name", makeNode("input")],
    ["gb-note", makeNode("textarea")],
    ["gb-note-count", makeNode("span")],
    ["sr-announcer", makeNode("div")],
    ["app-confirm-dialog", Object.assign(makeNode("dialog"), {
      open: false,
      returnValue: "",
      showModal() {
        dialogOpens.push(elMap.get("confirm-dialog-title").textContent);
        this.returnValue = nextDialogVal;
        const fn = this.listeners.get("close");
        if (fn) queueMicrotask(() => fn());
      },
    })],
    ["confirm-dialog-title", makeNode("h2")],
    ["confirm-dialog-body", makeNode("p")],
    ["btn-dialog-cancel", makeNode("button")],
    ["btn-dialog-confirm", makeNode("button")],
  ]);

  globalThis.__FUGU_SKIP_AUTO_INIT__ = true;
  Object.defineProperty(globalThis, "window", { value: { location: { hash: "#guestbook" }, addEventListener() {} }, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", {
    value: {
      title: "",
      body: makeNode("body"),
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: (id) => {
        if (!elMap.has(id)) elMap.set(id, makeNode("div"));
        return elMap.get(id);
      },
      createElement: (tag) => makeNode(tag),
      createTextNode: (s) => String(s),
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Mozilla/5.0" }, configurable: true, writable: true });
  t.after(() => {
    globalThis.__FUGU_SKIP_AUTO_INIT__ = origSkip;
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc); else delete globalThis.document;
    if (origNav) Object.defineProperty(globalThis, "navigator", origNav); else delete globalThis.navigator;
    if (origWin) Object.defineProperty(globalThis, "window", origWin); else delete globalThis.window;
  });

  const appMod = await import(`../js/app.js?gbClean=${Date.now()}`);
  const delCalls = [];
  appMod.appState.guestbook = [
    { num: 3, name: "Coral", note: "Reef vibes", slot: 0, sticker: null, tttWins: 0, bestPearls: 0 },
    { num: 2, name: "Finn", note: "Sticker hi", slot: null, sticker: "starfish", tttWins: 0, bestPearls: 0 },
  ];
  appMod.appState.guestbookCount = 2;
  appMod.appState.totalVisitors = 3;
  appMod.appState.photoCaptured = true;
  appMod.appState.latestIndices = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(1);
  appMod.appState.setActiveProfile?.({ num: 3, name: "Coral" });
  appMod.setActiveProfile({ num: 3, name: "Coral" });
  elMap.get("gb-name").value = "Coral";
  elMap.get("gb-note").value = "Reef vibes";
  appMod.appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "ble",
    async rpc(op, params) {
      if (op === "del_guest") {
        delCalls.push(params);
        return {
          ok: true,
          deletedNum: params.num,
          guestbookCount: 1,
          totalVisitors: 3,
          guestbook: [{ num: 2, name: "Finn", note: "Sticker hi", slot: null, sticker: "starfish" }],
        };
      }
      return { ok: true };
    },
  };

  appMod.renderGuestbookLog();
  const listEl = elMap.get("gb-log-list");
  const renderedText = collectText(listEl);
  assert.ok(renderedText.includes("Coral") && renderedText.includes("Reef vibes"));
  assert.ok(renderedText.includes("Finn") && renderedText.includes("Sticker hi"));
  assert.equal(/\[Photo\s*#|#\d+/.test(renderedText), false, `Guestbook rows must omit [Photo #N] and #N prefixes: "${renderedText}"`);

  // Cancel confirmation must not call del_guest.
  nextDialogVal = "cancel";
  await findButtons(listEl, "Remove")[0].click();
  assert.equal(dialogOpens.length, 1);
  assert.equal(delCalls.length, 0);

  // Confirm Remove deletes entry, updates #gb-log-list & #hub-visitor-tally, clears activeProfile, preserves photoCaptured.
  nextDialogVal = "confirm";
  await findButtons(listEl, "Remove")[0].click();
  assert.deepEqual(delCalls, [{ num: 3 }]);
  assert.equal(collectText(listEl).includes("Coral"), false, "#gb-log-list must remove Coral");
  assert.ok(collectText(listEl).includes("Finn"));
  assert.match(elMap.get("hub-visitor-tally").textContent, /^3 visitors/);
  assert.equal(appMod.appState.activeProfile, null);
  assert.equal(appMod.appState.photoCaptured, true, "photoCaptured must be preserved when active profile is deleted");

  // Part B: Firmware del_guest across hot + archive + shared slot + pairDeck/lastPair + ephemeral:1 16/16 protection.
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({ width: SPRITE_SIZE, height: SPRITE_SIZE, indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(1) }))
  );
  const mock = createMockBadgeRuntime({ bootCode: BOOT_CODE, firmwareVersion: "2v30", noEchoNoise: true });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  const transport = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2500, ackTimeoutMs: 1000 });

  const imgA = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(2);
  const imgB = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(3);
  await transport.uploadGuestbookEntry({ name: "Arch1", note: "A1", indices: imgA }); // #1 slot 0
  await transport.uploadGuestbookEntry({ name: "Arch2", note: "A2", indices: imgB }); // #2 slot 1
  for (let i = 3; i <= 18; i++) {
    await transport.uploadGuestbookEntry({ name: `St${i}`, note: `S${i}`, sticker: "crab" });
  }
  // Share slot 1 on #3 briefly to confirm shared p_1.img is NOT erased when #2 is deleted, while unshared p_0.img IS erased when #1 is deleted.
  const gbShare = mock.getGuestbook();
  gbShare.entries[gbShare.entries.length - 1].slot = 1; // #3 shares slot 1 with archived #2
  mock.storage.writeJSON("guestbook.json", gbShare);
  mock.storage.writeJSON("state.json", { ...mock.getState(), pairDeck: [1, 18, 5], lastPair: [18, 1] });

  const delArch1 = await transport.rpc("del_guest", { num: 1, skipRender: 1 });
  assert.equal(delArch1.ok, true);
  assert.equal(mock.files.has("p_0.img"), false, "Unshared p_0.img must be erased by del_guest");
  const delArch2 = await transport.rpc("del_guest", { num: 2, skipRender: 1 });
  assert.equal(delArch2.ok, true);
  assert.equal(mock.files.has("p_1.img"), true, "Shared p_1.img must be preserved when another entry references slot 1");
  const delHot18 = await transport.rpc("del_guest", { num: 18, skipRender: 1 });
  assert.equal(delHot18.ok, true);
  assert.equal(delHot18.guestbookCount, 15);
  assert.deepEqual(mock.getState().pairDeck, [5]);
  assert.deepEqual(mock.getState().lastPair, []);

  // Fill all 16/16 photo slots and verify wr_start({ ephemeral: 1 }) + uploadGuestbookEntry({ ephemeral: true }) refuse eviction!
  const fullMock = createMockBadgeRuntime({ bootCode: BOOT_CODE, firmwareVersion: "2v30", noEchoNoise: true });
  t.after(() => fullMock.destroy());
  fullMock.storage.write("fugu_sprites.bin", spritesPackBytes);
  const fullTx = createBadgeTransport({ customConnection: fullMock.connection, rpcTimeoutMs: 2500, ackTimeoutMs: 1000 });
  const photoIdx = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(2);
  for (let p = 1; p <= 16; p++) {
    const r = await fullTx.uploadGuestbookEntry({ name: `Full${p}`, note: `Slot${p}`, indices: photoIdx });
    assert.equal(r.ok, true);
  }
  assert.equal(fullMock.storage.list(/^p_\d+\.img$/).length, 16);
  const snapshotBefore = new Map(
    fullMock.storage.list(/^p_\d+\.img$/).map((fn) => [fn, fullMock.files.get(fn)])
  );
  const entriesBefore = fullMock.getGuestbook().entries.map((e) => ({ num: e.num, name: e.name, slot: e.slot }));

  await assert.rejects(
    () => fullTx.rpc("wr_start", { name: "porthole", size: PORTHOLE_BYTES, direct: 1, ephemeral: 1 }),
    /no_free_ephemeral_slot/
  );
  await assert.rejects(
    () => fullTx.uploadGuestbookEntry({ name: "__SELFTEST__", note: "Ephemeral", indices: photoIdx, ephemeral: true }),
    /no_free_ephemeral_slot/
  );
  assert.equal(fullMock.storage.list(/^p_\d+\.img$/).length, 16);
  for (const [fn, content] of snapshotBefore) {
    assert.equal(fullMock.files.get(fn), content, `Ephemeral rejection must preserve ${fn}`);
  }
  assert.deepEqual(
    fullMock.getGuestbook().entries.map((e) => ({ num: e.num, name: e.name, slot: e.slot })),
    entriesBefore
  );
});

test("7-Stage runConnectedSelfTest() passes end-to-end, cleans up __SELFTEST__, restores scores, and populates diagnostics payload", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(2),
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    boot0Code: POLYFILL_CODE,
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    firmwareVersion: "2v29",
    useFakeTimers: false,
    autoStart: false,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  mock.sandbox.FUGU.start();
  await new Promise((r) => setTimeout(r, 90));

  const transport = createBadgeTransport({
    customConnection: mock.connection,
    rpcTimeoutMs: 3000,
    ackTimeoutMs: 1500,
  });

  // Seed 2 real guestbook visitors (#1 photo, #2 sticker) before self-test runs.
  const seedPortrait = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(3);
  await transport.uploadGuestbookEntry({ name: "Maya", note: "Seed photo", indices: seedPortrait });
  await transport.uploadGuestbookEntry({ name: "Leo", note: "Seed sticker", sticker: "starfish" });
  await new Promise((r) => setTimeout(r, 120));
  const initialState = await transport.rpc("get_state");
  assert.equal(initialState.totalVisitors, 2);
  assert.equal(initialState.guestbookCount, 2);

  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origWin = Object.getOwnPropertyDescriptor(globalThis, "window");
  const origSkip = globalThis.__FUGU_SKIP_AUTO_INIT__;

  const mkNode = () => ({
    textContent: "",
    innerHTML: "",
    value: "",
    hidden: false,
    disabled: false,
    dataset: {},
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute() {},
    addEventListener() {},
    appendChild() {},
    replaceChildren() {},
    querySelectorAll: () => [],
    focus() {},
    getContext: () => ({
      save() {}, restore() {}, translate() {}, scale() {}, drawImage() {}, clearRect() {}, fillRect() {},
      getImageData: () => ({ data: new Uint8ClampedArray(PORTHOLE_SIZE * PORTHOLE_SIZE * 4) }),
      putImageData() {},
    }),
  });
  const elMap = new Map([
    ["diag-selftest-status", mkNode()],
    ["diag-summary", mkNode()],
    ["diag-console", mkNode()],
    ["tel-connection", Object.assign(mkNode(), { textContent: "USB-C Serial" })],
    ["tel-fw", Object.assign(mkNode(), { hidden: false, textContent: "FW: 2v29 (ESP32C3_IDF4)" })],
    ["hub-visitor-tally", mkNode()],
    ["ttt-tally", mkNode()],
    ["dp-record", mkNode()],
    ["gb-log-list", mkNode()],
    ["btn-gb-more", mkNode()],
    ["install-fw-notice", mkNode()],
    ["install-fw-text", mkNode()],
    ["sr-announcer", mkNode()],
  ]);
  globalThis.__FUGU_SKIP_AUTO_INIT__ = true;
  Object.defineProperty(globalThis, "window", { value: { location: { hash: "#install" }, addEventListener() {} }, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", {
    value: {
      title: "",
      body: mkNode(),
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: (id) => {
        if (!elMap.has(id)) elMap.set(id, mkNode());
        return elMap.get(id);
      },
      createElement: () => mkNode(),
      createTextNode: (s) => String(s),
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Mozilla/5.0" }, configurable: true, writable: true });
  t.after(() => {
    globalThis.__FUGU_SKIP_AUTO_INIT__ = origSkip;
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc); else delete globalThis.document;
    if (origNav) Object.defineProperty(globalThis, "navigator", origNav); else delete globalThis.navigator;
    if (origWin) Object.defineProperty(globalThis, "window", origWin); else delete globalThis.window;
  });

  const appMod = await import(`../js/app.js?selftest=${Date.now()}`);
  appMod.appState.transport = transport;
  appMod.appState.diagBusy = false;
  appMod.appState.gbBusy = false;
  appMod.appState.installBusy = false;
  appMod.appState.totalVisitors = initialState.totalVisitors;
  appMod.appState.guestbookCount = initialState.guestbookCount;
  appMod.appState.guestbook = initialState.guestbook;

  const res = await appMod.runConnectedSelfTest({
    pollIntervalMs: 15,
    renderTimeoutMs: 5000,
    ledSettleMs: 15,
  });
  assert.equal(res.ok, true, `Self-test failed: ${res.report}`);
  assert.equal(res.passed, 7);
  assert.equal(res.total, 7);
  assert.equal(res.skipped, 0);
  assert.equal(res.checks.every((c) => c.status === "PASS"), true);
  assert.match(res.checks.find((c) => c.name === "Stage 5: Ephemeral Guestbook")?.detail || "", /readback=PASS/);
  assert.match(res.checks.find((c) => c.name === "Stage 6: Live Gameplay Scenarios")?.detail || "", /scoresRestored=true/);

  // Ephemeral __SELFTEST__ entry and photo slot must be completely cleaned up!
  const gbAfter = mock.getGuestbook();
  assert.equal(gbAfter.totalVisitors, 2);
  assert.equal(gbAfter.entries.length, 2);
  assert.equal(gbAfter.entries.some((e) => e.name === "__SELFTEST__"), false);
  assert.deepEqual(mock.storage.list(/^p_\d+\.img$/), ["p_0.img"]);
  assert.equal(appMod.appState.totalVisitors, 2);
  assert.equal(appMod.appState.guestbook.length, 2);

  // buildDiagnosticsPayload includes Self-Test Report, lastRender breakdown, and explicit flog status.
  const payload = appMod.buildDiagnosticsPayload();
  assert.match(payload, /--- Automated Self-Test Report ---/);
  assert.match(payload, /Self-test summary: 7\/7 checks passed/);
  assert.match(payload, /Last render: .* \[ok\] \(snap .*, init .*, 40 slices .*, panel .*, sleep .*, memMin /);
  assert.match(payload, /--- Persistent Flash Log \(flog0\/flog1\) ---/);
  assert.equal(payload.includes("(not fetched yet)"), false, "flog status must be explicitly populated");
  appMod.appState.transport = null;
});

test("Sliced .boot0 renders clear unboxed background pixels to White (1) on idle and sleep screens", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(2),
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    boot0Code: POLYFILL_CODE,
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    firmwareVersion: "2v29",
    useFakeTimers: true,
    autoStart: false,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  mock.sandbox.FUGU.start();
  await mock.advanceTimeAsync(2000);

  const idleRenders = mock.log.renders;
  assert.ok(idleRenders.length >= 1, "Idle render must have completed");
  const idleRender = idleRenders[idleRenders.length - 1];
  assert.equal(idleRender.sliceOps.length, 40, "Polyfill must render 40 12-row slices");
  assert.ok(idleRender.framebuffer instanceof Uint8Array);
  // Check top-left corner margin (0, 0) and QR caption area (x=780, y=450) are White (1), not Black (0).
  assert.equal(idleRender.framebuffer[0], 1, "Top-left unboxed background on sliced idle must be White (1)");
  assert.equal(idleRender.framebuffer[450 * 800 + 780], 1, "QR caption margin on sliced idle must be White (1)");

  // Render sleep screen (entirely unboxed background with black text).
  const transport = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2500 });
  await transport.rpc("set_pose", { screen: "sleep" });
  await mock.advanceTimeAsync(2000);
  const sleepRender = mock.log.renders[mock.log.renders.length - 1];
  assert.equal(sleepRender.sliceOps.length, 40);
  assert.equal(sleepRender.framebuffer[0], 1, "Top-left unboxed background on sliced sleep must be White (1)");
  assert.equal(sleepRender.framebuffer[479 * 800 + 799], 1, "Bottom-right unboxed background on sliced sleep must be White (1)");
});

test("startLedAnim('off') turns LEDs off, wr() enforces sequential offsets, fin_porthole preserves valid photo on error, and ephemeral wr_start respects MAX_ENTRIES and active renders", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(2),
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    boot0Code: POLYFILL_CODE,
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    firmwareVersion: "2v29",
    useFakeTimers: true,
    autoStart: false,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  mock.sandbox.FUGU.start();
  await mock.advanceTimeAsync(2000);

  // 1. startLedAnim("off") turns LEDs off immediately instead of starting an ocean sweep.
  mock.sandbox.FUGU.fx("btn1", { duration: 1000 });
  assert.equal(mock.sandbox.FUGU._status().ledActive, true);
  mock.sandbox.FUGU.fx("off", { ms: 150 });
  assert.equal(mock.sandbox.FUGU._status().ledActive, false, "FUGU.fx('off') must turn LEDs off immediately");
  assert.equal(mock.sandbox.Badge.ledOn, false);

  const transport = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2500, ackTimeoutMs: 1000 });

  // 2. Seed photo #1 in slot 0 and verify fin_porthole without wr_start does NOT erase p_0.img.
  const imgA = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(2);
  const up1 = await transport.uploadGuestbookEntry({ name: "Alice", note: "Hi", indices: imgA });
  assert.equal(up1.ok, true);
  await mock.advanceTimeAsync(2000);
  const p0Content = mock.files.get("p_0.img");
  assert.ok(p0Content && p0Content.length === PORTHOLE_BYTES);
  // Point head back to 0 to simulate worst-case fallback when up is null.
  const gbTmp = mock.getGuestbook();
  gbTmp.head = 0;
  mock.storage.writeJSON("guestbook.json", gbTmp);
  await assert.rejects(() => transport.rpc("fin_porthole", { name: "Bad", note: "NoUp" }), /invalid porthole payload/);
  assert.equal(mock.files.get("p_0.img"), p0Content, "fin_porthole with up===null must not erase existing p_0.img");

  // 3. Reused slot with 0 written bytes also preserves existing valid photo on fin_porthole failure.
  const startEdit = await transport.rpc("wr_start", { name: "porthole", size: PORTHOLE_BYTES, direct: 1, editNum: 1 });
  assert.equal(startEdit.ok, true);
  assert.equal(startEdit.slot, 0);
  await assert.rejects(() => transport.rpc("fin_porthole", { name: "Alice", note: "ZeroBytes", editNum: 1 }), /invalid porthole payload/);
  assert.equal(mock.files.get("p_0.img"), p0Content, "fin_porthole with reusedSlot and 0 bytes written must preserve p_0.img");

  // 4. wr() rejects out-of-sequence offsets with NAK:<offset>:seq.
  const startSeq = await transport.rpc("wr_start", { name: "porthole", size: PORTHOLE_BYTES, direct: 1 });
  assert.equal(startSeq.ok, true);
  const b64Chunk = Buffer.from(new Uint8Array(16).fill(1)).toString("base64");
  const outLines = [];
  mock.connection.on("data", (d) => outLines.push(String(d)));
  mock.sandbox.FUGU.wr(32, b64Chunk, 16);
  assert.ok(outLines.some((l) => l.includes("NAK:32:seq")), `Out-of-sequence wr(32) must NAK with :seq, got ${JSON.stringify(outLines)}`);
  await transport.rpc("wr_abort");

  // 5. Ephemeral wr_start at MAX_ENTRIES (100) rejects without aborting active render or dropping 100th entry.
  const gbFull = mock.getGuestbook();
  gbFull.archiveCount = 100 - gbFull.entries.length;
  mock.storage.writeJSON("guestbook.json", gbFull);
  // Start an active sliced render.
  mock.sandbox.FUGU.rpc({ id: 9001, op: "set_pose", screen: "idle", stage: 0 });
  for (let i = 0; i < 20 && mock.sandbox.FUGU._status().slicesDrawn < 2; i++) {
    await mock.advanceTimeAsync(2);
  }
  assert.equal(mock.sandbox.FUGU._status().renderBusy, true);
  await assert.rejects(
    () => transport.rpc("wr_start", { name: "porthole", size: PORTHOLE_BYTES, direct: 1, ephemeral: 1 }),
    /no_free_ephemeral_slot/
  );
  assert.equal(mock.sandbox.FUGU._status().renderBusy, true, "Rejected ephemeral wr_start must not abort active render");
  await mock.advanceTimeAsync(2000);
});

test("sendLedFx suppresses LED writes while transferBusy is active, and runConnectedSelfTest fails on null diagnostic probes", async (t) => {
  const written = [];
  const customConnection = {
    isOpen: () => true,
    write(data, cb) {
      written.push(String(data));
      if (cb) cb();
    },
    on() {},
    close() {},
  };
  const tr = createBadgeTransport({ customConnection, rpcTimeoutMs: 500, ackTimeoutMs: 500 });
  assert.equal(await tr.sendLedFx("btn1"), true);
  assert.equal(written.length, 1);

  // Trigger transferBusy via an in-flight uploadGuestbookEntry and check sendLedFx during it.
  let writeStartedResolve;
  const writeStarted = new Promise((r) => { writeStartedResolve = r; });
  let releaseWrite;
  const closeHandlers = [];
  const blockedConn = {
    isOpen: true,
    write(data, cb) {
      written.push(String(data));
      if (writeStartedResolve) {
        writeStartedResolve();
        writeStartedResolve = null;
      }
      releaseWrite = cb;
    },
    on(ev, fn) {
      if (ev === "close") closeHandlers.push(fn);
    },
    close() {
      this.isOpen = false;
      for (const fn of closeHandlers) fn();
    },
  };
  const tr2 = createBadgeTransport({ customConnection: blockedConn, rpcTimeoutMs: 500, ackTimeoutMs: 500 });
  const pendingUpload = tr2.uploadGuestbookEntry({ name: "Busy", note: "Test", indices: new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(1) }).catch(() => {});
  await writeStarted;
  const ledDuringBusy = await tr2.sendLedFx("new_match");
  assert.equal(ledDuringBusy, false, "sendLedFx must return false while transferBusy is true");
  if (releaseWrite) releaseWrite();
  await tr2.disconnect();
  await pendingUpload;

  // Verify runConnectedSelfTest fails Stages 3, 4, 6 on null diagnostics and still runs Stage 6 when Stage 5 wr_start probe throws.
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origWin = Object.getOwnPropertyDescriptor(globalThis, "window");
  const origSkip = globalThis.__FUGU_SKIP_AUTO_INIT__;
  const mkNode = () => ({
    textContent: "", innerHTML: "", value: "", hidden: false, disabled: false, dataset: {},
    classList: { toggle() {}, add() {}, remove() {} }, setAttribute() {}, addEventListener() {},
    appendChild() {}, replaceChildren() {}, querySelectorAll: () => [], focus() {},
    getContext: () => ({
      save() {}, restore() {}, translate() {}, scale() {}, drawImage() {}, clearRect() {}, fillRect() {},
      getImageData: () => ({ data: new Uint8ClampedArray(64) }), putImageData() {},
    }),
  });
  const elMap = new Map();
  globalThis.__FUGU_SKIP_AUTO_INIT__ = true;
  Object.defineProperty(globalThis, "window", { value: { location: { hash: "#install" }, addEventListener() {} }, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", {
    value: {
      title: "", body: mkNode(), querySelector: () => null, querySelectorAll: () => [],
      getElementById: (id) => { if (!elMap.has(id)) elMap.set(id, mkNode()); return elMap.get(id); },
      createElement: () => mkNode(), createTextNode: (s) => String(s),
    },
    configurable: true, writable: true,
  });
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Mozilla/5.0" }, configurable: true, writable: true });
  t.after(() => {
    globalThis.__FUGU_SKIP_AUTO_INIT__ = origSkip;
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc); else delete globalThis.document;
    if (origNav) Object.defineProperty(globalThis, "navigator", origNav); else delete globalThis.navigator;
    if (origWin) Object.defineProperty(globalThis, "window", origWin); else delete globalThis.window;
  });

  const appMod = await import(`../js/app.js?selftestNull=${Date.now()}`);
  let probeCount = 0;
  appMod.appState.diagBusy = false;
  appMod.appState.gbBusy = false;
  appMod.appState.installBusy = false;
  appMod.appState.guestbook = [];
  appMod.appState.guestbookCount = 0;
  appMod.appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "ble",
    async probeDeviceDiagnostics() {
      probeCount += 1;
      // Stage 1 succeeds, subsequent probes time out (null).
      if (probeCount === 1) {
        return { ok: true, fw: "2v29", board: "EPAPER_BADGE", mem: { free: 2000, total: 3000 }, free: 300000, files: [".bootcde", "fugu_sprites.bin"], status: { renderBusy: false } };
      }
      throw new Error("RPC timed out");
    },
    async rpc(op) {
      if (op === "wr_start") throw new Error("RPC timed out on wr_start");
      return { ok: true };
    },
    async sendLedFx() { return true; },
    async uploadGuestbookEntry() { return { ok: true }; },
    async fetchDeviceLog() { return { text: "", lines: [], logStatus: "empty" }; },
  };
  const res = await appMod.runConnectedSelfTest({ pollIntervalMs: 5, renderTimeoutMs: 25, ledSettleMs: 5 });
  assert.equal(res.ok, false);
  const byName = new Map(res.checks.map((c) => [c.name, c.status]));
  assert.equal(byName.get("Stage 3: LED & Input Cues"), "FAIL");
  assert.equal(byName.get("Stage 4: Live E-Ink Render"), "FAIL");
  assert.equal(byName.get("Stage 5: Ephemeral Guestbook"), "FAIL");
  assert.equal(byName.get("Stage 7: Leak & Flash Log Check"), "FAIL", "Stage 7 must still run after Stage 5 wr_start error and fail on null probe");
  appMod.appState.transport = null;
});

test("Shake puff LED animation is preserved during render, Stage 5 fails on lastRender.ok=false, and photo entry edit unchecks gb-keep-photo on sticker/snap/upload", async (t) => {
  // 1. startShakePoll() sets ledHoldUntil so pumpRender() does not overwrite "puff" LEDs with "render".
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: true,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  await mock.flushMicrotasks();
  mock.setRenderDelayMs(100);
  mock.setAccel([2.2, 0, 0]);
  await mock.advanceTimeAsync(260);
  assert.equal(mock.getState().shakeCount, 1);
  assert.equal(mock.sandbox.Badge.ledOn, true, "Shake must start puff LED animation");
  await mock.advanceTimeAsync(500);
  assert.equal(mock.sandbox.FUGU._status().renderBusy, false, "Fast puff render should finish before 4000ms puff LED animation ends");
  assert.equal(mock.sandbox.Badge.ledOn, true, "Puff LED animation must not be clobbered by render LEDs or turned off on render_done");
  await mock.advanceTimeAsync(3600);
  assert.equal(mock.sandbox.Badge.ledOn, false, "Puff LED animation must turn off once 4000ms duration elapses");

  // 2. Host DOM setup for Stage 5 lastRender.ok=false and gb-keep-photo invalidation tests.
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origWin = Object.getOwnPropertyDescriptor(globalThis, "window");
  const origUrl = Object.getOwnPropertyDescriptor(globalThis, "URL");
  const origImg = Object.getOwnPropertyDescriptor(globalThis, "Image");
  const origSkip = globalThis.__FUGU_SKIP_AUTO_INIT__;

  const mkNode = (tag = "DIV") => ({
    tagName: tag,
    textContent: "",
    innerHTML: "",
    value: "",
    hidden: false,
    disabled: false,
    checked: false,
    dataset: {},
    attrs: {},
    style: {},
    listeners: new Map(),
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute(k, v) { this.attrs[k] = v; },
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, []);
      this.listeners.get(ev).push(fn);
    },
    async emit(ev, arg) {
      for (const fn of this.listeners.get(ev) || []) await fn(arg);
    },
    appendChild() {},
    replaceChildren() {},
    querySelectorAll: () => [],
    focus() {},
    getContext: () => new Proxy({}, {
      get(_target, prop) {
        if (prop === "getImageData" || prop === "createImageData") {
          return (w = PORTHOLE_SIZE, h = PORTHOLE_SIZE) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h });
        }
        if (prop === "createLinearGradient" || prop === "createRadialGradient") {
          return () => ({ addColorStop() {} });
        }
        return () => {};
      },
    }),
  });
  const elMap = new Map();
  globalThis.__FUGU_SKIP_AUTO_INIT__ = true;
  Object.defineProperty(globalThis, "window", { value: { location: { hash: "#guestbook" }, addEventListener() {} }, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", {
    value: {
      title: "",
      body: mkNode("BODY"),
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: (id) => {
        if (!elMap.has(id)) elMap.set(id, mkNode());
        return elMap.get(id);
      },
      createElement: (tag) => mkNode(tag),
      createTextNode: (s) => String(s),
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Mozilla/5.0" }, configurable: true, writable: true });
  Object.defineProperty(globalThis, "URL", {
    value: { createObjectURL: () => "blob:test-photo", revokeObjectURL() {} },
    configurable: true,
    writable: true,
  });
  class FakeImage {
    constructor() {
      this.width = 64;
      this.height = 64;
      this.onload = null;
    }
    set src(_v) {
      if (this.onload) queueMicrotask(() => this.onload());
    }
  }
  Object.defineProperty(globalThis, "Image", { value: FakeImage, configurable: true, writable: true });
  t.after(() => {
    globalThis.__FUGU_SKIP_AUTO_INIT__ = origSkip;
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc); else delete globalThis.document;
    if (origNav) Object.defineProperty(globalThis, "navigator", origNav); else delete globalThis.navigator;
    if (origWin) Object.defineProperty(globalThis, "window", origWin); else delete globalThis.window;
    if (origUrl) Object.defineProperty(globalThis, "URL", origUrl); else delete globalThis.URL;
    if (origImg) Object.defineProperty(globalThis, "Image", origImg); else delete globalThis.Image;
  });

  const appMod = await import(`../js/app.js?wave2Fixes=${Date.now()}`);
  appMod.wireEvents();

  // Stage 5 must FAIL when lastRender.ok === false even if renderBusy is false.
  let probeCall = 0;
  appMod.appState.diagBusy = false;
  appMod.appState.gbBusy = false;
  appMod.appState.installBusy = false;
  appMod.appState.guestbook = [];
  appMod.appState.guestbookCount = 0;
  appMod.appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "ble",
    async probeDeviceDiagnostics() {
      probeCall += 1;
      if (probeCall === 1) {
        return { ok: true, hasFugu: true, fw: "2v29", board: "EPAPER_BADGE", mem: { free: 2000, total: 3000 }, free: 300000, files: [".bootcde", "fugu_sprites.bin"], status: { renderBusy: false, ledActive: false } };
      }
      if (probeCall === 2) {
        return { ok: true, status: { ledActive: true } };
      }
      if (probeCall === 3) {
        return { ok: true, status: { renderBusy: false, lastRender: { screen: "idle", totalMs: 500, ok: true } } };
      }
      if (probeCall === 4) {
        return { ok: true, status: { renderBusy: false, lastRender: { screen: "pair", totalMs: 200, ok: false } } };
      }
      return { ok: true, mem: { free: 2000, total: 3000 }, free: 300000, errFlags: [], status: { renderBusy: false, lastFault: null } };
    },
    async rpc(op) {
      if (op === "wr_start") return { ok: true, slot: 0 };
      if (op === "del_guest") return { ok: true, guestbook: [], guestbookCount: 0, totalVisitors: 0 };
      return { ok: true };
    },
    async sendLedFx() { return true; },
    async uploadGuestbookEntry() {
      return { ok: true, num: 1, slot: 0, guestbook: [{ num: 1, name: "__SELFTEST__", note: "Auto test", slot: 0 }] };
    },
    async fetchDeviceLog() { return { text: "", lines: [], logStatus: "empty" }; },
  };
  const stRes = await appMod.runConnectedSelfTest({ pollIntervalMs: 5, renderTimeoutMs: 50, ledSettleMs: 5 });
  const stage5 = stRes.checks.find((c) => c.name === "Stage 5: Ephemeral Guestbook");
  assert.equal(stage5?.status, "FAIL", "Stage 5 must FAIL when lastRender.ok === false");

  // 3. Editing a photo entry and switching to Sticker / snapping / uploading unchecks #gb-keep-photo.
  const uploads = [];
  appMod.appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "ble",
    async uploadGuestbookEntry(opts) {
      uploads.push(opts);
      return {
        ok: true,
        num: opts.editNum || 5,
        slot: opts.sticker ? null : 0,
        sticker: opts.sticker || null,
        guestbook: [{ num: 5, name: opts.name, note: opts.note, slot: opts.sticker ? null : 0, sticker: opts.sticker || null }],
        guestbookCount: 1,
        totalVisitors: 5,
      };
    },
  };
  const photoEntry = { num: 5, name: "Coral", note: "Original note", slot: 2, sticker: null };
  appMod.appState.photoCaptured = false;
  appMod.appState.latestIndices = null;
  appMod.loginGuestbookEntry(photoEntry);
  assert.equal(elMap.get("gb-keep-photo").checked, true);

  // Switch to Sticker mode -> unchecks #gb-keep-photo and submits sticker instead of keepPhoto.
  appMod.appState.selectedSticker = "starfish";
  appMod.setPortraitMode("sticker");
  assert.equal(elMap.get("gb-keep-photo").checked, false);
  await appMod.handleGuestbookSubmit();
  assert.equal(uploads.at(-1).keepPhoto, false);
  assert.equal(uploads.at(-1).sticker, "starfish");

  // Re-login photo entry, snap a live camera photo -> unchecks #gb-keep-photo and submits new photo.
  appMod.appState.photoCaptured = false;
  appMod.loginGuestbookEntry(photoEntry);
  assert.equal(elMap.get("gb-keep-photo").checked, true);
  appMod.appState.cameraStream = { getTracks: () => [] };
  const vid = elMap.get("gb-video");
  vid.videoWidth = 640;
  vid.videoHeight = 480;
  await elMap.get("btn-snap-selfie").emit("click");
  assert.equal(elMap.get("gb-keep-photo").checked, false);
  await appMod.handleGuestbookSubmit();
  assert.equal(uploads.at(-1).keepPhoto, false);
  assert.equal(uploads.at(-1).sticker, null);
  appMod.appState.cameraStream = null;

  // Re-login photo entry, upload a photo file -> unchecks #gb-keep-photo and submits uploaded photo.
  appMod.appState.photoCaptured = false;
  appMod.loginGuestbookEntry(photoEntry);
  assert.equal(elMap.get("gb-keep-photo").checked, true);
  await elMap.get("gb-file-input").emit("change", { target: { files: [{ name: "selfie.png" }] } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(elMap.get("gb-keep-photo").checked, false);
  await appMod.handleGuestbookSubmit();
  assert.equal(uploads.at(-1).keepPhoto, false);
  assert.equal(uploads.at(-1).sticker, null);
  appMod.appState.transport = null;
});

test("OOM & speed regressions: flat 1-Promise slice loop (<= 10 total Promises), C-decoded LUT2X_B64, zero-copy FlashString, integer render_done, del_guest compaction, & reboot fast-fail", async (t) => {
  // 1. Inlined LUT2X base64 decodes bit-for-bit identically to the 256-entry bit-shift reference LUT.
  const b64Match = BOOT_CODE.match(/atob\("([A-Za-z0-9+/=]{500,})"\)/);
  assert.ok(b64Match, "Expected LUT2X base64 string inside makeLut2x() in badge/fugu_badge_app.js");
  const rawLutBytes = Buffer.from(b64Match[1], "base64");
  assert.equal(rawLutBytes.length, 512);
  const decodedLut = new Uint16Array(rawLutBytes.buffer, rawLutBytes.byteOffset, 256);
  for (let lb = 0; lb < 256; lb++) {
    const lp0 = (lb >> 6) & 3, lp1 = (lb >> 4) & 3, lp2 = (lb >> 2) & 3, lp3 = lb & 3;
    const expected = ((lp0 << 6) | (lp0 << 4) | (lp1 << 2) | lp1) | (((lp2 << 6) | (lp2 << 4) | (lp3 << 2) | lp3) << 8);
    assert.equal(decodedLut[lb], expected, `LUT2X_B64 mismatch at index ${lb}`);
  }

  // 2. .boot0 showRendering uses a single flat setTimeout loop (1 Promise across all 20 slices, <= 10 total).
  let promiseCount = 0;
  const RealPromise = Promise;
  function CountingPromise(executor) {
    promiseCount += 1;
    return new RealPromise(executor);
  }
  CountingPromise.resolve = (v) => RealPromise.resolve(v);
  CountingPromise.reject = (e) => RealPromise.reject(e);
  CountingPromise.all = (a) => RealPromise.all(a);

  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    boot0Code: POLYFILL_CODE,
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    firmwareVersion: "2v29",
    useFakeTimers: true,
    autoStart: false,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());

  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(2),
    }))
  );
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  const phIdx = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(3);
  mock.storage.write("p_0.img", packEPAPER4WithHeader(PORTHOLE_SIZE, PORTHOLE_SIZE, phIdx));
  mock.storage.writeJSON("guestbook.json", {
    totalVisitors: 1,
    head: 1,
    entries: [{ num: 1, name: "Ada", note: "Zero copy", slot: 0, sticker: null }],
  });

  // Track E.toUint8Array calls on photo strips (must stay <= 600B max; 6-row 352px strip is 528B).
  const photoUint8Copies = [];
  const origToU8 = mock.sandbox.E.toUint8Array;
  mock.sandbox.E.toUint8Array = (s) => {
    if (typeof s === "string" && s.length > 600) photoUint8Copies.push(s.length);
    return origToU8(s);
  };

  // Re-evaluate .boot0 in a Promise-counting wrapper so showRendering Promise allocations are measured directly.
  const polySandbox = { ...mock.sandbox, Promise: CountingPromise };
  polySandbox.global = polySandbox;
  polySandbox.Badge = undefined;
  const polyKeys = Object.keys(polySandbox);
  new Function(...polyKeys, POLYFILL_CODE)(...polyKeys.map((k) => polySandbox[k]));
  mock.sandbox.Badge = polySandbox.Badge;

  promiseCount = 0;
  let renderedSlices = 0;
  let promisesAfterFirstSlice = 0;
  const pRender = mock.sandbox.Badge.showRendering((g) => {
    renderedSlices += 1;
    if (renderedSlices === 1) promisesAfterFirstSlice = promiseCount;
    g.setColor(0).fillRect(0, 0, 10, 10);
  });
  await mock.advanceTimeAsync(2000);
  await pRender;
  const promisesDuringRemaining19SlicesAndFinish = promiseCount - promisesAfterFirstSlice;
  assert.equal(renderedSlices, 40);
  assert.ok(promiseCount <= 10, `Expected <= 10 total Promise constructions across full render, got ${promiseCount}`);
  assert.ok(promisesDuringRemaining19SlicesAndFinish <= 2, `Expected <= 2 Promises after slice 1 (epdUpdate + epdSleep only, 0 per slice), got ${promisesDuringRemaining19SlicesAndFinish}`);

  // 2b. Verify drawQR early-exit performs zero drawing calls when outside slice [SY1, SY2).
  let qrRectCalls = 0;
  let qrRectCallsOutside = 0;
  let curSliceIdx = -1;
  mock.sandbox.FUGU.enqueueRender({ screen: "idle", stage: 0 });
  const origCreateBuf = mock.sandbox.Graphics.createArrayBuffer;
  mock.sandbox.Graphics.createArrayBuffer = (w, h, bpp) => {
    const g = origCreateBuf(w, h, bpp);
    const fr = g.fillRect;
    const so = g.setOffset;
    g.setOffset = (ox, oy) => {
      curSliceIdx = Math.round(-oy / 24);
      return so(ox, oy);
    };
    g.fillRect = (x1, y1, x2, y2) => {
      if (y1 >= 352 && x1 >= 386 && x1 <= 490) {
        qrRectCalls += 1;
        if (curSliceIdx >= 0 && (curSliceIdx + 1) * 24 <= 352) qrRectCallsOutside += 1;
      }
      return fr(x1, y1, x2, y2);
    };
    return g;
  };
  await mock.advanceTimeAsync(2000);
  mock.sandbox.Graphics.createArrayBuffer = origCreateBuf;
  assert.equal(qrRectCallsOutside, 0, "drawQR must emit 0 fillRect calls in non-intersecting slices");
  assert.ok(qrRectCalls > 0 && qrRectCalls < 400, `Expected bounded QR rects only in intersecting slices, got ${qrRectCalls}`);

  // 3. Full idle render converts <= 528B strips via E.toUint8Array (<= 600B max) & logs integer render_done.
  mock.sandbox.FUGU.start();
  await mock.advanceTimeAsync(2000);
  assert.equal(photoUint8Copies.length, 0, `Expected 0 E.toUint8Array copies >600B on photo strips, got ${JSON.stringify(photoUint8Copies)}`);
  const transport = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2500 });
  const devLog = await transport.fetchDeviceLog();
  const renderDoneEntry = devLog.entries.filter((e) => e && e.tag === "render_done").pop();
  assert.ok(renderDoneEntry && typeof renderDoneEntry.info === "string");
  assert.equal(/\.\d+ms/.test(renderDoneEntry.info), false, `render_done info must use integer ms, got "${renderDoneEntry.info}"`);
  assert.ok(renderDoneEntry.info.length <= 48, `render_done info must fit in 48 chars, got ${renderDoneEntry.info.length}`);

  // 4. del_guest({ restoreTotal: 1, skipRender: 1 }) compacts NOR flash and restores S.getFree().
  const freeBeforeUpload = mock.storage.getFree();
  const up2 = await transport.uploadGuestbookEntry({
    name: "__SELFTEST__",
    note: "Compact test",
    indices: new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(1),
    ephemeral: true,
  });
  assert.equal(up2.ok, true);
  await mock.advanceTimeAsync(2000);
  assert.ok(mock.storage.getFree() <= freeBeforeUpload - 30980);
  const compactsBefore = mock.log.storageCompacts;
  await transport.rpc("del_guest", { num: up2.num, restoreTotal: 1, skipRender: 1 });
  assert.ok(mock.log.storageCompacts > compactsBefore, "del_guest with restoreTotal must call Storage.compact()");
  assert.ok(mock.storage.getFree() >= freeBeforeUpload - 1024, `Expected flash free restored near ${freeBeforeUpload}, got ${mock.storage.getFree()}`);

  // 5. runConnectedSelfTest fails fast when badge reboots mid-render (hasFugu === false or renderCount resets).
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origWin = Object.getOwnPropertyDescriptor(globalThis, "window");
  const origSkip = globalThis.__FUGU_SKIP_AUTO_INIT__;
  const mkNode = () => ({
    textContent: "", innerHTML: "", value: "", hidden: false, disabled: false, dataset: {},
    classList: { toggle() {}, add() {}, remove() {} }, setAttribute() {}, addEventListener() {},
    appendChild() {}, replaceChildren() {}, querySelectorAll: () => [], focus() {},
    getContext: () => ({ save() {}, restore() {}, translate() {}, scale() {}, drawImage() {}, clearRect() {}, fillRect() {}, getImageData: () => ({ data: new Uint8ClampedArray(64) }), putImageData() {} }),
  });
  const elMap = new Map();
  globalThis.__FUGU_SKIP_AUTO_INIT__ = true;
  Object.defineProperty(globalThis, "window", { value: { location: { hash: "#install" }, addEventListener() {} }, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", {
    value: {
      title: "", body: mkNode(), querySelector: () => null, querySelectorAll: () => [],
      getElementById: (id) => { if (!elMap.has(id)) elMap.set(id, mkNode()); return elMap.get(id); },
      createElement: () => mkNode(), createTextNode: (s) => String(s),
    },
    configurable: true, writable: true,
  });
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Mozilla/5.0" }, configurable: true, writable: true });
  t.after(() => {
    globalThis.__FUGU_SKIP_AUTO_INIT__ = origSkip;
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc); else delete globalThis.document;
    if (origNav) Object.defineProperty(globalThis, "navigator", origNav); else delete globalThis.navigator;
    if (origWin) Object.defineProperty(globalThis, "window", origWin); else delete globalThis.window;
  });
  const appMod = await import(`../js/app.js?rebootFastFail=${Date.now()}`);
  let pCall = 0;
  appMod.appState.diagBusy = false;
  appMod.appState.gbBusy = false;
  appMod.appState.installBusy = false;
  appMod.appState.guestbook = [];
  appMod.appState.guestbookCount = 0;
  appMod.appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "serial",
    async probeDeviceDiagnostics() {
      pCall += 1;
      if (pCall === 1) {
        return { ok: true, hasFugu: true, fw: "2v29", board: "ESP32C3_IDF4", mem: { free: 2500, total: 3928 }, free: 300000, files: [".boot0", ".bootcde", "fugu_sprites.bin"], status: { renderBusy: false, renderCount: 2, ledActive: false } };
      }
      if (pCall === 2) {
        return { ok: true, hasFugu: true, status: { ledActive: true, renderCount: 2 } };
      }
      if (pCall === 3) {
        // Simulate mid-render reboot: renderCount dropped to 0!
        return { ok: true, hasFugu: true, status: { renderBusy: false, renderCount: 0 } };
      }
      return { ok: true, hasFugu: true, mem: { free: 2500, total: 3928 }, free: 300000, errFlags: [], status: { renderBusy: false, renderCount: 1, lastFault: null } };
    },
    async rpc() { return { ok: true }; },
    async sendLedFx() { return true; },
    async uploadGuestbookEntry() { return { ok: true, num: 1, guestbook: [{ num: 1, name: "__SELFTEST__" }] }; },
    async fetchDeviceLog() { return { text: "", lines: [], logStatus: "empty" }; },
  };
  const stRes = await appMod.runConnectedSelfTest({ pollIntervalMs: 10, renderTimeoutMs: 5000, ledSettleMs: 5 });
  const stage4 = stRes.checks.find((c) => c.name === "Stage 4: Live E-Ink Render");
  assert.equal(stage4?.status, "FAIL");
  assert.match(stage4?.detail || "", /rebooted unexpectedly/i);
  appMod.appState.transport = null;
});

test("Regression: setUploadLeds reuses ledTimer during upload & checkReboot catches Stage 4 reboot when poll 1 times out at rc=1", async (t) => {
  // 1. setUploadLeds reuses ledTimer across consecutive upload progress updates without clearing/reallocating.
  const mock = createMockBadgeRuntime({
    bootCode: null,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: false,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  const ledCapIds = new Set();
  let ledCapTimeouts = 0;
  let ledCapClears = 0;
  const origST = mock.sandbox.setTimeout;
  const origCT = mock.sandbox.clearTimeout;
  mock.sandbox.setTimeout = (fn, ms) => {
    const id = origST(fn, ms);
    if (ms === 60000) {
      ledCapTimeouts += 1;
      ledCapIds.add(id);
    }
    return id;
  };
  mock.sandbox.clearTimeout = (id) => {
    if (ledCapIds.has(id)) ledCapClears += 1;
    return origCT(id);
  };
  mock.storage.write(".bootcde", BOOT_CODE);
  await mock.connection.write('\x10eval(require("Storage").read(".bootcde"));\n');
  const transport = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2500 });
  await transport.rpc("wr_start", { name: "porthole", size: 30980, direct: 1 });
  assert.equal(ledCapTimeouts, 1, "wr_start should arm ledTimer once");
  assert.equal(ledCapClears, 0, "wr_start should not clear a non-existent ledTimer");
  const chunk = Buffer.alloc(384, 2).toString("base64");
  await transport.rawWrite(`\x10FUGU.wr(0,"${chunk}",384)\n`);
  await transport.rawWrite(`\x10FUGU.wr(768,"${chunk}",384)\n`);
  await mock.flushMicrotasks();
  assert.equal(ledCapTimeouts, 1, "subsequent setUploadLeds calls must reuse existing ledTimer");
  assert.equal(ledCapClears, 0, "subsequent setUploadLeds calls must not clear ledTimer");

  // 2. Stage 4 catches mid-render reboot when d1.renderCount === 1, poll 1 returns null, and post-reboot renderCount === 1.
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origWin = Object.getOwnPropertyDescriptor(globalThis, "window");
  const origSkip = globalThis.__FUGU_SKIP_AUTO_INIT__;
  const mkNode = () => ({
    textContent: "", innerHTML: "", value: "", hidden: false, disabled: false, dataset: {},
    classList: { toggle() {}, add() {}, remove() {} }, setAttribute() {}, addEventListener() {},
    appendChild() {}, replaceChildren() {}, querySelectorAll: () => [], focus() {},
    getContext: () => ({ save() {}, restore() {}, translate() {}, scale() {}, drawImage() {}, clearRect() {}, fillRect() {}, getImageData: () => ({ data: new Uint8ClampedArray(64) }), putImageData() {} }),
  });
  const elMap = new Map();
  globalThis.__FUGU_SKIP_AUTO_INIT__ = true;
  Object.defineProperty(globalThis, "window", { value: { location: { hash: "#install" }, addEventListener() {} }, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", {
    value: {
      title: "", body: mkNode(), querySelector: () => null, querySelectorAll: () => [],
      getElementById: (id) => { if (!elMap.has(id)) elMap.set(id, mkNode()); return elMap.get(id); },
      createElement: () => mkNode(), createTextNode: (s) => String(s),
    },
    configurable: true, writable: true,
  });
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Mozilla/5.0" }, configurable: true, writable: true });
  t.after(() => {
    globalThis.__FUGU_SKIP_AUTO_INIT__ = origSkip;
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc); else delete globalThis.document;
    if (origNav) Object.defineProperty(globalThis, "navigator", origNav); else delete globalThis.navigator;
    if (origWin) Object.defineProperty(globalThis, "window", origWin); else delete globalThis.window;
  });

  const appMod = await import(`../js/app.js?rebootRc1=${Date.now()}`);
  let pCall = 0;
  appMod.appState.diagBusy = false;
  appMod.appState.gbBusy = false;
  appMod.appState.installBusy = false;
  appMod.appState.guestbook = [];
  appMod.appState.guestbookCount = 0;
  appMod.appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "serial",
    async probeDeviceDiagnostics() {
      pCall += 1;
      if (pCall === 1) {
        return { ok: true, hasFugu: true, fw: "2v30", board: "ESP32S3", mem: { free: 2500, total: 3928 }, free: 300000, files: [".boot0", ".bootcde", "fugu_sprites.bin"], status: { renderBusy: false, renderCount: 1, ledActive: false } };
      }
      if (pCall === 2) {
        return { ok: true, hasFugu: true, status: { ledActive: true, renderCount: 1 } };
      }
      if (pCall === 3) {
        // Poll 1 times out during reboot.
        return null;
      }
      if (pCall === 4) {
        // Post-reboot boot render completes with renderCount === 1.
        return { ok: true, hasFugu: true, status: { renderBusy: false, renderCount: 1, lastRender: { screen: "idle", totalMs: 400, ok: true } } };
      }
      return { ok: true, hasFugu: true, mem: { free: 2500, total: 3928 }, free: 300000, errFlags: [], status: { renderBusy: false, renderCount: 1, lastFault: null } };
    },
    async rpc() { return { ok: true }; },
    async sendLedFx() { return true; },
    async uploadGuestbookEntry() { return { ok: true, num: 1, guestbook: [{ num: 1, name: "__SELFTEST__" }] }; },
    async fetchDeviceLog() { return { text: "", lines: [], logStatus: "empty" }; },
  };
  const stRes = await appMod.runConnectedSelfTest({ pollIntervalMs: 10, renderTimeoutMs: 5000, ledSettleMs: 5 });
  const stage4 = stRes.checks.find((c) => c.name === "Stage 4: Live E-Ink Render");
  assert.equal(stage4?.status, "FAIL");
  assert.match(stage4?.detail || "", /rebooted unexpectedly/i);
  appMod.appState.transport = null;
});

test("Compact probeDeviceDiagnostics (<= 96B) + FUGU.d fallback + Ctrl-C retry, and compact rpc('ping') (<= 110B) + NO_FUGU translation", async (t) => {
  // 1. Loaded FUGU.d fast path emits <= 96B command and returns full diagnostics without fallback.
  const fuguMock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    boot0Code: POLYFILL_CODE,
    noEchoNoise: true,
  });
  t.after(() => fuguMock.destroy());
  const fuguWrites = [];
  const fuguConn = {
    isOpen: true,
    on: (ev, fn) => fuguMock.connection.on(ev, fn),
    close: () => fuguMock.connection.close(),
    write(data, cb) {
      fuguWrites.push(String(data));
      return fuguMock.connection.write(data, cb);
    },
  };
  const fuguTx = createBadgeTransport({ customConnection: fuguConn, rpcTimeoutMs: 2000 });
  const fastDiag = await fuguTx.probeDeviceDiagnostics();
  assert.equal(fastDiag.ok, true);
  assert.equal(fastDiag.hasFugu, true);
  assert.equal(fuguWrites.length, 1, "FUGU.d fast path must finish in 1 wire command");
  assert.ok(
    Buffer.byteLength(fuguWrites[0], "utf8") <= 96,
    `Expected <= 96B probe command, got ${Buffer.byteLength(fuguWrites[0], "utf8")}`
  );

  // Compact rpc("ping") wire command is <= 110B.
  const pingWritesBefore = fuguWrites.length;
  const pingRes = await fuguTx.rpc("ping");
  assert.equal(pingRes.ok, true);
  const pingWire = fuguWrites[pingWritesBefore];
  assert.ok(
    Buffer.byteLength(pingWire, "utf8") <= 110,
    `Expected <= 110B rpc('ping') command, got ${Buffer.byteLength(pingWire, "utf8")}`
  );

  // 2. Absent FUGU falls back cleanly to full diagnostics and translates NO_FUGU error on rpc().
  const blankMock = createMockBadgeRuntime({
    bootCode: null,
    firmwareVersion: "2v29",
    omitNativeBadge: true,
    boardName: "ESP32C3_IDF4",
    noEchoNoise: true,
  });
  t.after(() => blankMock.destroy());
  const blankWrites = [];
  let dropNext = true;
  const blankConn = {
    isOpen: true,
    on: (ev, fn) => blankMock.connection.on(ev, fn),
    close: () => blankMock.connection.close(),
    write(data, cb) {
      const s = String(data);
      blankWrites.push(s);
      if (dropNext && s.includes("FUGU.d")) {
        dropNext = false;
        if (cb) cb();
        return Promise.resolve();
      }
      return blankMock.connection.write(data, cb);
    },
  };
  const blankTx = createBadgeTransport({ customConnection: blankConn, rpcTimeoutMs: 60 });
  const fallbackDiag = await blankTx.probeDeviceDiagnostics(60);
  assert.equal(fallbackDiag.ok, true);
  assert.equal(fallbackDiag.hasFugu, false);
  assert.equal(fallbackDiag.board, "ESP32C3_IDF4");
  assert.ok(blankWrites.includes("\x03\x10\n"), "Timeout retry must send Ctrl-C + newline (\\x03\\x10\\n)");

  await assert.rejects(
    () => blankTx.rpc("ping"),
    (err) => err && err.message === "Fugu app is not running on badge yet. Open Setup Badge and click Setup Badge."
  );
});

test("Firmware drawSpriteInt f=2 2-row batched blitting is pixel-exact across slices, pill() ratio-jumps in <= 3 calls, and render LED uses 220ms self-rescheduling timeout", async (t) => {
  // 1. startLedAnim("render") uses 220ms self-rescheduling setTimeout (zero setInterval) while non-render uses 60ms setInterval.
  const mock = createMockBadgeRuntime({
    bootCode: null,
    firmwareVersion: "2v29",
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    boot0Code: POLYFILL_CODE,
    useFakeTimers: true,
    autoStart: false,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());

  const intervals = [];
  const timeouts = [];
  const origSetI = mock.sandbox.setInterval;
  const origSetT = mock.sandbox.setTimeout;
  mock.sandbox.setInterval = (fn, ms) => {
    intervals.push(ms);
    return origSetI(fn, ms);
  };
  mock.sandbox.setTimeout = (fn, ms) => {
    timeouts.push(ms);
    return origSetT(fn, ms);
  };
  mock.storage.write(".bootcde", BOOT_CODE);
  await mock.connection.write('\x10eval(require("Storage").read(".bootcde"));\n');
  mock.sandbox.FUGU.fx("btn1", { duration: 300 });
  assert.equal(intervals.at(-1), 60);
  const intervalsBeforeRender = intervals.length;
  mock.sandbox.FUGU.fx("render", { duration: 1000 });
  assert.equal(intervals.length, intervalsBeforeRender, "Render LED animation must not use setInterval");
  assert.equal(timeouts.includes(220), true, "Render LED animation must schedule 220ms self-rescheduling setTimeout");
  mock.sandbox.FUGU.ledOff();

  // 2. pill() ratio jump fits long titles in <= 3 stringWidth calls and drawSpriteInt f=2 matches single-row reference pixel-for-pixel across slice boundaries.
  const sprite0Idx = new Uint8Array(SPRITE_SIZE * SPRITE_SIZE);
  for (let y = 0; y < SPRITE_SIZE; y++) {
    for (let x = 0; x < SPRITE_SIZE; x++) {
      sprite0Idx[y * SPRITE_SIZE + x] = (x + y * 3) & 3;
    }
  }
  const entries = Array.from({ length: 8 }, (_, k) => ({
    width: SPRITE_SIZE,
    height: SPRITE_SIZE,
    indices: k === 0 ? sprite0Idx : new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(2),
  }));
  mock.storage.write("fugu_sprites.bin", buildSpritesPack(entries));
  // Empty guestbook renders "FUGU REEF GUESTBOOK" pill (maxFs=30, w=368) and sprite 0 at (496, 56) f=2 across 24-row slices (56..232, crossing 72, 96, 120, ...).
  // Also test odd y boundary by shifting pair screen fugu or inspecting idle sprite 0 + guestbook banner.
  mock.storage.writeJSON("guestbook.json", {
    totalVisitors: 1,
    head: 1,
    entries: [{ num: 1, name: "LONGVISITOR1", note: "Long title test", slot: null, sticker: "happy-fugu", tttWins: 12, bestPearls: 20 }],
  });

  let pillMaxSwCalls = 0;
  let pillSawRatioJump = false;
  let curGSwCalls = 0;
  let inFirstBannerSlice = false;
  const origCreateBuf = mock.sandbox.Graphics.createArrayBuffer;
  mock.sandbox.Graphics.createArrayBuffer = (w, h, bpp) => {
    const g = origCreateBuf(w, h, bpp);
    const origSw = g.stringWidth;
    const origDrawStr = g.drawString;
    let sliceY = 0;
    const origSetOff = g.setOffset;
    g.setOffset = (ox, oy) => {
      sliceY = -oy;
      curGSwCalls = 0;
      inFirstBannerSlice = sliceY <= 364 && sliceY + h > 364;
      return origSetOff(ox, oy);
    };
    g.stringWidth = (txt) => {
      if (inFirstBannerSlice && String(txt).includes("LONGVISITOR1")) {
        curGSwCalls += 1;
        pillMaxSwCalls = Math.max(pillMaxSwCalls, curGSwCalls);
        pillSawRatioJump = true;
      }
      return origSw(txt);
    };
    g.drawString = (txt, x, y) => origDrawStr(txt, x, y);
    return g;
  };

  mock.sandbox.FUGU.enqueueRender({ screen: "idle", stage: 0 });
  await mock.advanceTimeAsync(2000);
  assert.equal(pillSawRatioJump, true, "pill() must measure long banner title");
  assert.ok(pillMaxSwCalls <= 3, `Expected <= 3 stringWidth calls in pill(), got ${pillMaxSwCalls}`);

  const render = mock.log.renders[mock.log.renders.length - 1];
  assert.equal(render.imageEntries.some((e) => e.height === 2 && e.width === 176), true, "Expected 2-row batched drawImage calls for f=2 sprite");
  // Verify every pixel of sprite 0 at (496, 56, f=2 -> 176x176) matches single-row 2x upscaling bit-for-bit across all 24-row slices.
  for (let sy = 0; sy < SPRITE_SIZE; sy++) {
    for (let sx = 0; sx < SPRITE_SIZE; sx++) {
      const expectedCol = sprite0Idx[sy * SPRITE_SIZE + sx];
      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const px = 496 + sx * 2 + dx;
          const py = 56 + sy * 2 + dy;
          assert.equal(
            render.framebuffer[py * 800 + px],
            expectedCol,
            `Pixel mismatch at (${px}, ${py}) for sprite (${sx}, ${sy})`
          );
        }
      }
    }
  }
});

test("runConnectedSelfTest waits for in-flight renderBusy in Stage 1 before baseline/set_pose and survives transient null probe in Stage 4", async (t) => {
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origWin = Object.getOwnPropertyDescriptor(globalThis, "window");
  const origSkip = globalThis.__FUGU_SKIP_AUTO_INIT__;
  const mkNode = () => ({
    textContent: "", innerHTML: "", value: "", hidden: false, disabled: false, dataset: {},
    classList: { toggle() {}, add() {}, remove() {} }, setAttribute() {}, addEventListener() {},
    appendChild() {}, replaceChildren() {}, querySelectorAll: () => [], focus() {},
    getContext: () => ({ save() {}, restore() {}, translate() {}, scale() {}, drawImage() {}, clearRect() {}, fillRect() {}, getImageData: () => ({ data: new Uint8ClampedArray(64) }), putImageData() {} }),
  });
  const elMap = new Map();
  globalThis.__FUGU_SKIP_AUTO_INIT__ = true;
  Object.defineProperty(globalThis, "window", { value: { location: { hash: "#install" }, addEventListener() {} }, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", {
    value: {
      title: "", body: mkNode(), querySelector: () => null, querySelectorAll: () => [],
      getElementById: (id) => { if (!elMap.has(id)) elMap.set(id, mkNode()); return elMap.get(id); },
      createElement: () => mkNode(), createTextNode: (s) => String(s),
    },
    configurable: true, writable: true,
  });
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Mozilla/5.0" }, configurable: true, writable: true });
  t.after(() => {
    globalThis.__FUGU_SKIP_AUTO_INIT__ = origSkip;
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc); else delete globalThis.document;
    if (origNav) Object.defineProperty(globalThis, "navigator", origNav); else delete globalThis.navigator;
    if (origWin) Object.defineProperty(globalThis, "window", origWin); else delete globalThis.window;
  });

  const appMod = await import(`../js/app.js?stage1WaitAndNull=${Date.now()}`);
  const events = [];
  let probeCall = 0;
  appMod.appState.diagBusy = false;
  appMod.appState.gbBusy = false;
  appMod.appState.installBusy = false;
  appMod.appState.guestbook = [];
  appMod.appState.guestbookCount = 0;
  appMod.appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "serial",
    async probeDeviceDiagnostics() {
      probeCall += 1;
      events.push(`probe:${probeCall}`);
      if (probeCall === 1) {
        // Post-install render still in progress with depressed memFree=825.
        return { ok: true, hasFugu: true, fw: "2v29", board: "ESP32C3_IDF4", mem: { free: 825, total: 3928 }, free: 300000, files: [".boot0", ".bootcde", "fugu_sprites.bin"], status: { renderBusy: true, renderCount: 1, ledActive: true } };
      }
      if (probeCall === 2) {
        // Initial render finished with idle memFree=2500.
        return { ok: true, hasFugu: true, fw: "2v29", board: "ESP32C3_IDF4", mem: { free: 2500, total: 3928 }, free: 300000, files: [".boot0", ".bootcde", "fugu_sprites.bin"], status: { renderBusy: false, renderCount: 1, ledActive: false } };
      }
      if (probeCall === 3) {
        // Stage 3 LED probe.
        return { ok: true, hasFugu: true, status: { ledActive: true, renderCount: 1 } };
      }
      if (probeCall === 4) {
        // Stage 4 poll 1: mid-render.
        return { ok: true, hasFugu: true, status: { renderBusy: true, renderCount: 2, curRender: { screen: "idle", slicesDone: 6, slicesTotal: 20, phase: "slices", elapsedMs: 1200, maxSliceMs: 180 } } };
      }
      if (probeCall === 5) {
        // Stage 4 poll 2: transient null probe must NOT fail Stage 4 or erase lastDiag4!
        return null;
      }
      if (probeCall === 6) {
        // Stage 4 poll 3: render finished!
        return { ok: true, hasFugu: true, status: { renderBusy: false, renderCount: 2, lastRender: { screen: "idle", totalMs: 2400, ok: true, snapMs: 20, initMs: 100, slices: 20, slicesMs: 1500, maxSliceMs: 180, spiMs: 200, updateMs: 700, sleepMs: 80, memMin: 1800 } } };
      }
      if (probeCall === 7) {
        // Stage 5 poll 1: guestbook render finished.
        return { ok: true, hasFugu: true, status: { renderBusy: false, renderCount: 3, lastRender: { screen: "idle", totalMs: 2200, ok: true } } };
      }
      // Stage 6 final idle probe.
      return { ok: true, hasFugu: true, mem: { free: 2480, total: 3928 }, free: 300000, errFlags: [], status: { renderBusy: false, renderCount: 3, lastFault: null } };
    },
    async rpc(op) {
      events.push(`rpc:${op}`);
      if (op === "wr_start") return { ok: true, slot: 0 };
      if (op === "del_guest") return { ok: true, guestbook: [], guestbookCount: 0, totalVisitors: 0 };
      return { ok: true };
    },
    async sendLedFx() { return true; },
    async uploadGuestbookEntry() {
      return { ok: true, num: 1, slot: 0, guestbook: [{ num: 1, name: "__SELFTEST__", note: "Auto test", slot: 0 }] };
    },
    async fetchDeviceLog() { return { text: "ok\n", lines: ["ok"], logStatus: "ok" }; },
  };

  const res = await appMod.runConnectedSelfTest({ pollIntervalMs: 5, renderTimeoutMs: 500, ledSettleMs: 5 });
  assert.equal(res.ok, true, `Expected 6/6 PASS, got:\n${res.report}`);
  assert.equal(res.passed, 6);
  const stage1 = res.checks.find((c) => c.name === "Stage 1: System & Flash Layout");
  assert.match(stage1?.detail || "", /memFree=2500/, "Stage 1 must wait for renderBusy=false before sampling baseMemFree");
  const idxProbe2 = events.indexOf("probe:2");
  const idxSetPose = events.indexOf("rpc:set_pose");
  assert.ok(idxProbe2 >= 0 && idxSetPose > idxProbe2, "Stage 1 must finish waiting on probe:2 before Stage 4 rpc:set_pose");
  const stage7 = res.checks.find((c) => c.name === "Stage 7: Leak & Flash Log Check");
  assert.match(stage7?.detail || "", /memDelta=-20 vars/, "Stage 7 memDelta must compare against idle post-render baseline (2500), not 825");
  appMod.appState.transport = null;
});

test("Fast flat-pointer Uint8Array strips (<=528B) for 352px FV photos & 1.5x pair sprites are bit-exact without >600B copies", async (t) => {
  const fuguSprite = new Uint8Array(SPRITE_SIZE * SPRITE_SIZE);
  for (let y = 0; y < SPRITE_SIZE; y++) {
    for (let x = 0; x < SPRITE_SIZE; x++) {
      fuguSprite[y * SPRITE_SIZE + x] = (x + y * 3) & 3;
    }
  }
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, (_, idx) => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: idx === 0 ? fuguSprite : new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(2),
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    boot0Code: POLYFILL_CODE,
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    firmwareVersion: "2v29",
    useFakeTimers: true,
    autoStart: false,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);

  const fvIdx = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE);
  for (let y = 0; y < PORTHOLE_SIZE; y++) {
    for (let x = 0; x < PORTHOLE_SIZE; x++) {
      fvIdx[y * PORTHOLE_SIZE + x] = ((x * 5 + y * 3) ^ (y >> 2)) & 3;
    }
  }
  const { rawBytes: fvBytes } = encodePortraitPayload(fvIdx);
  mock.storage.write("p_0.img", fvBytes);
  mock.storage.writeJSON("guestbook.json", {
    totalVisitors: 2,
    head: 1,
    entries: [
      { num: 2, name: "FvGuest", note: "Fast FV blit", slot: 0, sticker: null },
      { num: 1, name: "StGuest", note: "Sticker", slot: null, sticker: "starfish" },
    ],
  });

  const oversizedToU8 = [];
  const origToU8 = mock.sandbox.E.toUint8Array;
  mock.sandbox.E.toUint8Array = (src) => {
    if (typeof src === "string" && src.length > 600) oversizedToU8.push(src.length);
    return origToU8(src);
  };

  const photoBlits = [];
  const sprite15xBlits = [];
  const origCreateBuf = mock.sandbox.Graphics.createArrayBuffer;
  mock.sandbox.Graphics.createArrayBuffer = (w, h, bpp) => {
    const g = origCreateBuf(w, h, bpp);
    const origDrawImg = g.drawImage;
    g.drawImage = (img, x, y, opts) => {
      if (img && img.width === 352) {
        photoBlits.push({
          isString: typeof img.buffer === "string",
          isView: ArrayBuffer.isView(img.buffer),
          byteLen: img.buffer ? img.buffer.length : 0,
          height: img.height,
        });
      } else if (img && img.width === 132) {
        sprite15xBlits.push({
          isString: typeof img.buffer === "string",
          isView: ArrayBuffer.isView(img.buffer),
          byteLen: img.buffer ? img.buffer.length : 0,
          height: img.height,
        });
      }
      return origDrawImg(img, x, y, opts);
    };
    return g;
  };

  mock.sandbox.FUGU.enqueueRender({ screen: "idle", stage: 0, featuredNum: 2 });
  await mock.advanceTimeAsync(2500);
  await mock.flushMicrotasks();

  const idleRender = mock.log.renders[mock.log.renders.length - 1];
  for (let y = 0; y < PORTHOLE_SIZE; y += 3) {
    for (let x = 0; x < PORTHOLE_SIZE; x += 3) {
      assert.equal(
        idleRender.framebuffer[(8 + y) * 800 + (12 + x)],
        fvIdx[y * PORTHOLE_SIZE + x],
        `FV porthole pixel mismatch on idle at (${x},${y})`
      );
    }
  }

  photoBlits.length = 0;
  sprite15xBlits.length = 0;
  mock.sandbox.FUGU.enqueueRender({ screen: "pair", pairNums: [2, 1], fuguSlot: 0, qrTop: true, flipX: false });
  await mock.advanceTimeAsync(2500);
  await mock.flushMicrotasks();

  assert.equal(oversizedToU8.length, 0, `No >600B E.toUint8Array calls allowed, got ${JSON.stringify(oversizedToU8)}`);
  assert.ok(photoBlits.length >= 59, `Expected >=59 6-row strips for 352px FV photo, got ${photoBlits.length}`);
  assert.equal(photoBlits.every((b) => !b.isString && b.isView && b.byteLen <= 528 && b.height <= 6), true, "All 352px photo strips must be <=528B Uint8Array views of <=6 rows");
  assert.equal(sprite15xBlits.length, 132, `Expected 132 1-row strips for 1.5x pair Fugu, got ${sprite15xBlits.length}`);
  assert.equal(sprite15xBlits.every((b) => !b.isString && b.isView && b.byteLen === 33 && b.height === 1), true, "All 1.5x sprite strips must be 33B Uint8Array 1-row views");

  const pairRender = mock.log.renders[mock.log.renders.length - 1];
  for (let y = 0; y < PORTHOLE_SIZE; y += 3) {
    for (let x = 0; x < PORTHOLE_SIZE; x += 3) {
      const px = 16 + x;
      const py = 40 + y;
      // Exclude center 1.5x Fugu bounding box (336..467, 260..391) and center QR (350..448, 40..138).
      if (px >= 336 && py >= 260) continue;
      if (px >= 350 && py <= 138) continue;
      assert.equal(
        pairRender.framebuffer[py * 800 + px],
        fvIdx[y * PORTHOLE_SIZE + x],
        `FV porthole pixel mismatch on pair at (${x},${y})`
      );
    }
  }
});

test("Always-on render LEDs start immediately on enqueueRender, resume after short cues, span pendingJob, and respect off/60s cap", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(2),
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: false,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  mock.setRenderDelayMs(1000);
  mock.sandbox.FUGU.start();
  await mock.advanceTimeAsync(5200);
  assert.equal(mock.sandbox.Badge.ledOn, false);
  assert.equal(mock.sandbox.LED_EN.value, 0);

  // 1. LEDs turn on synchronously at t=0 for ANY screen (idle, pair, sleep, ambient) before epdInit finishes.
  for (const job of [
    { screen: "idle", stage: 1 },
    { screen: "pair" },
    { screen: "sleep" },
  ]) {
    mock.sandbox.FUGU.enqueueRender(job);
    assert.equal(mock.sandbox.FUGU._status().ledActive, true, `${job.screen} enqueueRender must set ledActive immediately`);
    assert.equal(mock.sandbox.Badge.ledOn, true, `${job.screen} enqueueRender must turn Badge LEDs on immediately`);
    assert.equal(mock.sandbox.LED_EN.value, 1, `${job.screen} enqueueRender must enable LED_EN immediately`);
    await mock.advanceTimeAsync(1100);
    assert.equal(mock.sandbox.Badge.ledOn, false, `${job.screen} LEDs must turn off cleanly after render_done`);
    assert.equal(mock.sandbox.LED_EN.value, 0);
  }
  mock.storage.writeJSON("state.json", { ambientPose: 0, ambientRemaining: 8 });
  mock.sandbox.FUGU.stepAmbientSleep();
  assert.equal(mock.sandbox.FUGU._status().ledActive, true, "Ambient render must light LEDs immediately");
  assert.equal(mock.sandbox.Badge.ledOn, true);
  assert.equal(mock.sandbox.LED_EN.value, 1);
  await mock.advanceTimeAsync(1100);
  assert.equal(mock.sandbox.Badge.ledOn, false);

  // 2. Short cues (pearl 400ms, btn1 1300ms) finishing mid-render automatically resume "render" LEDs until render_done.
  mock.setRenderDelayMs(2000);
  mock.sandbox.FUGU.enqueueRender({ screen: "idle", stage: 0 });
  await mock.advanceTimeAsync(100);
  mock.sandbox.FUGU.fx("pearl", { duration: 400 });
  await mock.advanceTimeAsync(450); // pearl expired at 500ms, render still busy until 2000ms
  assert.equal(mock.sandbox.FUGU._status().renderBusy, true);
  assert.equal(mock.sandbox.FUGU._status().ledActive, true, "LEDs must resume 'render' when pearl finishes mid-render");
  assert.equal(mock.sandbox.Badge.ledOn, true);
  assert.equal(mock.sandbox.LED_EN.value, 1);
  await mock.advanceTimeAsync(1600);
  assert.equal(mock.sandbox.FUGU._status().renderBusy, false);
  assert.equal(mock.sandbox.FUGU._status().ledActive, false);
  assert.equal(mock.sandbox.Badge.ledOn, false);
  assert.equal(mock.sandbox.LED_EN.value, 0);

  mock.sandbox.FUGU.onBtn1();
  await mock.advanceTimeAsync(1400); // btn1 (1300ms) expired while 2000ms render still in progress
  assert.equal(mock.sandbox.FUGU._status().renderBusy, true);
  assert.equal(mock.sandbox.FUGU._status().ledActive, true, "LEDs must resume 'render' when btn1 finishes mid-render");
  assert.equal(mock.sandbox.LED_EN.value, 1);
  await mock.advanceTimeAsync(700);
  assert.equal(mock.sandbox.Badge.ledOn, false);
  assert.equal(mock.sandbox.LED_EN.value, 0);

  // 3. Queued pendingJob keeps LEDs continuously lit across render 1 -> render 2 boundary without turning off.
  mock.setRenderDelayMs(500);
  mock.log.ledWrites.length = 0;
  mock.sandbox.FUGU.enqueueRender({ screen: "idle", stage: 0 });
  await mock.advanceTimeAsync(100);
  mock.sandbox.FUGU.enqueueRender({ screen: "idle", stage: 2 });
  await mock.advanceTimeAsync(450); // t=550ms: render 1 finished at 500ms, render 2 now running
  assert.equal(mock.sandbox.FUGU._status().renderBusy, true);
  assert.equal(mock.sandbox.FUGU._status().ledActive, true);
  assert.equal(mock.sandbox.Badge.ledOn, true);
  assert.equal(mock.log.ledWrites.includes(0), false, "LEDs must remain continuously lit across pendingJob boundary");
  await mock.advanceTimeAsync(550);
  assert.equal(mock.sandbox.FUGU._status().renderBusy, false);
  assert.equal(mock.sandbox.Badge.ledOn, false);
  assert.equal(mock.sandbox.LED_EN.value, 0);

  // 4. Explicit FUGU.fx("off") and 60s LED_CAP_MS cutoff still turn LEDs off.
  mock.sandbox.FUGU.enqueueRender({ screen: "idle", stage: 0 });
  assert.equal(mock.sandbox.Badge.ledOn, true);
  mock.sandbox.FUGU.fx("off");
  assert.equal(mock.sandbox.FUGU._status().ledActive, false);
  assert.equal(mock.sandbox.Badge.ledOn, false);
  assert.equal(mock.sandbox.LED_EN.value, 0);
  await mock.advanceTimeAsync(600);

  mock.setRenderDelayMs(70000);
  mock.sandbox.FUGU.enqueueRender({ screen: "idle", stage: 1 });
  await mock.advanceTimeAsync(59999);
  assert.equal(mock.sandbox.Badge.ledOn, true);
  await mock.advanceTimeAsync(2);
  assert.equal(mock.sandbox.Badge.ledOn, false, "60s LED_CAP_MS safety cutoff must turn render LEDs off");
  assert.equal(mock.sandbox.LED_EN.value, 0);
});

test("Direct 2bpp g.buffer blitting is bit-exact with g.drawImage for FV photos and 2x/4x sprites, calls drawImage 0 times on opaque targets, and tracks rdMs/blMs", async (t) => {
  assert.match(POLYFILL_CODE, /Graphics\.createArrayBuffer\(800,\s*12,\s*2,\s*\{\s*msb:\s*true\s*\}\)/);

  const spriteEntries = Array.from({ length: 8 }, (_, k) => {
    const idx = new Uint8Array(SPRITE_SIZE * SPRITE_SIZE);
    for (let y = 0; y < SPRITE_SIZE; y++) {
      for (let x = 0; x < SPRITE_SIZE; x++) {
        idx[y * SPRITE_SIZE + x] = (x * (k + 1) + y * 3) & 3;
      }
    }
    return { width: SPRITE_SIZE, height: SPRITE_SIZE, indices: idx };
  });
  const spritesPackBytes = buildSpritesPack(spriteEntries);

  const fvIdx = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE);
  for (let y = 0; y < PORTHOLE_SIZE; y++) {
    for (let x = 0; x < PORTHOLE_SIZE; x++) {
      fvIdx[y * PORTHOLE_SIZE + x] = ((x * 7 + y * 5) ^ (y >> 1)) & 3;
    }
  }
  const { rawBytes: fvBytes } = encodePortraitPayload(fvIdx, { magic: "FV" });

  async function renderWithRealBufferGfx(enableDirectProbe, screenJob, setupStorageFn) {
    const mock = createMockBadgeRuntime({
      bootCode: null,
      boot0Code: POLYFILL_CODE,
      boardName: "ESP32C3_IDF4",
      omitNativeBadge: true,
      firmwareVersion: "2v29",
      useFakeTimers: true,
      autoStart: false,
      noEchoNoise: true,
    });
    t.after(() => mock.destroy());

    const drawImageCalls = [];
    const origCreateBuf = mock.sandbox.Graphics.createArrayBuffer;
    const realBufGraphics = (w, h, bpp, opts) => {
      if (w !== 800 || h !== 12 || bpp !== 2) return origCreateBuf(w, h, bpp, opts);
      assert.equal(opts?.msb, true, "epaper_badge_polyfill must pass { msb: true }");
      const ab = new ArrayBuffer(h * 200);
      const u8 = new Uint8Array(ab);
      let curCol = 0;
      let curBg = 0;
      let ox = 0;
      let oy = 0;
      let curFont = "6x8";
      let curSize = 1;
      const setPx = (px, py, c) => {
        if (px < 0 || px >= w || py < 0 || py >= h) return;
        const idx = py * w + px;
        const bIdx = idx >> 2;
        const shift = (3 - (idx & 3)) * 2;
        u8[bIdx] = (u8[bIdx] & ~(3 << shift)) | ((c & 3) << shift);
      };
      const g = {
        buffer: ab,
        getWidth: () => w,
        getHeight: () => h,
        clear(reset) {
          if (reset) curBg = 0;
          const c = curBg & 3;
          u8.fill((c << 6) | (c << 4) | (c << 2) | c);
          return g;
        },
        setColor(c) { curCol = c & 3; return g; },
        setBgColor(c) { curBg = c & 3; return g; },
        setOffset(x, y) { ox = x | 0; oy = y | 0; return g; },
        setFont(f, s) { curFont = String(f || "6x8"); curSize = typeof s === "number" && s > 0 ? s : 16; return g; },
        setFontAlign() { return g; },
        stringWidth(s) {
          const len = String(s || "").length;
          return curFont === "6x8" ? len * 6 * curSize : Math.round(len * curSize * 0.56);
        },
        fillRect(x1, y1, x2, y2) {
          const bx0 = Math.max(0, Math.floor(x1 + ox)), bx1 = Math.min(w - 1, Math.floor(x2 + ox));
          const by0 = Math.max(0, Math.floor(y1 + oy)), by1 = Math.min(h - 1, Math.floor(y2 + oy));
          for (let py = by0; py <= by1; py++) {
            for (let px = bx0; px <= bx1; px++) setPx(px, py, curCol);
          }
          return g;
        },
        drawRect(x1, y1, x2, y2) {
          const ax1 = Math.floor(x1 + ox), ay1 = Math.floor(y1 + oy);
          const ax2 = Math.floor(x2 + ox), ay2 = Math.floor(y2 + oy);
          for (let px = ax1; px <= ax2; px++) { setPx(px, ay1, curCol); setPx(px, ay2, curCol); }
          for (let py = ay1; py <= ay2; py++) { setPx(ax1, py, curCol); setPx(ax2, py, curCol); }
          return g;
        },
        fillCircle(x, y, r) {
          const cx = Math.round(x + ox), cy = Math.round(y + oy), rr = Math.floor(r), r2 = r * r;
          for (let dy = -rr; dy <= rr; dy++) {
            for (let dx = -rr; dx <= rr; dx++) {
              if (dx * dx + dy * dy <= r2) setPx(cx + dx, cy + dy, curCol);
            }
          }
          return g;
        },
        drawCircle(x, y, r) {
          const cx = Math.round(x + ox), cy = Math.round(y + oy);
          let px = Math.round(r), py = 0, err = 1 - px;
          while (px >= py) {
            setPx(cx + px, cy + py, curCol); setPx(cx + py, cy + px, curCol);
            setPx(cx - py, cy + px, curCol); setPx(cx - px, cy + py, curCol);
            setPx(cx - px, cy - py, curCol); setPx(cx - py, cy - px, curCol);
            setPx(cx + py, cy - px, curCol); setPx(cx + px, cy - py, curCol);
            py += 1;
            if (err < 0) err += 2 * py + 1;
            else { px -= 1; err += 2 * (py - px) + 1; }
          }
          return g;
        },
        drawLine() { return g; },
        drawString() { return g; },
        drawImage(img, x, y) {
          drawImageCalls.push({ width: img.width, height: img.height, transparent: img.transparent, x, y });
          const isStr = typeof img.buffer === "string";
          const effX = Math.floor(x + ox), effY = Math.floor(y + oy);
          for (let sy = 0; sy < img.height; sy++) {
            const py = effY + sy;
            if (py < 0 || py >= h) continue;
            for (let sx = 0; sx < img.width; sx++) {
              const px = effX + sx;
              if (px < 0 || px >= w) continue;
              const pIdx = sy * img.width + sx;
              const bv = isStr ? (img.buffer.charCodeAt(pIdx >> 2) & 0xff) : img.buffer[pIdx >> 2];
              const col = (bv >> ((3 - (pIdx & 3)) * 2)) & 3;
              if (img.transparent !== undefined && col === img.transparent) continue;
              setPx(px, py, col);
            }
          }
          return g;
        },
      };
      if (enableDirectProbe) {
        g.setPixel = (x, y) => {
          setPx(Math.floor(x + ox), Math.floor(y + oy), curCol);
          return g;
        };
      }
      return g;
    };

    mock.sandbox.Graphics.createArrayBuffer = realBufGraphics;
    const slices = [];
    const origSpiWrite = mock.sandbox.SPI1.write;
    let curSliceParts = [];
    let curSliceLen = 0;
    mock.sandbox.SPI1.write = (data) => {
      if (mock.sandbox.D21.read() === 0 && data === 0x10) {
        curSliceParts = [];
        curSliceLen = 0;
      } else if (mock.sandbox.D21.read() === 1 && data instanceof Uint8Array && data.byteLength === 2400 && curSliceLen < 4800 && mock.sandbox.Badge.epaperBusy) {
        curSliceParts.push(new Uint8Array(data));
        curSliceLen += data.byteLength;
        if (curSliceLen === 4800) {
          const full = new Uint8Array(4800);
          full.set(curSliceParts[0], 0);
          full.set(curSliceParts[1], 2400);
          slices.push(full);
          curSliceParts = [];
          curSliceLen = 0;
        }
      }
      return origSpiWrite(data);
    };

    mock.storage.write("fugu_sprites.bin", spritesPackBytes);
    setupStorageFn(mock);
    mock.storage.write(".bootcde", BOOT_CODE);
    await mock.connection.write('\x10eval(require("Storage").read(".bootcde"));\n');

    let sawMidCurRdBl = false;
    const origShow = mock.sandbox.Badge.showRendering;
    mock.sandbox.Badge.showRendering = (cb) => {
      return origShow((g) => {
        cb(g);
        const cr = mock.sandbox.FUGU._status().curRender;
        if (cr && Number.isInteger(cr.curRdMs) && Number.isInteger(cr.curBlMs)) {
          sawMidCurRdBl = true;
        }
      });
    };

    mock.sandbox.FUGU.enqueueRender(screenJob);
    await mock.advanceTimeAsync(2500);
    await mock.flushMicrotasks();

    const fullBuf = new Uint8Array(20 * 4800);
    for (let s = 0; s < 20; s++) fullBuf.set(slices[s], s * 4800);
    const status = mock.sandbox.FUGU._status();
    const tx = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2000 });
    const devLog = await tx.fetchDeviceLog();
    return { fullBuf, drawImageCalls, lastRender: status.lastRender, sawMidCurRdBl, devLog };
  }

  // Test 1: idle stage 0 with 352px FV photo + 2x sprite
  const setupPhoto = (m) => {
    m.storage.write("p_0.img", fvBytes);
    m.storage.writeJSON("guestbook.json", {
      totalVisitors: 1, head: 1,
      entries: [{ num: 1, name: "FvDirect", note: "Direct blit", slot: 0 }],
    });
  };
  const directIdle = await renderWithRealBufferGfx(true, { screen: "idle", stage: 0 }, setupPhoto);
  const fallbackIdle = await renderWithRealBufferGfx(false, { screen: "idle", stage: 0 }, setupPhoto);
  assert.deepEqual(directIdle.fullBuf, fallbackIdle.fullBuf, "Direct 2bpp idle FV + 2x sprite must be 100% bit-exact with g.drawImage");
  assert.equal(directIdle.drawImageCalls.length, 0, "Direct 2bpp idle must call g.drawImage 0 times");
  assert.ok(fallbackIdle.drawImageCalls.length > 100, "Fallback mode should invoke g.drawImage");
  assert.equal(directIdle.sawMidCurRdBl, true, "curRender must expose integer curRdMs and curBlMs mid-render");
  assert.equal(Number.isInteger(directIdle.lastRender.rdMs), true);
  assert.equal(Number.isInteger(directIdle.lastRender.blMs), true);
  const rdEntry = directIdle.devLog.entries.filter((e) => e && e.tag === "render_done").pop();
  assert.match(rdEntry.info, /\br\d+ b\d+\b/, `render_done flog must include r<rd> b<bl>, got "${rdEntry.info}"`);
  assert.ok(rdEntry.info.length <= 48);

  // Test 2: sleep (4x sprite at x=32) & idle stage 2 (2x sprite at x=608) & empty idle (2x sprite at x=100)
  for (const job of [
    { screen: "sleep" },
    { screen: "idle", stage: 2 },
    { screen: "idle", stage: 1 },
  ]) {
    const setupEmpty = () => {};
    const dRes = await renderWithRealBufferGfx(true, job, setupEmpty);
    const fRes = await renderWithRealBufferGfx(false, job, setupEmpty);
    assert.deepEqual(dRes.fullBuf, fRes.fullBuf, `Direct 2bpp ${job.screen}/${job.stage ?? 0} must be bit-exact`);
    assert.equal(dRes.drawImageCalls.length, 0, `Direct 2bpp ${job.screen}/${job.stage ?? 0} must call g.drawImage 0 times`);
  }

  // Test 3: pair with two FV photos (4x aligned) + 1.5x transparent Fugu (must still use drawImage only for 1.5x transparent sprite)
  const setupPair = (m) => {
    m.storage.write("p_0.img", fvBytes);
    m.storage.write("p_1.img", fvBytes);
    m.storage.writeJSON("guestbook.json", {
      totalVisitors: 2, head: 2,
      entries: [
        { num: 2, name: "Two", note: "Second", slot: 1 },
        { num: 1, name: "One", note: "First", slot: 0 },
      ],
    });
  };
  const pairJob = { screen: "pair", pairNums: [2, 1], fuguSlot: 0, qrTop: true, flipX: false };
  const dPair = await renderWithRealBufferGfx(true, pairJob, setupPair);
  const fPair = await renderWithRealBufferGfx(false, pairJob, setupPair);
  assert.deepEqual(dPair.fullBuf, fPair.fullBuf, "Direct 2bpp pair must be bit-exact with g.drawImage");
  assert.equal(dPair.drawImageCalls.some((c) => c.width === 352), false, "Pair FV photos must NOT call g.drawImage in direct 2bpp mode");
  assert.equal(dPair.drawImageCalls.every((c) => c.width === 132 && c.transparent === 1), true, "Only 1.5x transparent Fugu should call g.drawImage on pair");
});

test("Self-rescheduling renderLedTimer uses zero float setArcMix, stops cleanly on ledOff, and enforces 60s LED_CAP_MS", async (t) => {
  const mock = createMockBadgeRuntime({
    bootCode: null,
    firmwareVersion: "2v29",
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    boot0Code: POLYFILL_CODE,
    useFakeTimers: true,
    autoStart: false,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());

  const ledIntervals = [];
  const scheduled220 = [];
  const origSetI = mock.sandbox.setInterval;
  const origSetT = mock.sandbox.setTimeout;
  mock.sandbox.setInterval = (fn, ms) => {
    if (ms !== 250) ledIntervals.push(ms);
    return origSetI(fn, ms);
  };
  mock.sandbox.setTimeout = (fn, ms) => {
    if (ms === 220) scheduled220.push(ms);
    return origSetT(fn, ms);
  };
  mock.storage.write(".bootcde", BOOT_CODE);
  await mock.connection.write('\x10eval(require("Storage").read(".bootcde"));\n');

  mock.sandbox.FUGU.fx("render", { duration: 60000 });
  assert.equal(ledIntervals.length, 0, "Render LED must never call setInterval");
  assert.equal(scheduled220.length, 1);
  assert.equal(mock.sandbox.Badge.ledOn, true);
  assert.equal(mock.sandbox.D4.read(), 1);
  const firstFrame = new Uint8Array(mock.sandbox.Badge.ledArray);
  assert.ok(firstFrame.some((v) => v > 0), "Render LED buffer must have non-zero integer GRB pixels");

  // Advancing 660ms triggers 3 self-rescheduling 220ms timeouts.
  await mock.advanceTimeAsync(660);
  assert.equal(scheduled220.length, 4);
  assert.equal(ledIntervals.length, 0);

  // ledOff() cancels renderLedTimer so no more 220ms ticks fire.
  mock.sandbox.FUGU.ledOff();
  assert.equal(mock.sandbox.Badge.ledOn, false);
  assert.equal(mock.sandbox.D4.read(), 0);
  const countAtOff = scheduled220.length;
  await mock.advanceTimeAsync(1000);
  assert.equal(scheduled220.length, countAtOff, "ledOff() must stop renderLedTimer cleanly");

  // 60s LED_CAP_MS shuts off render LEDs and halts self-rescheduling.
  mock.sandbox.FUGU.fx("render", { duration: 120000 });
  await mock.advanceTimeAsync(59999);
  assert.equal(mock.sandbox.Badge.ledOn, true);
  await mock.advanceTimeAsync(2);
  assert.equal(mock.sandbox.Badge.ledOn, false);
  assert.equal(mock.sandbox.D4.read(), 0);
  const countAtCap = scheduled220.length;
  await mock.advanceTimeAsync(1000);
  assert.equal(scheduled220.length, countAtCap, "60s LED_CAP_MS must halt renderLedTimer");
});

test("checkBadgeFirmwareUpToDate validates hasFugu, flash layout, and rolling CRC32 digests for .bootcde/.boot0/sprites", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(2),
    }))
  );

  // Disconnected transport throws "Not connected"
  const discTx = createBadgeTransport();
  await assert.rejects(() => discTx.checkBadgeFirmwareUpToDate({ bootCode: BOOT_CODE }), /Not connected/);

  const mock = createMockBadgeRuntime({
    bootCode: null,
    firmwareVersion: "2v29",
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  const tx = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2500 });

  // Blank badge reports not up to date
  const blankRes = await tx.checkBadgeFirmwareUpToDate({
    bootCode: BOOT_CODE,
    polyfillCode: POLYFILL_CODE,
    spritesPackBytes,
  });
  assert.equal(blankRes.upToDate, false);
  assert.ok(blankRes.reasons.includes("fugu_not_loaded"));
  assert.ok(blankRes.reasons.includes("missing_bootcde"));
  assert.ok(blankRes.reasons.includes("missing_boot0"));
  assert.ok(blankRes.reasons.includes("missing_sprites"));

  // After installBadgeApp, checkBadgeFirmwareUpToDate returns upToDate: true
  await tx.installBadgeApp({
    bootCode: BOOT_CODE,
    polyfillCode: POLYFILL_CODE,
    spritesPackBytes,
    preserveGuestbook: true,
  });
  const okRes = await tx.checkBadgeFirmwareUpToDate({
    bootCode: BOOT_CODE,
    polyfillCode: POLYFILL_CODE,
    spritesPackBytes,
  });
  assert.equal(okRes.upToDate, true);
  assert.deepEqual(okRes.reasons, []);
  assert.equal(okRes.board, "ESP32C3_IDF4");
  assert.equal(okRes.fw, "2v29");

  // Outdated .bootcde
  const bootOut = await tx.checkBadgeFirmwareUpToDate({
    bootCode: BOOT_CODE + "\n/* v2 */\nvar __v2 = 1;",
    polyfillCode: POLYFILL_CODE,
    spritesPackBytes,
  });
  assert.equal(bootOut.upToDate, false);
  assert.deepEqual(bootOut.reasons, ["bootcde_outdated"]);

  // Outdated .boot0
  const polyOut = await tx.checkBadgeFirmwareUpToDate({
    bootCode: BOOT_CODE,
    polyfillCode: POLYFILL_CODE + "\nvar __p2 = 1;",
    spritesPackBytes,
  });
  assert.equal(polyOut.upToDate, false);
  assert.deepEqual(polyOut.reasons, ["boot0_outdated"]);

  // Outdated sprites
  const otherSprites = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(1),
    }))
  );
  const spOut = await tx.checkBadgeFirmwareUpToDate({
    bootCode: BOOT_CODE,
    polyfillCode: POLYFILL_CODE,
    spritesPackBytes: otherSprites,
  });
  assert.equal(spOut.upToDate, false);
  assert.deepEqual(spOut.reasons, ["sprites_outdated"]);

  // Dirty flash layout (mutable file precedes .boot0/.bootcde)
  const dirtyDiag = {
    ...(await tx.probeDeviceDiagnostics()),
    files: ["state.json", ".boot0", ".bootcde", "fugu_sprites.bin"],
  };
  const dirtyRes = await tx.checkBadgeFirmwareUpToDate({
    bootCode: BOOT_CODE,
    polyfillCode: POLYFILL_CODE,
    spritesPackBytes,
    diag: dirtyDiag,
  });
  assert.equal(dirtyRes.upToDate, false);
  assert.ok(dirtyRes.reasons.includes("flash_layout_dirty"));
});

test("runConnectedSelfTest Stage 0 skips install when upToDate:true and auto-installs preserving guestbook when upToDate:false", async (t) => {
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origWin = Object.getOwnPropertyDescriptor(globalThis, "window");
  const origSkip = globalThis.__FUGU_SKIP_AUTO_INIT__;
  const mkNode = () => ({
    textContent: "", innerHTML: "", value: "", hidden: false, disabled: false, dataset: {},
    classList: { toggle() {}, add() {}, remove() {} }, setAttribute() {}, addEventListener() {},
    appendChild() {}, replaceChildren() {}, querySelectorAll: () => [], focus() {},
    getContext: () => ({ save() {}, restore() {}, translate() {}, scale() {}, drawImage() {}, clearRect() {}, fillRect() {}, getImageData: () => ({ data: new Uint8ClampedArray(64) }), putImageData() {} }),
  });
  const elMap = new Map();
  globalThis.__FUGU_SKIP_AUTO_INIT__ = true;
  Object.defineProperty(globalThis, "window", { value: { location: { hash: "#install" }, addEventListener() {} }, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", {
    value: {
      title: "", body: mkNode(), querySelector: () => null, querySelectorAll: () => [],
      getElementById: (id) => { if (!elMap.has(id)) elMap.set(id, mkNode()); return elMap.get(id); },
      createElement: () => mkNode(), createTextNode: (s) => String(s),
    },
    configurable: true, writable: true,
  });
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Mozilla/5.0" }, configurable: true, writable: true });
  t.after(() => {
    globalThis.__FUGU_SKIP_AUTO_INIT__ = origSkip;
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc); else delete globalThis.document;
    if (origNav) Object.defineProperty(globalThis, "navigator", origNav); else delete globalThis.navigator;
    if (origWin) Object.defineProperty(globalThis, "window", origWin); else delete globalThis.window;
  });

  const appMod = await import(`../js/app.js?stage0AutoSetup=${Date.now()}`);
  const fakeAssets = {
    bootCode: "/* boot */",
    polyfillCode: "/* poly */",
    spritesPackBytes: new Uint8Array([1, 2, 3]),
  };

  function makeStage0Transport({ upToDate, reasons = [] }) {
    let probeCall = 0;
    let installed = upToDate;
    const installCalls = [];
    const checkCalls = [];
    return {
      installCalls,
      checkCalls,
      transport: {
        isConnected: () => true,
        isTransferBusy: () => false,
        getMode: () => "serial",
        async probeDeviceDiagnostics() {
          probeCall += 1;
          if (probeCall === 1) {
            // Stage 0 pre-check: first call busy, waits for idle
            return { ok: true, hasFugu: installed, fw: "2v29", board: "ESP32C3_IDF4", files: installed ? [".boot0", ".bootcde", "fugu_sprites.bin"] : [], status: { renderBusy: true, renderCount: 1 } };
          }
          if (probeCall === 2) {
            // Stage 0 idle probe before checkBadgeFirmwareUpToDate
            return { ok: true, hasFugu: installed, fw: "2v29", board: "ESP32C3_IDF4", files: installed ? [".boot0", ".bootcde", "fugu_sprites.bin"] : [], status: { renderBusy: false, renderCount: 1 } };
          }
          if (probeCall === 3) {
            // Stage 1 baseline probe (after install if !upToDate)
            return { ok: true, hasFugu: true, fw: "2v29", board: "ESP32C3_IDF4", mem: { free: 2500, total: 3928 }, free: 300000, files: [".boot0", ".bootcde", "fugu_sprites.bin"], status: { renderBusy: false, renderCount: 1, ledActive: false } };
          }
          if (probeCall === 4) {
            // Stage 3 LED probe
            return { ok: true, hasFugu: true, status: { ledActive: true, renderCount: 1 } };
          }
          if (probeCall === 5) {
            // Stage 4 render done
            return { ok: true, hasFugu: true, status: { renderBusy: false, renderCount: 2, lastRender: { screen: "idle", totalMs: 400, rdMs: 25, blMs: 40, ok: true } } };
          }
          if (probeCall === 6) {
            // Stage 5 render done
            return { ok: true, hasFugu: true, status: { renderBusy: false, renderCount: 3, lastRender: { screen: "pair", totalMs: 420, rdMs: 30, blMs: 45, ok: true } } };
          }
          return { ok: true, hasFugu: true, mem: { free: 2490, total: 3928 }, free: 300000, errFlags: [], status: { renderBusy: false, renderCount: 3, lastFault: null } };
        },
        async checkBadgeFirmwareUpToDate(opts) {
          checkCalls.push(opts);
          return { upToDate, reasons, board: "ESP32C3_IDF4", fw: "2v29" };
        },
        async installBadgeApp(opts) {
          installCalls.push(opts);
          opts.onProgress?.(50, 100, "Writing .bootcde...");
          installed = true;
          return {
            probe: { fw: "2v29", board: "ESP32C3_IDF4", hasBadge: true, hasPolyfill: true, hasFugu: true },
            state: { ok: true, fw: "2v29", totalVisitors: 1, guestbookCount: 1, guestbook: [] },
            bootBytes: 60000,
            polyfillBytes: 10000,
            spritesBytes: 0,
            spritesSkipped: true,
            installedPolyfill: true,
          };
        },
        async rpc(op) {
          if (op === "wr_start") return { ok: true, slot: 0 };
          if (op === "del_guest") return { ok: true, guestbook: [], guestbookCount: 0, totalVisitors: 0 };
          return { ok: true };
        },
        async sendLedFx() { return true; },
        async uploadGuestbookEntry() {
          return { ok: true, num: 1, slot: 0, guestbook: [{ num: 1, name: "__SELFTEST__", note: "Auto test", slot: 0 }] };
        },
        async fetchDeviceLog() { return { text: "ok\n", lines: ["ok"], logStatus: "ok" }; },
      },
    };
  }

  // Case A: upToDate === true skips installBadgeApp
  appMod.appState.diagBusy = false;
  appMod.appState.gbBusy = false;
  appMod.appState.installBusy = false;
  appMod.appState.guestbook = [];
  appMod.appState.guestbookCount = 0;
  const caseA = makeStage0Transport({ upToDate: true });
  appMod.appState.transport = caseA.transport;
  const resA = await appMod.runConnectedSelfTest({
    pollIntervalMs: 5,
    renderTimeoutMs: 500,
    ledSettleMs: 5,
    loadFirmwareAssets: async () => fakeAssets,
  });
  assert.equal(resA.ok, true);
  assert.equal(resA.passed, 6);
  assert.equal(resA.autoInstalled, false);
  assert.equal(caseA.checkCalls.length, 1);
  assert.equal(caseA.checkCalls[0].diag?.status?.renderBusy, false, "Stage 0 must wait for idle before checkBadgeFirmwareUpToDate");
  assert.equal(caseA.installCalls.length, 0);
  assert.match(resA.report, /Stage 0: Firmware up to date/);

  // Case B: upToDate === false runs installBadgeApp({ preserveGuestbook: true }) then completes all 6 stages
  const caseB = makeStage0Transport({ upToDate: false, reasons: ["bootcde_outdated"] });
  appMod.appState.transport = caseB.transport;
  const resB = await appMod.runConnectedSelfTest({
    pollIntervalMs: 5,
    renderTimeoutMs: 500,
    ledSettleMs: 5,
    loadFirmwareAssets: async () => fakeAssets,
  });
  assert.equal(resB.ok, true);
  assert.equal(resB.passed, 6);
  assert.equal(resB.autoInstalled, true);
  assert.equal(caseB.installCalls.length, 1);
  assert.equal(caseB.installCalls[0].preserveGuestbook, true);
  assert.match(resB.report, /Stage 0: Badge needs update \(bootcde_outdated\)/);
  assert.match(resB.report, /Stage 0: Setup Badge complete/);
  assert.match(resB.report, /rd 25ms, bl 40ms/);
  appMod.appState.transport = null;
});

test("findPreFirmwareMutableFiles detects mutable files before earliest firmware file", () => {
  assert.deepEqual(findPreFirmwareMutableFiles([]), []);
  assert.deepEqual(findPreFirmwareMutableFiles(["state.json", "p_0.img"]), []);
  assert.deepEqual(findPreFirmwareMutableFiles([".boot0", ".bootcde", "state.json", "p_0.img"]), []);
  assert.deepEqual(
    findPreFirmwareMutableFiles(["p_2.img", "diag.json", "state.json", ".boot0", ".bootcde", "guestbook.json"]),
    ["p_2.img", "state.json"]
  );
  assert.deepEqual(
    findPreFirmwareMutableFiles(["gb_archive.json", ".bootcde", "guestbook.json"]),
    ["gb_archive.json"]
  );
});

test("Stale finishRender does not clear active render curSnap after wr_start preemption", async (t) => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    boot0Code: POLYFILL_CODE,
    useFakeTimers: true,
    autoStart: false,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());

  const photoBytes = new Uint8Array(PORTHOLE_BYTES);
  photoBytes[0] = 0x46;
  photoBytes[1] = 0x56;
  photoBytes[2] = 352 & 0xff;
  photoBytes[3] = (352 >> 8) & 0xff;
  mock.storage.write("p_0.img", photoBytes);
  mock.storage.writeJSON("guestbook.json", {
    totalVisitors: 1,
    head: 1,
    entries: [{ num: 1, name: "Snap", note: "Keep curSnap", slot: 0 }],
  });

  let rejectFirstRender = null;
  let resolveSecondRender = null;
  let callNum = 0;
  const origShowRendering = mock.sandbox.Badge.showRendering;
  const origStorageRead = mock.storage.read.bind(mock.storage);
  mock.sandbox.Badge.showRendering = (drawFn) => {
    callNum += 1;
    if (callNum === 1) {
      mock.sandbox.Badge.epaperBusy = true;
      mock.sandbox.Badge._abortSlice = () => {
        mock.sandbox.Badge.epaperBusy = false;
        return true;
      };
      return new Promise((_resolve, reject) => {
        rejectFirstRender = reject;
      });
    }
    if (callNum === 2) {
      mock.sandbox.Badge.epaperBusy = true;
      mock.storage.read = (fn, off, len) => {
        const res = origStorageRead(fn, off, len);
        if (fn === "p_0.img" && typeof off === "number" && off >= 4) {
          mock.advanceTime(2);
        }
        return res;
      };
      const g = mock.sandbox.Graphics.createArrayBuffer(800, 24, 2);
      const origDrawImg = g.drawImage.bind(g);
      g.drawImage = (...args) => {
        mock.advanceTime(3);
        return origDrawImg(...args);
      };
      drawFn(g);
      mock.storage.read = origStorageRead;
      return new Promise((resolve) => {
        resolveSecondRender = () => {
          mock.sandbox.Badge.epaperBusy = false;
          resolve();
        };
      });
    }
    return origShowRendering(drawFn);
  };

  // Start render 1, then preempt it via wr_start (which increments renderTok and calls _abortSlice).
  mock.sandbox.FUGU.enqueueRender({ screen: "idle", stage: 0 });
  assert.equal(mock.sandbox.FUGU._status().renderBusy, true);

  const tx = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2000 });
  const wrRes = await tx.rpc("wr_start", { name: "porthole", size: PORTHOLE_BYTES, direct: 1 });
  assert.equal(wrRes.ok, true);
  assert.equal(mock.sandbox.FUGU._status().renderBusy, false);

  // Start render 2 before render 1's promise rejects/settles.
  mock.sandbox.FUGU.enqueueRender({ screen: "idle", stage: 1 });
  const stBeforeStale = mock.sandbox.FUGU._status();
  assert.equal(stBeforeStale.renderBusy, true);
  assert.ok(stBeforeStale.curRender.curRdMs > 0);
  assert.ok(stBeforeStale.curRender.curBlMs > 0);

  // Now reject render 1 with render_preempted so stale finishRender() runs while render 2 is active.
  rejectFirstRender(new Error("render_preempted"));
  await mock.flushMicrotasks();

  // Render 2 must remain active and keep its curSnap timing metrics intact.
  const stDuring2 = mock.sandbox.FUGU._status();
  assert.equal(stDuring2.renderBusy, true);
  assert.equal(stDuring2.curRender.screen, "idle");
  assert.equal(stDuring2.curRender.curRdMs, stBeforeStale.curRender.curRdMs);
  assert.equal(stDuring2.curRender.curBlMs, stBeforeStale.curRender.curBlMs);

  resolveSecondRender();
  await mock.flushMicrotasks();
  assert.equal(mock.sandbox.FUGU._status().renderBusy, false);
});

function setupSelfTestDom(
  t,
  { hash = "#install", hostname = "127.0.0.1", navigatorProps = {}, querySelectorAllMap = null, withLocalStorage = false } = {}
) {
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origWin = Object.getOwnPropertyDescriptor(globalThis, "window");
  const origLs = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const origSkip = globalThis.__FUGU_SKIP_AUTO_INIT__;
  const mkNode = (tag = "DIV") => {
    const node = {
      tagName: String(tag || "DIV").toUpperCase(),
      textContent: "",
      innerHTML: "",
      value: "",
      hidden: false,
      disabled: false,
      open: false,
      checked: false,
      type: "",
      className: "",
      tabIndex: 0,
      id: "",
      width: PORTHOLE_SIZE,
      height: PORTHOLE_SIZE,
      dataset: {},
      style: {
        setProperty(k, v) { this[k] = String(v); },
      },
      attrs: {},
      children: [],
      options: [],
      listeners: new Map(),
      lastPutImageData: null,
      classList: {
        _set: new Set(),
        toggle(cls, force) {
          if (force === undefined) {
            if (this._set.has(cls)) this._set.delete(cls);
            else this._set.add(cls);
          } else if (force) {
            this._set.add(cls);
          } else {
            this._set.delete(cls);
          }
        },
        add(cls) { this._set.add(cls); },
        remove(cls) { this._set.delete(cls); },
        contains(cls) { return this._set.has(cls); },
      },
      setAttribute(k, v) {
        this.attrs[k] = String(v);
        this[k] = String(v);
      },
      getAttribute(k) {
        return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
      },
      removeAttribute(k) {
        delete this.attrs[k];
      },
      addEventListener(ev, fn) {
        if (!this.listeners.has(ev)) this.listeners.set(ev, []);
        this.listeners.get(ev).push(fn);
      },
      removeEventListener(ev, fn) {
        const list = this.listeners.get(ev);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      async emit(ev, arg) {
        for (const fn of (this.listeners.get(ev) || []).slice()) await fn(arg);
      },
      appendChild(child) {
        this.children.push(child);
        if (child && child.tagName === "OPTION") this.options.push(child);
        return child;
      },
      replaceChildren(...kids) {
        this.children = [];
        this.options = [];
        this.textContent = "";
        for (const k of kids) this.appendChild(k);
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      closest: () => null,
      focus() {},
    };
    const ctx = {
      imageSmoothingEnabled: true,
      imageSmoothingQuality: "high",
      save() {},
      restore() {},
      translate() {},
      scale() {},
      drawImage() {},
      clearRect() {},
      fillRect() {},
      createLinearGradient: () => ({ addColorStop() {} }),
      createRadialGradient: () => ({ addColorStop() {} }),
      createImageData: (w = PORTHOLE_SIZE, h = PORTHOLE_SIZE) => ({
        data: new Uint8ClampedArray(w * h * 4),
        width: w,
        height: h,
      }),
      getImageData: (_x = 0, _y = 0, w = PORTHOLE_SIZE, h = PORTHOLE_SIZE) => ({
        data: new Uint8ClampedArray((w || PORTHOLE_SIZE) * (h || PORTHOLE_SIZE) * 4),
        width: w || PORTHOLE_SIZE,
        height: h || PORTHOLE_SIZE,
      }),
      putImageData(img) {
        node.lastPutImageData = img ? new Uint8ClampedArray(img.data) : null;
      },
    };
    node.getContext = () => ctx;
    return node;
  };

  const elMap = new Map();
  const winListeners = new Map();
  const docListeners = new Map();
  const addMapListener = (map, ev, fn) => {
    if (!map.has(ev)) map.set(ev, []);
    map.get(ev).push(fn);
  };
  const emitMapEvent = async (map, ev, arg) => {
    for (const fn of (map.get(ev) || []).slice()) await fn(arg);
  };

  const winObj = {
    location: { hash, hostname },
    addEventListener: (ev, fn) => addMapListener(winListeners, ev, fn),
    removeEventListener(ev, fn) {
      const l = winListeners.get(ev);
      if (l) {
        const idx = l.indexOf(fn);
        if (idx >= 0) l.splice(idx, 1);
      }
    },
    emit: (ev, arg) => emitMapEvent(winListeners, ev, arg),
    dispatchEvent(ev) {
      if (!ev || !ev.type) return true;
      for (const fn of (winListeners.get(ev.type) || []).slice()) fn(ev);
      return true;
    },
  };
  const docObj = {
    title: "",
    hidden: false,
    body: mkNode("BODY"),
    querySelector: (sel) => {
      if (querySelectorAllMap && querySelectorAllMap.has(sel)) {
        const arr = querySelectorAllMap.get(sel);
        return arr && arr.length ? arr[0] : null;
      }
      return null;
    },
    querySelectorAll: (sel) => (querySelectorAllMap && querySelectorAllMap.has(sel) ? querySelectorAllMap.get(sel) : []),
    getElementById: (id) => {
      if (!elMap.has(id)) elMap.set(id, mkNode());
      return elMap.get(id);
    },
    createElement: (tag) => mkNode(tag),
    createElementNS: (ns, tag) => {
      const n = mkNode(tag);
      n.namespaceURI = ns;
      return n;
    },
    createTextNode: (s) => String(s),
    addEventListener: (ev, fn) => addMapListener(docListeners, ev, fn),
    removeEventListener(ev, fn) {
      const l = docListeners.get(ev);
      if (l) {
        const idx = l.indexOf(fn);
        if (idx >= 0) l.splice(idx, 1);
      }
    },
    emit: (ev, arg) => emitMapEvent(docListeners, ev, arg),
  };

  let storageMap = null;
  if (withLocalStorage) {
    storageMap = new Map();
    Object.defineProperty(globalThis, "localStorage", {
      value: {
        getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
        setItem: (k, v) => { storageMap.set(k, String(v)); },
        removeItem: (k) => { storageMap.delete(k); },
        clear: () => { storageMap.clear(); },
      },
      configurable: true,
      writable: true,
    });
  }

  globalThis.__FUGU_SKIP_AUTO_INIT__ = true;
  Object.defineProperty(globalThis, "window", { value: winObj, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", { value: docObj, configurable: true, writable: true });
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Mozilla/5.0", ...navigatorProps }, configurable: true, writable: true });
  t.after(() => {
    globalThis.__FUGU_SKIP_AUTO_INIT__ = origSkip;
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc); else delete globalThis.document;
    if (origNav) Object.defineProperty(globalThis, "navigator", origNav); else delete globalThis.navigator;
    if (origWin) Object.defineProperty(globalThis, "window", origWin); else delete globalThis.window;
    if (withLocalStorage) {
      if (origLs) Object.defineProperty(globalThis, "localStorage", origLs); else delete globalThis.localStorage;
    }
  });
  return { elMap, mkNode, windowObj: winObj, documentObj: docObj, storageMap };
}

test("ble_transport.connect forwards serialPort option to uart.connectAsync", async () => {
  const seenOpts = [];
  const fakeConn = {
    on() {},
    write(_str, cb) { if (cb) cb(); },
    close() {},
  };
  const mockUart = {
    ports: [],
    optionsBluetooth: { filters: [] },
    async connectAsync(opts) {
      seenOpts.push(opts);
      return fakeConn;
    },
  };
  const fakeSerialPort = { getInfo: () => ({ usbVendorId: 0x303a, usbProductId: 0x1001 }) };
  const beforeOpen = async () => {};
  const transport = createBadgeTransport({ uart: mockUart });
  await transport.connect("serial", { beforeOpen, serialPort: fakeSerialPort });

  assert.equal(seenOpts.length, 1);
  assert.equal(seenOpts[0].beforeOpen, beforeOpen);
  assert.equal(seenOpts[0].serialPort, fakeSerialPort);
  assert.deepEqual(mockUart.ports, ["Web Serial"]);
  await transport.disconnect();
});

test("drawScene on .boot0 polyfill runs all 20 slices using g._u8 with zero _dstAb/ArrayBuffer comparisons", async (t) => {
  assert.equal(BOOT_CODE.includes("_dstAb"), false, "fugu_badge_app.js must not reference _dstAb");
  assert.match(POLYFILL_CODE, /g\._u8\s*=\s*new Uint8Array\(g\.buffer\)/);

  const spriteEntries = Array.from({ length: 8 }, (_, k) => {
    const idx = new Uint8Array(SPRITE_SIZE * SPRITE_SIZE);
    for (let y = 0; y < SPRITE_SIZE; y++) {
      for (let x = 0; x < SPRITE_SIZE; x++) {
        idx[y * SPRITE_SIZE + x] = (x * (k + 1) + y * 3) & 3;
      }
    }
    return { width: SPRITE_SIZE, height: SPRITE_SIZE, indices: idx };
  });
  const spritesPackBytes = buildSpritesPack(spriteEntries);

  const fvIdx = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE);
  for (let y = 0; y < PORTHOLE_SIZE; y++) {
    for (let x = 0; x < PORTHOLE_SIZE; x++) {
      fvIdx[y * PORTHOLE_SIZE + x] = ((x * 5 + y * 9) ^ (x >> 2)) & 3;
    }
  }
  const { rawBytes: fvBytes } = encodePortraitPayload(fvIdx, { magic: "FV" });

  async function renderPolyfill20Slices(enableDirectProbe) {
    const mock = createMockBadgeRuntime({
      bootCode: null,
      boot0Code: POLYFILL_CODE,
      boardName: "ESP32C3_IDF4",
      omitNativeBadge: true,
      firmwareVersion: "2v29",
      useFakeTimers: true,
      autoStart: false,
      noEchoNoise: true,
    });
    t.after(() => mock.destroy());

    const drawImageCalls = [];
    const seenU8Instances = [];
    const origCreateBuf = mock.sandbox.Graphics.createArrayBuffer;
    mock.sandbox.Graphics.createArrayBuffer = (w, h, bpp, opts) => {
      if (w !== 800 || h !== 12 || bpp !== 2) return origCreateBuf(w, h, bpp, opts);
      const ab = new ArrayBuffer(h * 200);
      const u8 = new Uint8Array(ab);
      let curCol = 0, curBg = 0, ox = 0, oy = 0, curFont = "6x8", curSize = 1;
      const setPx = (px, py, c) => {
        if (px < 0 || px >= w || py < 0 || py >= h) return;
        const idx = py * w + px;
        const bIdx = idx >> 2;
        const shift = (3 - (idx & 3)) * 2;
        u8[bIdx] = (u8[bIdx] & ~(3 << shift)) | ((c & 3) << shift);
      };
      const g = {
        buffer: ab,
        getWidth: () => w,
        getHeight: () => h,
        clear(reset) {
          if (reset) curBg = 0;
          const c = curBg & 3;
          u8.fill((c << 6) | (c << 4) | (c << 2) | c);
          return g;
        },
        setColor(c) { curCol = c & 3; return g; },
        setBgColor(c) { curBg = c & 3; return g; },
        setOffset(x, y) { ox = x | 0; oy = y | 0; return g; },
        setFont(f, s) { curFont = String(f || "6x8"); curSize = typeof s === "number" && s > 0 ? s : 16; return g; },
        setFontAlign() { return g; },
        stringWidth(s) {
          const len = String(s || "").length;
          return curFont === "6x8" ? len * 6 * curSize : Math.round(len * curSize * 0.56);
        },
        fillRect(x1, y1, x2, y2) {
          const bx0 = Math.max(0, Math.floor(x1 + ox)), bx1 = Math.min(w - 1, Math.floor(x2 + ox));
          const by0 = Math.max(0, Math.floor(y1 + oy)), by1 = Math.min(h - 1, Math.floor(y2 + oy));
          for (let py = by0; py <= by1; py++) {
            for (let px = bx0; px <= bx1; px++) setPx(px, py, curCol);
          }
          return g;
        },
        drawRect(x1, y1, x2, y2) {
          const ax1 = Math.floor(x1 + ox), ay1 = Math.floor(y1 + oy);
          const ax2 = Math.floor(x2 + ox), ay2 = Math.floor(y2 + oy);
          for (let px = ax1; px <= ax2; px++) { setPx(px, ay1, curCol); setPx(px, ay2, curCol); }
          for (let py = ay1; py <= ay2; py++) { setPx(ax1, py, curCol); setPx(ax2, py, curCol); }
          return g;
        },
        fillCircle(x, y, r) {
          const cx = Math.round(x + ox), cy = Math.round(y + oy), rr = Math.floor(r), r2 = r * r;
          for (let dy = -rr; dy <= rr; dy++) {
            for (let dx = -rr; dx <= rr; dx++) {
              if (dx * dx + dy * dy <= r2) setPx(cx + dx, cy + dy, curCol);
            }
          }
          return g;
        },
        drawCircle(x, y, r) {
          const cx = Math.round(x + ox), cy = Math.round(y + oy);
          let px = Math.round(r), py = 0, err = 1 - px;
          while (px >= py) {
            setPx(cx + px, cy + py, curCol); setPx(cx + py, cy + px, curCol);
            setPx(cx - py, cy + px, curCol); setPx(cx - px, cy + py, curCol);
            setPx(cx - px, cy - py, curCol); setPx(cx - py, cy - px, curCol);
            setPx(cx + py, cy - px, curCol); setPx(cx + px, cy - py, curCol);
            py += 1;
            if (err < 0) err += 2 * py + 1;
            else { px -= 1; err += 2 * (py - px) + 1; }
          }
          return g;
        },
        drawLine() { return g; },
        drawString() { return g; },
        drawImage(img, x, y) {
          drawImageCalls.push({ width: img.width, height: img.height, x, y });
          const isStr = typeof img.buffer === "string";
          const effX = Math.floor(x + ox), effY = Math.floor(y + oy);
          for (let sy = 0; sy < img.height; sy++) {
            const py = effY + sy;
            if (py < 0 || py >= h) continue;
            for (let sx = 0; sx < img.width; sx++) {
              const px = effX + sx;
              if (px < 0 || px >= w) continue;
              const pIdx = sy * img.width + sx;
              const bv = isStr ? (img.buffer.charCodeAt(pIdx >> 2) & 0xff) : img.buffer[pIdx >> 2];
              const col = (bv >> ((3 - (pIdx & 3)) * 2)) & 3;
              if (img.transparent !== undefined && col === img.transparent) continue;
              setPx(px, py, col);
            }
          }
          return g;
        },
      };
      if (enableDirectProbe) {
        g.setPixel = (x, y) => { setPx(Math.floor(x + ox), Math.floor(y + oy), curCol); return g; };
      }
      return g;
    };

    const slices = [];
    const origSpiWrite = mock.sandbox.SPI1.write;
    let curSliceParts = [];
    let curSliceLen = 0;
    mock.sandbox.SPI1.write = (data) => {
      if (mock.sandbox.D21.read() === 0 && data === 0x10) {
        curSliceParts = [];
        curSliceLen = 0;
      } else if (mock.sandbox.D21.read() === 1 && data instanceof Uint8Array && data.byteLength === 2400 && curSliceLen < 4800 && mock.sandbox.Badge.epaperBusy) {
        curSliceParts.push(new Uint8Array(data));
        curSliceLen += data.byteLength;
        if (curSliceLen === 4800) {
          const full = new Uint8Array(4800);
          full.set(curSliceParts[0], 0);
          full.set(curSliceParts[1], 2400);
          slices.push(full);
          curSliceParts = [];
          curSliceLen = 0;
        }
      }
      return origSpiWrite(data);
    };

    mock.storage.write("fugu_sprites.bin", spritesPackBytes);
    mock.storage.write("p_0.img", fvBytes);
    mock.storage.writeJSON("guestbook.json", {
      totalVisitors: 1,
      head: 1,
      entries: [{ num: 1, name: "CachedU8", note: "All 20 slices", slot: 0 }],
    });
    mock.storage.write(".bootcde", BOOT_CODE);
    await mock.connection.write('\x10eval(require("Storage").read(".bootcde"));\n');

    const origShow = mock.sandbox.Badge.showRendering;
    mock.sandbox.Badge.showRendering = (cb) => {
      return origShow((g) => {
        seenU8Instances.push(g._u8);
        cb(g);
      });
    };

    mock.sandbox.FUGU.enqueueRender({ screen: "idle", stage: 0 });
    await mock.advanceTimeAsync(2500);
    await mock.flushMicrotasks();

    assert.equal(slices.length, 20, "Must render all 20 slices");
    const fullBuf = new Uint8Array(20 * 4800);
    for (let s = 0; s < 20; s++) fullBuf.set(slices[s], s * 4800);
    return { fullBuf, drawImageCalls, seenU8Instances, status: mock.sandbox.FUGU._status() };
  }

  const direct = await renderPolyfill20Slices(true);
  const fallback = await renderPolyfill20Slices(false);
  assert.equal(direct.seenU8Instances.length, 40);
  assert.ok(direct.seenU8Instances[0] instanceof Uint8Array);
  for (let i = 1; i < 40; i++) {
    assert.equal(direct.seenU8Instances[i], direct.seenU8Instances[0], `Slice ${i} must reuse cached g._u8`);
  }
  assert.equal(direct.drawImageCalls.length, 0, "Direct 2bpp across all 40 slices must call g.drawImage 0 times");
  assert.deepEqual(direct.fullBuf, fallback.fullBuf, "Direct 2bpp with cached g._u8 must be bit-exact across all 40 slices");
  assert.equal(direct.status.lastRender.ok, true);
  assert.equal(direct.status.lastRender.slices, 40);
});

test("epaper_badge_polyfill.js per-slice watchdog recovers Badge.epaperBusy when slice execution is aborted", async (t) => {
  const mock = createMockBadgeRuntime({
    bootCode: null,
    boot0Code: null,
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    firmwareVersion: "2v29",
    useFakeTimers: true,
    autoStart: false,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());

  let dropNextStepTimer = false;
  const origSetTimeout = mock.sandbox.setTimeout;
  mock.sandbox.setTimeout = (fn, ms) => {
    if (dropNextStepTimer && ms <= 20) {
      dropNextStepTimer = false;
      return 999999;
    }
    return origSetTimeout(fn, ms);
  };

  mock.storage.write(".boot0", POLYFILL_CODE);
  mock.storage.write(".bootcde", BOOT_CODE);
  await mock.connection.write('\x10eval(require("Storage").read(".boot0"));\n');
  await mock.connection.write('\x10global.__FUGU_NO_AUTOSTART__=1;eval(require("Storage").read(".bootcde"));delete global.__FUGU_NO_AUTOSTART__;\n');

  let sliceCall = 0;
  const origShow = mock.sandbox.Badge.showRendering;
  mock.sandbox.Badge.showRendering = (cb) => {
    return origShow((g) => {
      sliceCall += 1;
      if (sliceCall === 2) {
        // Simulate Espruino aborting step() before next step timer schedules, leaving sliceWd armed.
        dropNextStepTimer = true;
      }
      cb(g);
    });
  };

  mock.sandbox.FUGU.enqueueRender({ screen: "idle", stage: 0 });
  await mock.advanceTimeAsync(200);
  assert.equal(sliceCall, 2, "Must have reached slice 2 before aborting step");
  assert.equal(mock.sandbox.Badge.epaperBusy, true, "epaperBusy should be true right after stalled slice");
  assert.equal(mock.sandbox.FUGU._status().renderBusy, true);

  await mock.advanceTimeAsync(15000);
  assert.equal(mock.sandbox.Badge.epaperBusy, false, "Per-slice watchdog must reset Badge.epaperBusy after 15s");
  assert.equal(mock.sandbox.FUGU._status().renderBusy, false, "FUGU renderBusy must recover after slice watchdog fires");
  assert.match(String(mock.sandbox.FUGU._status().lastFault || ""), /slice interrupted/);
});

test("ble_transport.rawWrite rejects after writeTimeoutMs on stalled write and recovers after reconnect", async () => {
  const listeners1 = { data: new Set(), close: new Set() };
  const stalledConn = {
    on(ev, fn) { if (listeners1[ev]) listeners1[ev].add(fn); },
    write(_str, _cb) {
      // Intentionally never invoke cb to simulate stalled USB-Serial endpoint.
    },
    close() { for (const fn of listeners1.close) fn(); },
  };
  const listeners2 = { data: new Set(), close: new Set() };
  const healthyConn = {
    on(ev, fn) { if (listeners2[ev]) listeners2[ev].add(fn); },
    write(str, cb) {
      if (cb) cb();
      const m = str.match(/FUGU\.rpc\((.*)\)/);
      if (m) {
        const req = JSON.parse(m[1]);
        setTimeout(() => {
          for (const fn of listeners2.data) fn(`\x02${JSON.stringify({ ok: true, id: req.id })}\x03`);
        }, 2);
      }
    },
    close() { for (const fn of listeners2.close) fn(); },
  };
  let connIdx = 0;
  const mockUart = {
    ports: [],
    optionsBluetooth: { filters: [] },
    async connectAsync() {
      connIdx += 1;
      return connIdx === 1 ? stalledConn : healthyConn;
    },
  };

  const tx = createBadgeTransport({ uart: mockUart, writeTimeoutMs: 40, rpcTimeoutMs: 100 });
  await tx.connect("serial");

  await assert.rejects(() => tx.rawWrite("stalled\n"), /Badge write timed out after 40ms/);
  const logRes = await tx.fetchDeviceLog({ timeoutMs: 45 });
  assert.equal(logRes.logStatus, "error");
  assert.match(String(logRes.error || ""), /timed out/i);

  await tx.disconnect();
  await tx.connect("serial");
  await tx.rawWrite("recovered\n");
  const pingRes = await tx.rpc("ping");
  assert.equal(pingRes.ok, true);
  await tx.disconnect();
});

test("runConnectedSelfTest fast-fails waitForIdleDiag and Stage 4 on fatal console OOM without waiting renderTimeoutMs", async (t) => {
  setupSelfTestDom(t, { hash: "#install" });
  const appMod = await import(`../js/app.js?fastFailOom=${Date.now()}`);

  // Case 1: OOM during Stage 1 waitForIdleDiag fast-fails immediately and skips Stage 4/5 render stalls.
  let stage1WaitStarted = false;
  appMod.appState.diagBusy = false;
  appMod.appState.gbBusy = false;
  appMod.appState.installBusy = false;
  appMod.appState.consoleLines = [];
  appMod.appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "serial",
    async probeDeviceDiagnostics() {
      if (!stage1WaitStarted) {
        stage1WaitStarted = true;
        setTimeout(() => {
          appMod.appendConsoleLine("Uncaught Error: OUT OF MEMORY at drawScene (:13:48)");
        }, 5);
      }
      return {
        ok: true,
        hasFugu: true,
        fw: "2v29",
        board: "ESP32C3_IDF4",
        mem: { free: 500, total: 3928 },
        free: 300000,
        files: [".boot0", ".bootcde", "fugu_sprites.bin"],
        errFlags: [],
        status: { renderBusy: true, renderCount: 1 },
      };
    },
    async fetchDeviceLog() { return { text: "", lines: [], logStatus: "empty" }; },
  };

  const t0 = Date.now();
  const res1 = await appMod.runConnectedSelfTest({
    autoSetup: false,
    pollIntervalMs: 10,
    renderTimeoutMs: 10000,
    probeTimeoutMs: 500,
    ledSettleMs: 5,
  });
  const elapsed1 = Date.now() - t0;
  assert.ok(elapsed1 < 1500, `Stage 1 waitForIdleDiag must fast-fail on OOM, took ${elapsed1}ms`);
  assert.equal(res1.ok, false);
  const st1Check = res1.checks.find((c) => c.name === "Stage 1: System & Flash Layout");
  assert.equal(st1Check?.status, "FAIL");
  assert.match(st1Check?.detail || "", /OUT OF MEMORY at drawScene/);

  // Case 2: Stage 4 fast-fails immediately when OUT OF MEMORY appears on console after set_pose.
  let poseTriggered = false;
  appMod.appState.consoleLines = [];
  appMod.appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "serial",
    async probeDeviceDiagnostics() {
      if (!poseTriggered) {
        return {
          ok: true,
          hasFugu: true,
          fw: "2v29",
          board: "ESP32C3_IDF4",
          mem: { free: 2500, total: 3928 },
          free: 300000,
          files: [".boot0", ".bootcde", "fugu_sprites.bin"],
          errFlags: [],
          status: { renderBusy: false, renderCount: 1, ledActive: true },
        };
      }
      return {
        ok: true,
        hasFugu: true,
        errFlags: [],
        status: { renderBusy: true, renderCount: 2 },
      };
    },
    async rpc(op) {
      if (op === "set_pose") {
        poseTriggered = true;
        setTimeout(() => {
          appMod.appendConsoleLine("Uncaught Error: OUT OF MEMORY at drawScene (:13:48)");
        }, 5);
      }
      if (op === "wr_start") return { ok: true, slot: 0 };
      if (op === "del_guest") return { ok: true, guestbook: [], guestbookCount: 0, totalVisitors: 0 };
      return { ok: true };
    },
    async sendLedFx() { return true; },
    async uploadGuestbookEntry() {
      poseTriggered = false;
      return { ok: true, num: 1, slot: 0, guestbook: [{ num: 1, name: "__SELFTEST__", slot: 0 }] };
    },
    async fetchDeviceLog() { return { text: "", lines: [], logStatus: "empty" }; },
  };

  const t1 = Date.now();
  const res2 = await appMod.runConnectedSelfTest({
    autoSetup: false,
    pollIntervalMs: 10,
    renderTimeoutMs: 10000,
    probeTimeoutMs: 500,
    ledSettleMs: 5,
  });
  const elapsed2 = Date.now() - t1;
  assert.ok(elapsed2 < 1500, `Stage 4 must fast-fail on console OOM, took ${elapsed2}ms`);
  assert.equal(res2.ok, false);
  const st4Check = res2.checks.find((c) => c.name === "Stage 4: Live E-Ink Render");
  assert.equal(st4Check?.status, "FAIL");
  assert.match(st4Check?.detail || "", /Fatal firmware error on console: .*OUT OF MEMORY at drawScene/);
  appMod.appState.transport = null;
});

test("findFatalConsoleError and runConnectedSelfTest detect OOM when consoleLines is full at MAX_CONSOLE_LINES (200)", async (t) => {
  setupSelfTestDom(t, { hash: "#install" });
  const appMod = await import(`../js/app.js?fullRingBuf=${Date.now()}`);

  appMod.appState.consoleLines = [];
  appMod.appState.consoleLineSeq = 0;
  for (let i = 0; i < 200; i++) {
    appMod.appendConsoleLine(`ok line ${i}`);
  }
  assert.equal(appMod.appState.consoleLines.length, 200);
  assert.equal(appMod.appState.consoleLineSeq, 200);

  const markFull = appMod.appState.consoleLineSeq;
  assert.equal(appMod.findFatalConsoleError(markFull), "");

  // Appending past 200 splices old entries; findFatalConsoleError must still see the new OOM.
  appMod.appendConsoleLine("Uncaught Error: OUT OF MEMORY at drawScene (:13:48)");
  assert.equal(appMod.appState.consoleLines.length, 200);
  assert.equal(appMod.appState.consoleLineSeq, 201);
  assert.match(appMod.findFatalConsoleError(markFull), /OUT OF MEMORY at drawScene/);

  // A mark taken after the OOM must not re-report it even as more benign lines roll the buffer.
  const markAfter = appMod.appState.consoleLineSeq;
  for (let i = 0; i < 5; i++) {
    appMod.appendConsoleLine(`benign after ${i}`);
  }
  assert.equal(appMod.findFatalConsoleError(markAfter), "");

  // End-to-end Stage 1 waitForIdleDiag with full 200-line ring buffer fast-fails on new OOM.
  let stage1Started = false;
  appMod.appState.diagBusy = false;
  appMod.appState.gbBusy = false;
  appMod.appState.installBusy = false;
  appMod.appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "serial",
    async probeDeviceDiagnostics() {
      if (!stage1Started) {
        stage1Started = true;
        setTimeout(() => {
          appMod.appendConsoleLine("Uncaught Error: OUT OF MEMORY at fullRingTest");
        }, 5);
      }
      return {
        ok: true,
        hasFugu: true,
        fw: "2v29",
        board: "ESP32C3_IDF4",
        mem: { free: 500, total: 3928 },
        free: 300000,
        files: [".boot0", ".bootcde", "fugu_sprites.bin"],
        errFlags: [],
        status: { renderBusy: true, renderCount: 1 },
      };
    },
    async fetchDeviceLog() { return { text: "", lines: [], logStatus: "empty" }; },
  };

  const t0 = Date.now();
  const res = await appMod.runConnectedSelfTest({
    autoSetup: false,
    pollIntervalMs: 10,
    renderTimeoutMs: 10000,
    probeTimeoutMs: 500,
    ledSettleMs: 5,
  });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 1500, `Full ring-buffer waitForIdleDiag must fast-fail on OOM, took ${elapsed}ms`);
  const st1Check = res.checks.find((c) => c.name === "Stage 1: System & Flash Layout");
  assert.equal(st1Check?.status, "FAIL");
  assert.match(st1Check?.detail || "", /OUT OF MEMORY at fullRingTest/);
  appMod.appState.transport = null;
});

test("withTimeout consumes late rejection on already-aborted signal and aborted self-test skips Stage 7 UART calls", async (t) => {
  setupSelfTestDom(t, { hash: "#install" });
  const appMod = await import(`../js/app.js?abortGuards=${Date.now()}`);

  // 1. withTimeout early-return on already-aborted signal must not emit unhandledRejection.
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const ac0 = new AbortController();
  ac0.abort();
  let rejectLate;
  const latePromise = new Promise((_res, rej) => { rejectLate = rej; });
  await assert.rejects(
    () => appMod.withTimeout(latePromise, 500, "Aborted op", ac0.signal),
    /Aborted op aborted/
  );
  rejectLate(new Error("late disconnect rejection"));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(unhandled.length, 0, "withTimeout must consume late rejections of already-started promises");

  // 2. Abort during Stage 4 must rethrow and never issue Stage 7 probes or log reads.
  const ac4 = new AbortController();
  let stage4Entered = false;
  let probesAfterAbort4 = 0;
  let logReadsAfterAbort4 = 0;
  appMod.appState.diagBusy = false;
  appMod.appState.gbBusy = false;
  appMod.appState.installBusy = false;
  appMod.appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "serial",
    async probeDeviceDiagnostics() {
      if (ac4.signal.aborted) probesAfterAbort4 += 1;
      return {
        ok: true,
        hasFugu: true,
        fw: "2v29",
        board: "ESP32C3_IDF4",
        mem: { free: 2500, total: 3928 },
        free: 300000,
        files: [".boot0", ".bootcde", "fugu_sprites.bin"],
        errFlags: [],
        status: { renderBusy: stage4Entered, renderCount: 1, ledActive: true },
      };
    },
    async rpc(op) {
      if (op === "set_pose") {
        stage4Entered = true;
        ac4.abort();
      }
      return { ok: true };
    },
    async sendLedFx() { return true; },
    async fetchDeviceLog() {
      if (ac4.signal.aborted) logReadsAfterAbort4 += 1;
      return { text: "", lines: [], logStatus: "empty" };
    },
  };
  const res4 = await appMod.runConnectedSelfTest({
    autoSetup: false,
    signal: ac4.signal,
    pollIntervalMs: 5,
    renderTimeoutMs: 500,
    probeTimeoutMs: 200,
    ledSettleMs: 2,
  });
  assert.equal(res4.ok, false);
  assert.equal(res4.error, "aborted");
  assert.equal(probesAfterAbort4, 0, "Stage 7 must not call probeDeviceDiagnostics after Stage 4 abort");
  assert.equal(logReadsAfterAbort4, 0, "Stage 7 must not call fetchDeviceLog after Stage 4 abort");

  // 3. Abort during Stage 5 must rethrow and never issue Stage 7 probes, del_guest, or log reads.
  const ac5 = new AbortController();
  let probesAfterAbort5 = 0;
  let logReadsAfterAbort5 = 0;
  let delGuestAfterAbort5 = 0;
  appMod.appState.diagBusy = false;
  appMod.appState.gbBusy = false;
  appMod.appState.installBusy = false;
  appMod.appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "serial",
    async probeDeviceDiagnostics() {
      if (ac5.signal.aborted) probesAfterAbort5 += 1;
      return {
        ok: true,
        hasFugu: true,
        fw: "2v29",
        board: "ESP32C3_IDF4",
        mem: { free: 2500, total: 3928 },
        free: 300000,
        files: [".boot0", ".bootcde", "fugu_sprites.bin"],
        errFlags: [],
        status: { renderBusy: false, renderCount: 2, ledActive: true, lastRender: { ok: true } },
      };
    },
    async rpc(op) {
      if (op === "wr_start") return { ok: true, slot: 0 };
      if (op === "del_guest" && ac5.signal.aborted) delGuestAfterAbort5 += 1;
      return { ok: true };
    },
    async sendLedFx() { return true; },
    async uploadGuestbookEntry() {
      ac5.abort();
      return { ok: true, num: 9, slot: 0, guestbook: [{ num: 9, name: "__SELFTEST__", slot: 0 }] };
    },
    async fetchDeviceLog() {
      if (ac5.signal.aborted) logReadsAfterAbort5 += 1;
      return { text: "", lines: [], logStatus: "empty" };
    },
  };
  const res5 = await appMod.runConnectedSelfTest({
    autoSetup: false,
    signal: ac5.signal,
    pollIntervalMs: 5,
    renderTimeoutMs: 500,
    probeTimeoutMs: 200,
    ledSettleMs: 2,
  });
  assert.equal(res5.ok, false);
  assert.equal(res5.error, "aborted");
  assert.equal(delGuestAfterAbort5, 0, "Stage 5 catch must not send del_guest RPC after abort");
  assert.equal(probesAfterAbort5, 0, "Stage 7 must not call probeDeviceDiagnostics after Stage 5 abort");
  assert.equal(logReadsAfterAbort5, 0, "Stage 7 must not call fetchDeviceLog after Stage 5 abort");
  appMod.appState.transport = null;
});

test("probeDeviceDiagnostics bounds rawWrite timeout so stalled write does not head-of-line block recovery for full writeTimeoutMs", async () => {
  const listeners = { data: new Set(), close: new Set() };
  let writeCount = 0;
  const conn = {
    on(ev, fn) { if (listeners[ev]) listeners[ev].add(fn); },
    write(str, cb) {
      writeCount += 1;
      if (writeCount === 1) {
        // Stall first probe write indefinitely; must time out at probe timeoutMs (50ms), not writeTimeoutMs (5000ms).
        return;
      }
      if (cb) cb();
      const m = str.match(/FUGU\.d\((\d+)\)/);
      if (m) {
        const id = Number(m[1]);
        setTimeout(() => {
          for (const fn of listeners.data) fn(`\x02${JSON.stringify({ ok: true, id, hasFugu: true, status: { renderBusy: false } })}\x03`);
        }, 2);
      }
    },
    close() { for (const fn of listeners.close) fn(); },
  };
  const tx = createBadgeTransport({
    customConnection: conn,
    writeTimeoutMs: 5000,
    rpcTimeoutMs: 500,
  });

  const t0 = Date.now();
  const diag = await tx.probeDeviceDiagnostics(50);
  const elapsed = Date.now() - t0;
  assert.equal(diag.ok, true);
  assert.ok(elapsed < 1000, `probeDeviceDiagnostics recovery must not wait for 5000ms writeTimeoutMs, took ${elapsed}ms`);
  assert.ok(writeCount >= 3, "Expected stalled probe, Ctrl-C recovery write, and retry probe");
  await tx.disconnect();
});

test("Build v4: compactBootCode fits <= 76000B budget, compiles cleanly, and preserves ASI/regex/string edge cases", () => {
  const compactedBoot = compactBootCode(BOOT_CODE);
  const compactedPoly = compactBootCode(POLYFILL_CODE);
  assert.ok(
    compactedBoot.length <= 76000,
    `Compacted .bootcde exceeded 76000B budget: ${compactedBoot.length}B`
  );
  assert.ok(compactedBoot.length < BOOT_CODE.length);
  assert.doesNotThrow(() => new vm.Script(compactedBoot));
  assert.doesNotThrow(() => new vm.Script(compactedPoly));

  // ASI restricted productions, prefix/postfix ++/--, regex vs division, char classes, numeric dot, and strings.
  const tricky = [
    "function retUndef() {",
    "  return",
    "  42",
    "}",
    "function incSplit() {",
    "  var a = 1, b = 2",
    "  a",
    "  ++b",
    "  return [a, b]",
    "}",
    "function decSplit() {",
    "  var x = 10",
    "  x",
    "  --x",
    "  return x",
    "}",
    "function regexVsDiv(s, n) {",
    "  var re = /a\\/b[/*]+c/g // trailing comment",
    "  var div = (n + 4) / 2 /* block comment */",
    "  var matched = false",
    "  if (s) matched = /foo\\/bar/.test(s)",
    "  return [re.test('a/b/*c'), div, matched]",
    "}",
    "function stringsAndDot() {",
    "  var s1 = \"x//y/*z*/\\\"ok\"",
    "  var s2 = 'a\\'//b/*c*/'",
    "  var s3 = 42 .toString()",
    "  return [s1, s2, s3]",
    "}",
    "function fnExprVsDecl() {",
    "  var calls = 0",
    "  var f = function() { calls += 1; return function() { calls += 10; }; }",
    "  (function() { calls += 100; })()",
    "  function g() { return 7; }",
    "  (function() { calls += g(); })()",
    "  return [typeof f, calls]",
    "}",
    "RESULT = {",
    "  ret: retUndef(),",
    "  inc: incSplit(),",
    "  dec: decSplit(),",
    "  re: regexVsDiv('foo/bar', 6),",
    "  str: stringsAndDot(),",
    "  fn: fnExprVsDecl(),",
    "};",
  ].join("\n");

  const compactedTricky = compactBootCode(tricky);
  assert.doesNotThrow(() => new vm.Script(compactedTricky));

  const ctxOrig = { RESULT: null };
  const ctxComp = { RESULT: null };
  vm.runInNewContext(tricky, ctxOrig);
  vm.runInNewContext(compactedTricky, ctxComp);
  assert.equal(JSON.stringify(ctxComp.RESULT), JSON.stringify(ctxOrig.RESULT));
  assert.equal(ctxComp.RESULT.ret, undefined, "return\\n42 must remain return undefined");
  assert.deepEqual(Array.from(ctxComp.RESULT.inc), [1, 3], "a\\n++b must not merge into a++");
  assert.equal(ctxComp.RESULT.dec, 9, "x\\n--x must not merge into x--");
  assert.deepEqual(Array.from(ctxComp.RESULT.re), [true, 5, true]);
  assert.deepEqual(Array.from(ctxComp.RESULT.str), ['x//y/*z*/"ok', "a'//b/*c*/", "42"]);
  assert.deepEqual(Array.from(ctxComp.RESULT.fn), ["undefined", 18]);
});

test("Build v4: BTN2 guarantees QR idle stage 0 screen regardless of guestbook count or ambientPose", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(2),
    }))
  );
  for (const cfg of [
    { boardName: "EPAPER_BADGE", omitNativeBadge: false, boot0Code: null, pressState: true },
    { boardName: "ESP32C3_IDF4", omitNativeBadge: true, boot0Code: POLYFILL_CODE, pressState: false },
  ]) {
    const mock = createMockBadgeRuntime({
      bootCode: BOOT_CODE,
      boot0Code: cfg.boot0Code,
      boardName: cfg.boardName,
      omitNativeBadge: cfg.omitNativeBadge,
      firmwareVersion: "2v30",
      useFakeTimers: true,
      autoStart: false,
      noEchoNoise: true,
    });
    t.after(() => mock.destroy());
    mock.storage.write("fugu_sprites.bin", spritesPackBytes);
    mock.storage.writeJSON("state.json", { ambientPose: 2, ambientRemaining: 5 });
    mock.storage.writeJSON("guestbook.json", {
      totalVisitors: 5,
      head: 5,
      entries: [5, 4, 3, 2, 1].map((n) => ({ num: n, name: `Guest${n}`, note: `Hi ${n}`, slot: null, sticker: "happy-fugu" })),
    });
    mock.sandbox.FUGU.start();
    await mock.advanceTimeAsync(2000);
    mock.log.renders.length = 0;

    // Trigger BTN2 via hardware watch edge matching board polarity.
    const btn2Pin = mock.sandbox.D2 !== undefined ? mock.sandbox.D2 : mock.sandbox.BTN2;
    const fired = mock.emitWatchEdge(btn2Pin, cfg.pressState);
    assert.equal(fired, 1, `BTN2 watch must fire on ${cfg.boardName}`);
    await mock.advanceTimeAsync(2000);

    assert.equal(mock.sandbox.FUGU._status().mode, "ble");
    assert.ok(mock.log.renders.length >= 1);
    const r = mock.log.renders[mock.log.renders.length - 1];
    assert.ok(r.textEntries.some((e) => e.text.includes("PROJECT FUGU * REEF BADGE")), "BTN2 must always render idle stage 0");
    assert.ok(r.textEntries.some((e) => e.text.includes("Sign & Play on Phone")));
    assert.ok(r.textEntries.some((e) => e.text.includes("googlechromelabs.github.io/fugu-badge")));
    assert.equal(
      r.ops.some((o) => o[0] === "drawRect" && o[1] === 386 && o[2] === 352 && o[3] === 484 && o[4] === 450),
      true,
      "BTN2 idle stage 0 must draw mod=3 QR at (386, 352)"
    );
  }
});

test("Build v4: BTN1 short vs 1s+ long-press Leaderboard (both boards, debounce, orphan release, teardown/sleep reset) + Top-3 archive scan & Hub button", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(2),
    }))
  );

  for (const cfg of [
    { boardName: "EPAPER_BADGE", omitNativeBadge: false, boot0Code: null, pressState: true, releaseState: false },
    { boardName: "ESP32C3_IDF4", omitNativeBadge: true, boot0Code: POLYFILL_CODE, pressState: false, releaseState: true },
  ]) {
    const mock = createMockBadgeRuntime({
      bootCode: BOOT_CODE,
      boot0Code: cfg.boot0Code,
      boardName: cfg.boardName,
      omitNativeBadge: cfg.omitNativeBadge,
      firmwareVersion: "2v30",
      useFakeTimers: true,
      autoStart: false,
      noEchoNoise: true,
    });
    t.after(() => mock.destroy());
    mock.storage.write("fugu_sprites.bin", spritesPackBytes);
    mock.storage.writeJSON("guestbook.json", {
      totalVisitors: 2,
      head: 2,
      entries: [
        { num: 2, name: "Two", note: "Second", slot: null, sticker: "starfish" },
        { num: 1, name: "One", note: "First", slot: null, sticker: "crab" },
      ],
    });
    mock.sandbox.FUGU.start();
    await mock.advanceTimeAsync(2000);
    mock.log.renders.length = 0;

    const btn1Pin = mock.sandbox.D3 !== undefined ? mock.sandbox.D3 : mock.sandbox.BTN1;

    // 1. Orphan release without prior press is silently suppressed.
    mock.emitWatchEdge(btn1Pin, cfg.releaseState);
    await mock.advanceTimeAsync(500);
    assert.equal(mock.log.renders.length, 0, `Orphan release on ${cfg.boardName} must not trigger render`);

    // 2. Short press (50ms hold < 250ms debounce): release is NEVER debounced out and triggers pair/pose flip.
    const shortDone = mock.pressBtn1(50);
    await mock.advanceTimeAsync(60);
    await shortDone;
    await mock.advanceTimeAsync(1500);
    assert.equal(mock.log.renders.length, 1, `Short press on ${cfg.boardName} must trigger 1 render`);
    assert.equal(
      mock.log.renders[0].textEntries.some((e) => e.text === "FUGU REEF LEADERBOARD"),
      false,
      "Short press must not open leaderboard"
    );

    // 3. 250ms press-only debounce suppresses rapid second press within 100ms.
    mock.log.renders.length = 0;
    mock.emitWatchEdge(btn1Pin, cfg.pressState);
    await mock.advanceTimeAsync(40);
    mock.emitWatchEdge(btn1Pin, cfg.releaseState);
    await mock.advanceTimeAsync(80); // 120ms since press 1 (< 250ms)
    mock.emitWatchEdge(btn1Pin, cfg.pressState); // debounced!
    await mock.advanceTimeAsync(40);
    mock.emitWatchEdge(btn1Pin, cfg.releaseState); // orphan since press was debounced!
    await mock.advanceTimeAsync(1500);
    assert.equal(mock.log.renders.length, 1, `Second press within 250ms on ${cfg.boardName} must be debounced`);

    // 4. 1000ms+ long press fires Leaderboard immediately while held, and subsequent release does NOT fire short press!
    await mock.advanceTimeAsync(300);
    mock.log.renders.length = 0;
    mock.emitWatchEdge(btn1Pin, cfg.pressState);
    await mock.advanceTimeAsync(990);
    assert.equal(mock.log.renders.length, 0, "Hold < 1000ms must not fire leaderboard yet");
    await mock.advanceTimeAsync(20); // crosses 1000ms while still held
    await mock.advanceTimeAsync(1500);
    assert.equal(mock.log.renders.length, 1, `1000ms hold on ${cfg.boardName} must fire leaderboard immediately`);
    assert.ok(
      mock.log.renders[0].textEntries.some((e) => e.text === "FUGU REEF LEADERBOARD"),
      `Long press on ${cfg.boardName} must render FUGU REEF LEADERBOARD`
    );
    assert.ok(
      mock.log.renders[0].textEntries.some((e) => e.text === "REEF MEMORY"),
      `Leaderboard on ${cfg.boardName} must render REEF MEMORY panel`
    );
    assert.ok(
      mock.log.renders[0].textEntries.some((e) => e.text === "BEST STREAK"),
      `Leaderboard on ${cfg.boardName} must render BEST STREAK`
    );
    assert.ok(
      mock.log.renders[0].textEntries.some((e) => e.text === "googlechromelabs.github.io/fugu-badge"),
      `Leaderboard on ${cfg.boardName} must render GoogleChromeLabs URL`
    );
    // Releasing after long press must NOT queue another short-press render.
    mock.emitWatchEdge(btn1Pin, cfg.releaseState);
    await mock.advanceTimeAsync(1500);
    assert.equal(mock.log.renders.length, 1, "Release after long-press must not trigger duplicate short-press render");

    // 5. teardown() while button is held cancels btn1HoldTimer and resets held state.
    mock.log.renders.length = 0;
    mock.emitWatchEdge(btn1Pin, cfg.pressState);
    await mock.advanceTimeAsync(400);
    mock.sandbox.FUGU._teardown();
    await mock.advanceTimeAsync(1500);
    assert.equal(mock.log.renders.length, 0, "teardown() must cancel in-flight BTN1 long-press timer");
  }

  // 6. deepSleepFor() while button is held cancels btn1HoldTimer (tested on 2v30 timed deepSleep).
  const sleepMock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    boardName: "EPAPER_BADGE",
    useFakeTimers: true,
    autoStart: false,
    noEchoNoise: true,
  });
  t.after(() => sleepMock.destroy());
  sleepMock.storage.write("fugu_sprites.bin", spritesPackBytes);
  sleepMock.storage.writeJSON("state.json", { ambientRemaining: 0 });
  sleepMock.sandbox.FUGU.start();
  await sleepMock.advanceTimeAsync(2000);
  sleepMock.log.renders.length = 0;
  sleepMock.emitWatchEdge(sleepMock.D3, true); // hold BTN1 down
  await sleepMock.advanceTimeAsync(400);
  sleepMock.sandbox.FUGU.stepAmbientSleep(); // ambientRemaining=0 -> sleep -> deepSleepFor(0)
  await sleepMock.advanceTimeAsync(1500);
  assert.equal(
    sleepMock.log.renders.some((r) => r.textEntries.some((e) => e.text === "FUGU REEF LEADERBOARD")),
    false,
    "deepSleepFor() must cancel pending BTN1 long-press hold timer"
  );

  // 7. Leaderboard layout & Top-3 scanning across BOTH hot guestbook.json AND cold gb_archive.json (plus empty fallback).
  const lbMock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: false,
    slicedRendering: true,
    noEchoNoise: true,
  });
  t.after(() => lbMock.destroy());
  lbMock.storage.write("fugu_sprites.bin", spritesPackBytes);
  lbMock.sandbox.FUGU.start();
  await lbMock.advanceTimeAsync(2000);

  // Empty leaderboard fallback strings
  lbMock.log.renders.length = 0;
  lbMock.sandbox.FUGU.enqueueRender({ screen: "leaderboard" });
  await lbMock.advanceTimeAsync(2000);
  const emptyLb = lbMock.log.renders[lbMock.log.renders.length - 1];
  assert.ok(emptyLb.textEntries.some((e) => e.text === "FUGU REEF LEADERBOARD"));
  assert.ok(emptyLb.textEntries.some((e) => e.text === "No streaks saved yet!"));
  assert.ok(emptyLb.textEntries.some((e) => e.text === "No pearls banked yet!"));
  assert.ok(emptyLb.textEntries.some((e) => e.text === "Hold BTN1 1s+ for scores"));
  assert.equal(
    emptyLb.ops.some((o) => o[0] === "drawRect" && o[1] === 688 && o[2] === 358 && o[3] === 786 && o[4] === 456),
    true,
    "Leaderboard must draw mod=3 QR at (688, 358)"
  );
  const trophyStrips = emptyLb.imageEntries.filter((e) => e.width === 132 && e.x === 16);
  assert.equal(trophyStrips.reduce((s, e) => s + e.height, 0), 132, "Leaderboard must draw 1.5x (132x132) trophy Fugu at x=16");

  // Seed hot + archive entries testing all Reef Memory & Pearls tie-breakers
  lbMock.storage.writeJSON("state.json", { bestMemory: 12, bestMemoryHolder: "ArchChamp", bestPearls: 19, bestHolder: "ArchChamp" });
  lbMock.storage.writeJSON("guestbook.json", {
    totalVisitors: 5,
    head: 5,
    archiveCount: 2,
    entries: [
      { num: 5, name: "TieHigh", note: "Tie newer", slot: null, sticker: "crab", bestMemory: 7, bestPearls: 12 },
      { num: 4, name: "TieLow", note: "Tie older", slot: null, sticker: "crab", bestMemory: 7, bestPearls: 12 },
      { num: 3, name: "HotMid", note: "Mid", slot: null, sticker: "starfish", bestMemory: 5, bestPearls: 15 },
    ],
  });
  lbMock.storage.writeJSON("gb_archive.json", [
    { num: 2, name: "ArchChamp", note: "Archived #1", slot: null, sticker: "happy-fugu", bestMemory: 12, bestPearls: 19 },
    { num: 1, name: "Fourth", note: "Outside top 3", slot: null, sticker: "happy-fugu", bestMemory: 2, bestPearls: 5 },
  ]);
  lbMock.log.renders.length = 0;
  lbMock.sandbox.FUGU.enqueueRender({ screen: "leaderboard" });
  await lbMock.advanceTimeAsync(2000);
  const fullLb = lbMock.log.renders[lbMock.log.renders.length - 1];
  const texts = fullLb.textEntries.map((e) => e.text);
  assert.ok(texts.includes("12 (ArchChamp)"));
  assert.ok(texts.includes("19 (ArchChamp)"));
  assert.ok(texts.includes("1. ARCHCHAMP  12 Streak"), `Expected archived #1 Reef Memory, got ${JSON.stringify(texts)}`);
  assert.ok(texts.includes("2. TIEHIGH  7 Streak"), "Newer guest num tie-breaker must rank TieHigh #2 for Reef Memory");
  assert.ok(texts.includes("3. TIELOW  7 Streak"));
  assert.equal(texts.some((s) => s.includes("FOURTH")), false, "4th-ranked player must not appear in Top 3");
  assert.ok(texts.includes("1. ARCHCHAMP  19 Pearls"));
  assert.ok(texts.includes("2. HOTMID  15 Pearls"));
  assert.ok(texts.includes("3. TIEHIGH  12 Pearls"), "Newer guest num tie-breaker must rank TieHigh ahead of TieLow for Pearls");

  // 8. Hub Leaderboard button markup & wireEvents RPC dispatch
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  assert.match(html, /data-screen="leaderboard"[^>]*>Show Leaderboard<\/button>/);
  const lbBtn = {
    dataset: { screen: "leaderboard" },
    textContent: "Show Leaderboard",
    listeners: new Map(),
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, []);
      this.listeners.get(ev).push(fn);
    },
    async click() {
      for (const fn of this.listeners.get("click") || []) await fn();
    },
  };
  setupSelfTestDom(t, {
    hash: "#hub",
    querySelectorAllMap: new Map([["[data-screen]", [lbBtn]]]),
  });
  const appMod = await import(`../js/app.js?hubLbBtn=${Date.now()}`);
  const rpcCalls = [];
  appMod.appState.transport = {
    isConnected: () => true,
    async rpc(op, payload) {
      rpcCalls.push({ op, payload });
      return { ok: true };
    },
  };
  appMod.wireEvents();
  await lbBtn.click();
  assert.deepEqual(rpcCalls, [{ op: "set_pose", payload: { screen: "leaderboard", stage: 0 } }]);
  appMod.appState.transport = null;
});

test("Build v4: singleDeck Fisher-Yates shuffle avoids repeats across full deck, prevents boundary back-to-back, prunes on del_guest, and updates shake copy", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(2),
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: false,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  mock.storage.writeJSON("guestbook.json", {
    totalVisitors: 5,
    head: 5,
    entries: [5, 4, 3, 2, 1].map((n) => ({ num: n, name: `Vis${n}`, note: `Note ${n}`, slot: null, sticker: "happy-fugu" })),
  });
  mock.sandbox.FUGU.start();
  await mock.advanceTimeAsync(2000);

  const tx = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2500 });
  const firstCycle = [];
  for (let i = 0; i < 5; i++) {
    mock.log.renders.length = 0;
    await tx.rpc("set_pose", { screen: "puff" });
    await mock.advanceTimeAsync(500);
    const st = mock.getState();
    firstCycle.push(st.lastSingle);
  }
  assert.equal(new Set(firstCycle).size, 5, `5 draws must visit all 5 unique guests without repeat (got ${JSON.stringify(firstCycle)})`);
  assert.deepEqual(firstCycle.slice().sort((a, b) => a - b), [1, 2, 3, 4, 5]);
  assert.equal(mock.getState().singleDeck.length, 0, "Deck must be empty after full cycle");

  // 6th draw refills deck and avoids repeating the 5th draw back-to-back.
  const prevLast = firstCycle[4];
  await tx.rpc("set_pose", { screen: "puff" });
  await mock.advanceTimeAsync(500);
  const stAfterRefill = mock.getState();
  assert.notEqual(stAfterRefill.lastSingle, prevLast, "Refilled singleDeck must not repeat lastSingle back-to-back");
  assert.equal(stAfterRefill.singleDeck.length, 4);

  // del_guest prunes deleted num from singleDeck and clears lastSingle when matching.
  const queuedNum = stAfterRefill.singleDeck[0];
  const currentLast = stAfterRefill.lastSingle;
  await tx.rpc("del_guest", { num: queuedNum, skipRender: 1 });
  assert.equal(mock.getState().singleDeck.includes(queuedNum), false, "del_guest must prune deleted guest from singleDeck");
  await tx.rpc("del_guest", { num: currentLast, skipRender: 1 });
  assert.equal(mock.getState().lastSingle, null, "del_guest of lastSingle must clear lastSingle to null");

  // Hardware shake uses singleDeck and renders "Puff #1" + "Reef tank was shaken!" with zero "KX022".
  mock.log.renders.length = 0;
  mock.setAccel([2.3, 0, 0]);
  await mock.advanceTimeAsync(300);
  const shakeRender = mock.log.renders[mock.log.renders.length - 1];
  assert.ok(shakeRender.texts.includes("Puff #1"));
  assert.ok(shakeRender.texts.includes("Reef tank was shaken!"));
  assert.equal(shakeRender.texts.some((s) => s.includes("KX022")), false);
  assert.ok([1, 2, 3, 4, 5].includes(mock.getState().lastSingle));
});

test("Build v4: pair layout 5-slot 1.5x (132x132) Fugu with flipX & zero vertical seams across 20 slices + top/bottom mod=3 QR", async (t) => {
  // Asymmetric opaque 88x88 sprite 0: left half (x < 44) = Red (3), right half (x >= 44) = Yellow (2).
  const asymFugu = new Uint8Array(SPRITE_SIZE * SPRITE_SIZE);
  for (let y = 0; y < SPRITE_SIZE; y++) {
    for (let x = 0; x < SPRITE_SIZE; x++) {
      asymFugu[y * SPRITE_SIZE + x] = x < 44 ? 3 : 2;
    }
  }
  const whiteStickers = new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(1);
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, (_, k) => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: k === 0 ? asymFugu : whiteStickers,
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    boot0Code: POLYFILL_CODE,
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    firmwareVersion: "2v29",
    useFakeTimers: true,
    autoStart: false,
    slicedRendering: true,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  mock.storage.writeJSON("guestbook.json", {
    totalVisitors: 2,
    head: 2,
    entries: [
      { num: 2, name: "Left", note: "Card A", slot: null, sticker: "happy-fugu" },
      { num: 1, name: "Right", note: "Card B", slot: null, sticker: "starfish" },
    ],
  });
  mock.sandbox.FUGU.start();
  await mock.advanceTimeAsync(2000);
  const tx = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2500 });

  const cases = [
    { fuguSlot: 0, qrTop: true, flipX: false, expFx: 336, expFy: 260, expQrY: 40 },
    { fuguSlot: 0, qrTop: false, flipX: true, expFx: 336, expFy: 40, expQrY: 293 },
    { fuguSlot: 1, qrTop: true, flipX: false, expFx: 0, expFy: 40, expQrY: 40 },
    { fuguSlot: 2, qrTop: false, flipX: true, expFx: 668, expFy: 40, expQrY: 293 },
    { fuguSlot: 3, qrTop: true, flipX: true, expFx: 0, expFy: 260, expQrY: 40 },
    { fuguSlot: 4, qrTop: false, flipX: false, expFx: 668, expFy: 260, expQrY: 293 },
  ];

  for (const c of cases) {
    mock.log.renders.length = 0;
    await tx.rpc("show_guest", { screen: "pair", num: 2, num2: 1, fuguSlot: c.fuguSlot, qrTop: c.qrTop, flipX: c.flipX });
    await mock.advanceTimeAsync(2000);
    const r = mock.log.renders[mock.log.renders.length - 1];
    assert.equal(r.sliceOps.length, 40);

    // Check mod=3 QR (99x99) at (350, expQrY) with black finder pixel at (+6, +6).
    assert.equal(
      r.ops.some((o) => o[0] === "drawRect" && o[1] === 350 && o[2] === c.expQrY && o[3] === 448 && o[4] === c.expQrY + 98),
      true,
      `QR border mismatch for slot ${c.fuguSlot} qrTop=${c.qrTop}`
    );
    assert.equal(r.framebuffer[(c.expQrY + 6) * 800 + (350 + 6)], 0, "QR top-left finder must paint black");

    // Check EVERY SINGLE ROW dy=0..131 of the 1.5x (132x132) Fugu for zero vertical seams AND exact flipX mirroring.
    const leftExpected = c.flipX ? 2 : 3;
    const rightExpected = c.flipX ? 3 : 2;
    for (let dy = 0; dy < 132; dy++) {
      const py = c.expFy + dy;
      assert.equal(
        r.framebuffer[py * 800 + (c.expFx + 10)],
        leftExpected,
        `Vertical seam or flipX error on left half at slot=${c.fuguSlot} flipX=${c.flipX} dy=${dy}`
      );
      assert.equal(
        r.framebuffer[py * 800 + (c.expFx + 120)],
        rightExpected,
        `Vertical seam or flipX error on right half at slot=${c.fuguSlot} flipX=${c.flipX} dy=${dy}`
      );
    }
  }
});

test("Build v4: LED animations cover 75ms upload active-tip throb, btn1_long Gold/Coral double-flash, and puff/puff_burst Red/Yellow random strobe", async (t) => {
  const frames = [];
  const mock = createMockBadgeRuntime({
    bootCode: null,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: false,
    noEchoNoise: true,
    onLedWrite: (arr, on) => frames.push({ arr: new Uint8Array(arr), on }),
  });
  t.after(() => mock.destroy());

  const uploadIntervals = [];
  const uploadTimeouts75 = [];
  const origSetI = mock.sandbox.setInterval;
  const origSetT = mock.sandbox.setTimeout;
  mock.sandbox.setInterval = (fn, ms) => {
    uploadIntervals.push(ms);
    return origSetI(fn, ms);
  };
  mock.sandbox.setTimeout = (fn, ms) => {
    if (ms === 75) uploadTimeouts75.push(ms);
    return origSetT(fn, ms);
  };

  mock.storage.write(".bootcde", BOOT_CODE);
  await mock.connection.write('\x10eval(require("Storage").read(".bootcde"));\n');
  mock.sandbox.FUGU.start();
  await mock.advanceTimeAsync(6000);

  const tx = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2500 });

  // 1. 75ms upload LED active-tip throb (self-rescheduling setTimeout(75), zero setInterval)
  uploadIntervals.length = 0;
  uploadTimeouts75.length = 0;
  frames.length = 0;
  await tx.rpc("wr_start", { name: "porthole", size: PORTHOLE_BYTES, direct: 1 });
  // Stream 42 chunks (16128/30980 = 52% -> full = 4, active tip = arc index 4 -> physical LED 5, GRB offset 15..17)
  const chunkB64 = Buffer.alloc(384, 0xaa).toString("base64");
  for (let i = 0; i < 42; i++) {
    mock.sandbox.FUGU.wr(i * 384, chunkB64, 384);
  }
  assert.equal(uploadIntervals.length, 0, "Upload LED throb must use self-rescheduling setTimeout(75), zero setInterval");
  frames.length = 0;
  await mock.advanceTimeAsync(450);
  assert.ok(uploadTimeouts75.length >= 6, `Expected >= 6 75ms upload throb ticks, got ${uploadTimeouts75.length}`);
  const activeTipVals = new Set();
  const completedArc0Vals = new Set();
  for (const f of frames) {
    if (!f.on) continue;
    // ARC_IDX[0] = 1 -> bytes 3..5 (G, R, B); ARC_IDX[4] = 5 -> bytes 15..17; ARC_IDX[7] = 8 -> bytes 24..26
    completedArc0Vals.add(`${f.arr[3]},${f.arr[4]},${f.arr[5]}`);
    activeTipVals.add(`${f.arr[15]},${f.arr[16]},${f.arr[17]}`);
    assert.deepEqual([f.arr[24], f.arr[25], f.arr[26]], [14, 4, 24], "Unreached upload LEDs must stay dim ocean base");
  }
  assert.equal(completedArc0Vals.size, 1, "Completed upload LEDs must remain steady teal-green");
  assert.ok(activeTipVals.size >= 3, `Active tip LED must throb dynamically across 75ms ticks, got ${activeTipVals.size} states`);
  await tx.rpc("wr_abort");
  assert.equal(mock.sandbox.Badge.ledOn, false, "wr_abort must turn upload LEDs off");

  // 2. btn1_long Gold/Coral alternating double-flash (0..600ms) + burst (600..1600ms)
  frames.length = 0;
  mock.sandbox.FUGU.fx("btn1_long");
  await mock.advanceTimeAsync(90); // phase 0 (< 300ms)
  const phase0 = frames[frames.length - 1].arr;
  // Physical LED 1 (arc 0, even): Gold -> G=195*lv*0.82, R=255*lv*0.82, B=20*lv*0.82 -> R > G > B
  // Physical LED 2 (arc 1, odd):  Coral -> G=60*lv*0.82, R=255*lv*0.82, B=120*lv*0.82 -> R > B > G
  assert.ok(phase0[4] > phase0[3] && phase0[3] > phase0[5], `btn1_long phase 0 arc[0] must be Gold (G=${phase0[3]},R=${phase0[4]},B=${phase0[5]})`);
  assert.ok(phase0[7] > phase0[8] && phase0[8] > phase0[6], `btn1_long phase 0 arc[1] must be Coral (G=${phase0[6]},R=${phase0[7]},B=${phase0[8]})`);

  await mock.advanceTimeAsync(300); // el = 390ms -> phase 1 flipped (>= 300ms && < 600ms)
  const phase1 = frames[frames.length - 1].arr;
  assert.ok(phase1[4] > phase1[5] && phase1[5] > phase1[3], `btn1_long phase 1 arc[0] must flip to Coral (G=${phase1[3]},R=${phase1[4]},B=${phase1[5]})`);
  assert.ok(phase1[7] > phase1[6] && phase1[6] > phase1[8], `btn1_long phase 1 arc[1] must flip to Gold (G=${phase1[6]},R=${phase1[7]},B=${phase1[8]})`);

  await mock.advanceTimeAsync(1300); // past 1600ms
  assert.equal(mock.sandbox.Badge.ledOn, false, "btn1_long must turn LEDs off after 1600ms");

  // 3. puff & puff_burst Red/Yellow alternating random warning strobe (zero blue channel!)
  for (const kind of ["puff", "puff_burst"]) {
    frames.length = 0;
    mock.sandbox.FUGU.fx(kind);
    await mock.advanceTimeAsync(480);
    const onFrames = frames.filter((f) => f.on);
    assert.ok(onFrames.length >= 6, `Expected >= 6 frames for ${kind}`);
    let sawRed = false;
    let sawYellow = false;
    for (const f of onFrames) {
      for (let arc = 0; arc < 8; arc++) {
        const off = (arc + 1) * 3;
        const g = f.arr[off], r = f.arr[off + 1], b = f.arr[off + 2];
        assert.equal(b, 0, `${kind} warning strobe must have B=0`);
        assert.ok(r > 0, `${kind} warning strobe must keep R>0`);
        if (g < r * 0.25) sawRed = true;
        if (g > r * 0.6) sawYellow = true;
      }
    }
    assert.equal(sawRed && sawYellow, true, `${kind} strobe must alternate Red and Yellow LEDs`);
    await mock.advanceTimeAsync(2500);
    assert.equal(mock.sandbox.Badge.ledOn, false, `${kind} strobe must turn off cleanly after 2800ms`);
  }
});

test("Build v4: Don't Puff! right-click flagging renders nautical warning buoy SVG, prevents contextmenu, updates aria-label, and unflags cleanly", async (t) => {
  const { elMap, documentObj } = setupSelfTestDom(t, { hash: "#dont-puff" });
  const appMod = await import(`../js/app.js?dpBuoySvg=${Date.now()}`);

  // Direct createNauticalBuoySvg unit verification
  const directSvg = appMod.createNauticalBuoySvg(documentObj);
  assert.ok(directSvg);
  assert.equal(directSvg.namespaceURI, "http://www.w3.org/2000/svg");
  assert.equal(directSvg.tagName, "SVG");
  assert.equal(directSvg.getAttribute("viewBox"), "0 0 40 40");
  assert.equal(directSvg.getAttribute("class"), "dp-buoy-svg");
  assert.equal(directSvg.getAttribute("aria-hidden"), "true");
  assert.ok(directSvg.children.length >= 8, "Nautical buoy SVG must include mast, pennant, striped body, and waves");

  // Full renderDontPuff right-click toggle lifecycle
  appMod.renderDontPuff();
  const board = elMap.get("dp-board");
  assert.equal(board.children.length, 25);
  const cell0 = board.children[0];
  assert.equal(cell0.dataset.state, "closed");

  let preventCount = 0;
  await cell0.emit("contextmenu", { preventDefault() { preventCount += 1; } });
  assert.equal(preventCount, 1, "contextmenu handler must call preventDefault()");
  assert.equal(cell0.dataset.state, "flagged");
  assert.equal(cell0.children.length, 1);
  assert.equal(cell0.children[0].tagName, "SVG");
  assert.equal(cell0.children[0].getAttribute("class"), "dp-buoy-svg");
  assert.equal(cell0.getAttribute("aria-label"), "Row 1, Column 1, flagged with nautical buoy");
  assert.equal(elMap.get("dp-flags").textContent, "Flags: 1 / 5");

  // Right-click again unflags cleanly back to closed clam
  await cell0.emit("contextmenu", { preventDefault() { preventCount += 1; } });
  assert.equal(preventCount, 2);
  assert.equal(cell0.dataset.state, "closed");
  assert.equal(cell0.textContent, "");
  assert.equal(cell0.getAttribute("aria-label"), "Row 1 Column 1: Closed clam");
  assert.equal(elMap.get("dp-flags").textContent, "Flags: 0 / 5");
});

test("Build v4: Camera auto-off triggers on route leave, visibilitychange (document.hidden), and pagehide while preserving photoCaptured", async (t) => {
  const { elMap, windowObj, documentObj } = setupSelfTestDom(t, { hash: "#guestbook" });
  const appMod = await import(`../js/app.js?camAutoOff=${Date.now()}`);
  appMod.wireEvents();

  function armCamera() {
    let stops = 0;
    const track1 = { stop() { stops += 1; } };
    const track2 = { stop() { stops += 1; } };
    appMod.appState.route = "guestbook";
    appMod.appState.cameraStream = { getTracks: () => [track1, track2] };
    appMod.appState.photoCaptured = true;
    elMap.get("btn-start-camera").textContent = "Turn off Camera";
    elMap.get("video-placeholder").hidden = true;
    return () => stops;
  }

  // 1. Navigating away from #guestbook stops all camera tracks while keeping photoCaptured=true.
  const stops1 = armCamera();
  appMod.applyRoute("hub");
  assert.equal(stops1(), 2, "applyRoute('hub') must stop all active camera tracks");
  assert.equal(appMod.appState.cameraStream, null);
  assert.equal(appMod.appState.photoCaptured, true, "Route leave must preserve photoCaptured");
  assert.equal(elMap.get("btn-start-camera").textContent, "Turn on Camera");
  assert.equal(elMap.get("video-placeholder").hidden, false);

  // 2. visibilitychange only stops camera when document.hidden is true.
  const stops2 = armCamera();
  documentObj.hidden = false;
  await documentObj.emit("visibilitychange");
  assert.equal(stops2(), 0, "visibilitychange with document.hidden=false must keep camera active");
  assert.ok(appMod.appState.cameraStream !== null);
  documentObj.hidden = true;
  await documentObj.emit("visibilitychange");
  assert.equal(stops2(), 2, "visibilitychange with document.hidden=true must stop camera tracks");
  assert.equal(appMod.appState.cameraStream, null);
  assert.equal(appMod.appState.photoCaptured, true, "visibilitychange must preserve photoCaptured");
  documentObj.hidden = false;

  // 3. window pagehide stops camera tracks while preserving photoCaptured.
  const stops3 = armCamera();
  await windowObj.emit("pagehide");
  assert.equal(stops3(), 2, "pagehide must stop all active camera tracks");
  assert.equal(appMod.appState.cameraStream, null);
  assert.equal(appMod.appState.photoCaptured, true, "pagehide must preserve photoCaptured");
});

test("Build v4: Seamless edit-adjust-resend, bit-exact readBadgePhoto(slot), 0-bezel-bleed reconstructSoftPortraitFromIndices, and loadGuestbookEntryPhoto slider reset", async (t) => {
  // 1. reconstructSoftPortraitFromIndices radial clamp prevents any bezel bleed into aperture or outer ring.
  const pureBlackInsideRedYellowBezel = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE);
  const cx = (PORTHOLE_SIZE - 1) / 2;
  const cy = (PORTHOLE_SIZE - 1) / 2;
  for (let y = 0; y < PORTHOLE_SIZE; y++) {
    for (let x = 0; x < PORTHOLE_SIZE; x++) {
      const r = Math.hypot(x - cx, y - cy);
      pureBlackInsideRedYellowBezel[y * PORTHOLE_SIZE + x] = r <= 134 ? 0 : (((x + y) & 1) ? 3 : 2);
    }
  }
  const reconNoBleed = reconstructSoftPortraitFromIndices(pureBlackInsideRedYellowBezel, PORTHOLE_SIZE, PORTHOLE_SIZE, { framed: true });
  assert.equal(reconNoBleed.width, PORTHOLE_SIZE);
  assert.equal(reconNoBleed.height, PORTHOLE_SIZE);
  for (let p = 0; p < PORTHOLE_SIZE * PORTHOLE_SIZE; p++) {
    assert.equal(reconNoBleed.rgba[p * 4], 0, `Red bezel bleed detected at pixel ${p}`);
    assert.equal(reconNoBleed.rgba[p * 4 + 1], 0, `Green bezel bleed detected at pixel ${p}`);
    assert.equal(reconNoBleed.rgba[p * 4 + 2], 0, `Blue bezel bleed detected at pixel ${p}`);
    assert.equal(reconNoBleed.rgba[p * 4 + 3], 255);
  }
  // Softening blur converts black/white dither checkerboard inside aperture into smooth mid-gray.
  const checkerIdx = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE);
  for (let y = 0; y < PORTHOLE_SIZE; y++) {
    for (let x = 0; x < PORTHOLE_SIZE; x++) {
      checkerIdx[y * PORTHOLE_SIZE + x] = (x + y) & 1;
    }
  }
  const reconSoft = reconstructSoftPortraitFromIndices(checkerIdx, PORTHOLE_SIZE, PORTHOLE_SIZE, { framed: true, radius: 2 });
  const centerOff = (176 * PORTHOLE_SIZE + 176) * 4;
  assert.ok(reconSoft.rgba[centerOff] > 90 && reconSoft.rgba[centerOff] < 165, `Expected softened mid-gray center, got ${reconSoft.rgba[centerOff]}`);

  // 2. readBadgePhoto(slot) bit-exact read-back against real mock runtime + missing/legacy-FP rejection.
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(2),
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  const tx = createBadgeTransport({ customConnection: mock.connection, rpcTimeoutMs: 2500, ackTimeoutMs: 1000 });

  const patternIdx = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE);
  for (let y = 0; y < PORTHOLE_SIZE; y++) {
    for (let x = 0; x < PORTHOLE_SIZE; x++) {
      patternIdx[y * PORTHOLE_SIZE + x] = ((x * 3 + y * 7) ^ (x >> 3)) & 3;
    }
  }
  const upRes = await tx.uploadGuestbookEntry({ name: "Ada", note: "Original", indices: patternIdx });
  assert.equal(upRes.ok, true);
  assert.equal(upRes.slot, 0);

  const progEvents = [];
  const rb = await tx.readBadgePhoto(0, { onProgress: (done, total) => progEvents.push([done, total]) });
  assert.equal(rb.slot, 0);
  assert.equal(rb.width, PORTHOLE_SIZE);
  assert.equal(rb.height, PORTHOLE_SIZE);
  assert.equal(rb.framed, true);
  assert.equal(rb.bytes.length, PORTHOLE_BYTES);
  assert.deepEqual(Array.from(rb.indices), Array.from(patternIdx));
  assert.ok(progEvents.length >= 2 && progEvents[progEvents.length - 1][0] === PORTHOLE_BYTES);

  await assert.rejects(() => tx.readBadgePhoto(9), /does not exist/);
  const legacyFp = new Uint8Array(PORTHOLE_BYTES);
  legacyFp[0] = 0x46; legacyFp[1] = 0x50; legacyFp[2] = 0x60; legacyFp[3] = 0x01;
  mock.storage.write("p_8.img", legacyFp);
  await assert.rejects(() => tx.readBadgePhoto(8), /not a valid 352x352 FV portrait/);

  // 3. Seamless edit-adjust-resend + conditional #gb-keep-photo auto-uncheck + loadGuestbookEntryPhoto slider reset.
  const { documentObj } = setupSelfTestDom(t, { hash: "#guestbook" });
  const $id = (id) => documentObj.getElementById(id);
  const appMod = await import(`../js/app.js?editResend=${Date.now()}`);
  const uploadCalls = [];
  const spyTx = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "serial",
    async uploadGuestbookEntry(opts) {
      uploadCalls.push({ ...opts });
      return tx.uploadGuestbookEntry(opts);
    },
    readBadgePhoto: (slot, opts) => tx.readBadgePhoto(slot, opts),
  };
  appMod.appState.transport = spyTx;
  appMod.wireEvents();

  $id("gb-name").value = "Grace";
  $id("gb-note").value = "First snap";
  appMod.appState.portraitMode = "camera";
  appMod.appState.photoCaptured = true;
  appMod.appState.latestIndices = patternIdx;

  await appMod.handleGuestbookSubmit({ preventDefault() {} });
  assert.equal(uploadCalls.length, 1);
  assert.equal(uploadCalls[0].editNum, undefined);
  assert.equal(appMod.appState.photoCaptured, true, "Post-send must preserve photoCaptured=true for immediate re-tweaking");
  assert.equal(appMod.appState.editingEntry?.num, 2, "Post-send must switch editingEntry to newly saved visitor #2");
  assert.equal($id("btn-gb-submit").textContent, "Update #2 on Badge");
  assert.equal($id("gb-keep-photo-row").hidden, false);

  // Conditional #gb-keep-photo auto-uncheck: only unchecks when photoCaptured is true!
  $id("gb-keep-photo").checked = true;
  appMod.appState.photoCaptured = false;
  await $id("gb-brightness").emit("input");
  assert.equal($id("gb-keep-photo").checked, true, "Brightness tweak with photoCaptured=false must leave gb-keep-photo checked");

  appMod.appState.photoCaptured = true;
  await $id("gb-brightness").emit("input");
  assert.equal($id("gb-keep-photo").checked, false, "Brightness tweak with photoCaptured=true must auto-uncheck gb-keep-photo");

  $id("gb-keep-photo").checked = true;
  await $id("gb-contrast").emit("input");
  assert.equal($id("gb-keep-photo").checked, false, "Contrast tweak with photoCaptured=true must auto-uncheck gb-keep-photo");

  $id("gb-keep-photo").checked = true;
  $id("gb-zoom").value = "150";
  await $id("gb-zoom").emit("input");
  assert.equal($id("gb-keep-photo").checked, false, "Zoom tweak with photoCaptured=true must auto-uncheck gb-keep-photo");

  $id("gb-keep-photo").checked = true;
  await $id("gb-preview-canvas").emit("keydown", { key: "ArrowLeft", preventDefault() {} });
  assert.equal($id("gb-keep-photo").checked, false, "Pan tweak with photoCaptured=true must auto-uncheck gb-keep-photo");

  // Second submit updates #2 in-place (keepPhoto: false) without incrementing totalVisitors.
  $id("gb-note").value = "Tweaked in place";
  await appMod.handleGuestbookSubmit({ preventDefault() {} });
  assert.equal(uploadCalls.length, 2);
  assert.equal(uploadCalls[1].editNum, 2);
  assert.equal(uploadCalls[1].keepPhoto, false);
  assert.equal(mock.getGuestbook().totalVisitors, 2);

  // loadGuestbookEntryPhoto resets zoom/pan/brightness/contrast sliders cleanly and keeps gb-keep-photo checked so metadata edits do not re-upload.
  appMod.appState.cropZoom = 2.2;
  appMod.appState.cropPanX = 0.5;
  appMod.appState.cropPanY = -0.4;
  $id("gb-brightness").value = "35";
  $id("gb-contrast").value = "40";
  $id("gb-keep-photo").checked = false;
  const loaded = await appMod.loadGuestbookEntryPhoto({ num: 1, name: "Ada", note: "Original", slot: 0 });
  assert.equal(loaded, true);
  assert.equal(appMod.appState.cropZoom, 1);
  assert.equal(appMod.appState.cropPanX, 0);
  assert.equal(appMod.appState.cropPanY, 0);
  assert.equal($id("gb-brightness").value, "0");
  assert.equal($id("gb-contrast").value, "0");
  assert.equal(appMod.appState.photoCaptured, true);
  assert.equal(appMod.appState.photoNeedsUpload, false);
  assert.equal(appMod.appState.cameraFrozen, true);
  assert.equal($id("gb-keep-photo").checked, true);
  assert.equal(appMod.appState.editingEntry?.num, 1);

  // Resaving details after loadGuestbookEntryPhoto sends keepPhoto: true without re-uploading!
  $id("gb-note").value = "Metadata only edit";
  await appMod.handleGuestbookSubmit({ preventDefault() {} });
  assert.equal(uploadCalls.length, 3);
  assert.equal(uploadCalls[2].editNum, 1);
  assert.equal(uploadCalls[2].keepPhoto, true);
  appMod.appState.transport = null;
});

test("Build v4: Display-only E-Ink preview tuning persists cleanly and never mutates hardware 2-bit indices", async (t) => {
  // 1. normalizeEinkPreviewPalette clamping, validation, and raw EPAPER4 toggle.
  const clamped = normalizeEinkPreviewPalette({
    enabled: true,
    black: "not-a-hex",
    white: "#F0EFE8",
    yellow: "#D6B838",
    red: "#AD3C31",
    contrast: 9.9,
    warmth: -999,
  });
  assert.equal(clamped.black, DEFAULT_EINK_PREVIEW_PALETTE.black);
  assert.equal(clamped.white, "#f0efe8");
  assert.equal(clamped.contrast, 1.8);
  assert.equal(clamped.warmth, -40);

  const rawOff = normalizeEinkPreviewPalette({ enabled: false, contrast: 1.5, warmth: 30 });
  assert.deepEqual(rawOff.rgb, EPAPER4.map((c) => [...c]));

  // 2. saveEinkPreviewTuning & loadEinkPreviewTuning round-trip + malformed JSON fallback.
  const store = new Map();
  const mockLs = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
  };
  saveEinkPreviewTuning({ enabled: true, black: "#181a1f", white: "#ece9dc", contrast: 1.25, warmth: 12 }, mockLs);
  assert.ok(store.has(EINK_PREVIEW_TUNING_KEY));
  const reloaded = loadEinkPreviewTuning(mockLs);
  assert.equal(reloaded.black, "#181a1f");
  assert.equal(reloaded.white, "#ece9dc");
  assert.equal(reloaded.contrast, 1.25);
  assert.equal(reloaded.warmth, 12);
  store.set(EINK_PREVIEW_TUNING_KEY, "{broken-json");
  assert.equal(loadEinkPreviewTuning(mockLs).black, DEFAULT_EINK_PREVIEW_PALETTE.black);

  // 3. renderIndicesToRgba maps display palette without mutating source indices.
  const srcIndices = new Uint8Array([0, 1, 2, 3]);
  const copyBefore = Array.from(srcIndices);
  const rgbaRaw = renderIndicesToRgba(srcIndices, 2, 2, { enabled: false });
  assert.deepEqual(Array.from(rgbaRaw.slice(0, 12)), [0, 0, 0, 255, 255, 255, 255, 255, 255, 204, 51, 255]);
  const rgbaDefault = renderIndicesToRgba(srcIndices, 2, 2, DEFAULT_EINK_PREVIEW_PALETTE);
  assert.deepEqual(
    Array.from(rgbaDefault.slice(0, 16)),
    [0, 0, 0, 255, 229, 227, 216, 255, 210, 181, 50, 255, 127, 24, 14, 255]
  );
  const rgbaTuned = renderIndicesToRgba(srcIndices, 2, 2, reloaded);
  assert.notDeepEqual(Array.from(rgbaTuned.slice(0, 3)), [0, 0, 0], "Custom simulated E-Ink black must differ from pure RGB black");
  assert.notDeepEqual(Array.from(rgbaTuned.slice(4, 7)), [255, 255, 255], "Simulated E-Ink white must differ from pure RGB white");
  assert.deepEqual(Array.from(srcIndices), copyBefore, "renderIndicesToRgba must never mutate hardware indices");

  // 4. app.js applyEinkPreviewTuningUpdate & loadEinkCalibrationPhotoFromBadge.
  const { documentObj } = setupSelfTestDom(t, { hash: "#install", withLocalStorage: true });
  const $id = (id) => documentObj.getElementById(id);
  const appMod = await import(`../js/app.js?einkTuning=${Date.now()}`);
  const hwIndices = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE);
  for (let i = 0; i < hwIndices.length; i++) hwIndices[i] = i & 3;
  const hwSnapshot = new Uint8Array(hwIndices);
  appMod.appState.latestIndices = hwIndices;

  appMod.applyEinkPreviewTuningUpdate({ enabled: true, black: "#1c2026", white: "#e0ddd0", contrast: 1.15, warmth: 8 });
  assert.equal($id("eink-sim-toggle").checked, true);
  assert.equal($id("eink-color-black").value, "#1c2026");
  assert.equal($id("eink-contrast-val").textContent, "1.15");
  assert.equal($id("eink-warmth-val").textContent, "8");
  assert.ok($id("eink-cal-canvas").lastPutImageData instanceof Uint8ClampedArray);
  assert.ok($id("gb-preview-canvas").lastPutImageData instanceof Uint8ClampedArray);
  assert.deepEqual(appMod.appState.latestIndices, hwSnapshot, "E-Ink preview tuning must NEVER mutate latestIndices");

  const calPhotoIdx = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(3);
  $id("eink-cal-slot").value = "2";
  appMod.appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    async readBadgePhoto(slot) {
      assert.equal(slot, 2);
      return { slot, width: PORTHOLE_SIZE, height: PORTHOLE_SIZE, framed: true, indices: calPhotoIdx };
    },
  };
  const okCal = await appMod.loadEinkCalibrationPhotoFromBadge();
  assert.equal(okCal, true);
  assert.deepEqual(Array.from(appMod.appState.einkCalIndices), Array.from(calPhotoIdx));
  assert.match($id("eink-cal-status").textContent, /Loaded lossless 352x352 photo from p_2\.img/);
  appMod.appState.transport = null;
});

test("Build v4: 7-Stage self-test catches Stage 5 read-back mismatch, restores Stage 6 scores without archive mutation, accumulates Stage 7 LOW_MEMORY & ESP-IDF hex panic backtrace, and probes render status", async (t) => {
  // 1. FATAL_CONSOLE_RE + PRE_FIRMWARE_MUTABLE_RE + findPreFirmwareMutableFiles(ignoreBoot0)
  assert.equal(FATAL_CONSOLE_RE.test("3fc9a1b0: 0x42001234"), true, "Must catch ESP-IDF hex panic backtrace lines");
  assert.equal(FATAL_CONSOLE_RE.test("Backtrace: 0x40380123:0x3fc9a1b0"), true);
  assert.equal(FATAL_CONSOLE_RE.test("Guru Meditation Error: Core 0 panic'ed"), true);
  assert.equal(FATAL_CONSOLE_RE.test("rst:0x8 (TG1WDT_SYS_RESET)"), true);
  assert.equal(FATAL_CONSOLE_RE.test("Stack canary watchpoint triggered"), true);
  assert.equal(FATAL_CONSOLE_RE.test("LOW_MEMORY"), true);
  assert.equal(FATAL_CONSOLE_RE.test("[selftest] Stage 6/7 OK"), false);

  assert.equal(PRE_FIRMWARE_MUTABLE_RE.test("flog0"), true);
  assert.equal(PRE_FIRMWARE_MUTABLE_RE.test("flog1"), true);
  assert.deepEqual(
    findPreFirmwareMutableFiles([".boot0", "flog0", "state.json", ".bootcde", "flog1"], { ignoreBoot0: true }),
    ["flog0", "state.json"]
  );
  assert.deepEqual(
    findPreFirmwareMutableFiles([".boot0", "flog0", ".bootcde"], { ignoreBoot0: false }),
    []
  );

  // 2. Real runtime: probeRenderStatus compactness + Stage 6 live gameplay score snapshot/restore with 16 hot + 2 archived guests!
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(2),
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    boot0Code: POLYFILL_CODE,
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    firmwareVersion: "2v29",
    useFakeTimers: false,
    autoStart: false,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  const initialScores = { fuguWins: 4, humanWins: 3, draws: 2, bestPearls: 15, bestHolder: "Maya", ambientPose: 1, ambientRemaining: 8, shakeCount: 2 };
  mock.storage.writeJSON("state.json", initialScores);
  const hotEntries = Array.from({ length: 16 }, (_, i) => ({
    num: 18 - i,
    name: `Hot${18 - i}`,
    note: `Guest ${18 - i}`,
    slot: null,
    sticker: "happy-fugu",
  }));
  const archEntries = [
    { num: 2, name: "Arch2", note: "Old 2", slot: null, sticker: "starfish" },
    { num: 1, name: "Arch1", note: "Old 1", slot: null, sticker: "crab" },
  ];
  mock.storage.writeJSON("guestbook.json", { totalVisitors: 18, head: 0, archiveCount: 2, entries: hotEntries });
  mock.storage.writeJSON("gb_archive.json", archEntries);
  mock.sandbox.FUGU.start();
  await new Promise((r) => setTimeout(r, 90));

  const wireLines = [];
  const spyConn = {
    isOpen: true,
    on: (ev, fn) => mock.connection.on(ev, fn),
    close: () => mock.connection.close(),
    write(data, cb) {
      wireLines.push(String(data));
      return mock.connection.write(data, cb);
    },
  };
  const tx = createBadgeTransport({ customConnection: spyConn, rpcTimeoutMs: 3000, ackTimeoutMs: 1500 });

  // Verify probeRenderStatus wire payload is compact and returns status + errFlags.
  wireLines.length = 0;
  const rProbe = await tx.probeRenderStatus();
  assert.equal(rProbe.ok, true);
  assert.equal(rProbe.hasFugu, true);
  assert.ok(rProbe.status && typeof rProbe.status.renderBusy === "boolean");
  assert.ok(Array.isArray(rProbe.errFlags));
  assert.ok(wireLines[0].length <= 160, `Expected compact probeRenderStatus command, got ${wireLines[0].length}B`);

  setupSelfTestDom(t, { hash: "#install" });
  const appMod = await import(`../js/app.js?selfTestV4=${Date.now()}`);
  appMod.appState.diagBusy = false;
  appMod.appState.gbBusy = false;
  appMod.appState.installBusy = false;
  appMod.appState.guestbook = hotEntries;
  appMod.appState.guestbookCount = 18;
  appMod.appState.totalVisitors = 18;

  // Subtest A: Stage 5 read-back single-pixel corruption fails Stage 5 AND still cleans up __SELFTEST__, while Stage 6 passes & restores scores!
  let flipPixelOnce = true;
  const corruptReadTx = {
    ...tx,
    async readBadgePhoto(slot, opts) {
      const res = await tx.readBadgePhoto(slot, opts);
      if (flipPixelOnce) {
        flipPixelOnce = false;
        const bad = new Uint8Array(res.indices);
        bad[1000] = (bad[1000] + 1) & 3;
        return { ...res, indices: bad };
      }
      return res;
    },
  };
  appMod.appState.transport = corruptReadTx;
  const resA = await appMod.runConnectedSelfTest({ autoSetup: false, pollIntervalMs: 15, renderTimeoutMs: 5000, ledSettleMs: 15 });
  assert.equal(resA.ok, false);
  const st5A = resA.checks.find((c) => c.name === "Stage 5: Ephemeral Guestbook");
  assert.equal(st5A?.status, "FAIL");
  assert.match(st5A?.detail || "", /readback=FAIL\(mismatch@1000/);
  assert.match(st5A?.detail || "", /cleaned=true/);
  const st6A = resA.checks.find((c) => c.name === "Stage 6: Live Gameplay Scenarios");
  assert.equal(st6A?.status, "PASS", `Stage 6 should pass: ${st6A?.detail}`);
  assert.match(st6A?.detail || "", /scoresRestored=true/);
  assert.match(st6A?.detail || "", /gbUnchanged=true/);

  // Confirm scores, hot guestbook, and cold archive are 100% unchanged after Stage 5 cleanup & Stage 6 restore!
  const stAfter = mock.getState();
  assert.equal(stAfter.fuguWins, 4);
  assert.equal(stAfter.humanWins, 3);
  assert.equal(stAfter.draws, 2);
  assert.equal(stAfter.bestPearls, 15);
  assert.equal(stAfter.bestHolder, "Maya");
  const gbAfter = mock.getGuestbook();
  assert.equal(gbAfter.totalVisitors, 18);
  assert.equal(gbAfter.entries.length, 16);
  assert.equal(gbAfter.entries.some((e) => e.name === "__SELFTEST__"), false);
  assert.deepEqual(mock.storage.readJSON("gb_archive.json"), archEntries);

  // Subtest B: Stage 7 accumulates mid-render LOW_MEMORY even when final Stage 7 probe returns errFlags: [], AND catches ESP-IDF hex panic backtrace!
  let probeN = 0;
  appMod.appState.consoleLines = [];
  appMod.appState.consoleLineSeq = 0;
  appMod.appState.guestbook = [];
  appMod.appState.guestbookCount = 0;
  appMod.appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "serial",
    async probeDeviceDiagnostics() {
      probeN += 1;
      return {
        ok: true,
        hasFugu: true,
        fw: "2v29",
        board: "ESP32C3_IDF4",
        mem: { free: 2500, total: 3928 },
        free: 300000,
        files: [".boot0", ".bootcde", "fugu_sprites.bin"],
        errFlags: [],
        status: { renderBusy: false, renderCount: probeN, ledActive: true, lastFault: null, lastRender: { ok: true, totalMs: 100 } },
      };
    },
    async probeRenderStatus() {
      probeN += 1;
      if (probeN === 3) {
        // Stage 4 mid-render probe emits transient LOW_MEMORY (later cleared on Stage 7 probe!)
        return { ok: true, hasFugu: true, errFlags: ["LOW_MEMORY"], status: { renderBusy: false, renderCount: probeN, ledActive: true, lastRender: { ok: true, totalMs: 100 } } };
      }
      return { ok: true, hasFugu: true, errFlags: [], status: { renderBusy: false, renderCount: probeN, ledActive: true, lastRender: { ok: true, totalMs: 100 } } };
    },
    async rpc(op) {
      if (op === "wr_start") return { ok: true, slot: 0 };
      if (op === "del_guest") return { ok: true, guestbook: [], guestbookCount: 0, totalVisitors: 0 };
      return { ok: true };
    },
    async sendLedFx() { return true; },
    async uploadGuestbookEntry() {
      return { ok: true, num: 1, slot: 0, guestbook: [{ num: 1, name: "__SELFTEST__", slot: 0 }] };
    },
    async fetchDeviceLog() { return { text: "ok\n", lines: ["ok"], logStatus: "ok" }; },
  };
  const resLowMem = await appMod.runConnectedSelfTest({ autoSetup: false, pollIntervalMs: 5, renderTimeoutMs: 500, ledSettleMs: 5 });
  assert.equal(resLowMem.ok, false);
  const st7Low = resLowMem.checks.find((c) => c.name === "Stage 7: Leak & Flash Log Check");
  assert.equal(st7Low?.status, "FAIL");
  assert.match(st7Low?.detail || "", /errFlags=LOW_MEMORY/, "Stage 7 must retain mid-render LOW_MEMORY flag even when final probe errFlags is empty");

  // Subtest C: ESP-IDF hex panic backtrace on console fails Stage 7
  probeN = 0;
  appMod.appState.consoleLines = [];
  appMod.appState.consoleLineSeq = 0;
  appMod.appState.transport.probeRenderStatus = async () => {
    probeN += 1;
    if (probeN === 4) {
      appMod.appendConsoleLine("3fc9a1b0: 0x42001234 0x3fc9a1c0 0x40380abc");
    }
    return { ok: true, hasFugu: true, errFlags: [], status: { renderBusy: false, renderCount: probeN, ledActive: true, lastRender: { ok: true, totalMs: 100 } } };
  };
  const resPanic = await appMod.runConnectedSelfTest({ autoSetup: false, pollIntervalMs: 5, renderTimeoutMs: 500, ledSettleMs: 5 });
  assert.equal(resPanic.ok, false);
  const st7Panic = resPanic.checks.find((c) => c.name === "Stage 7: Leak & Flash Log Check");
  assert.equal(st7Panic?.status, "FAIL");
  assert.match(st7Panic?.detail || "", /fatalConsole=.*3fc9a1b0: 0x42001234/);
  appMod.appState.transport = null;
});

test("Build v4: Offline simulator runtime (createVectorFontRenderer + createMockBadgeRuntime enableDirect2bpp 800x480 rendering)", async (t) => {
  // 1. Vector font measurement & rasterization checks (ASCII 32..126, proportional, bold >= 22, control skip, non-ASCII ? fallback)
  const renderer = createVectorFontRenderer();
  assert.equal(typeof renderer.measure, "function");
  assert.equal(typeof renderer.draw, "function");
  assert.ok(measureVectorString("W", 24) > measureVectorString("i", 24), "Vector font must be proportional");
  assert.equal(measureVectorString("", 24), 0);
  assert.equal(measureVectorString("\n\r", 24), 0, "Control characters must have zero width");
  assert.equal(measureVectorString("\u00e9", 24), measureVectorString("?", 24), "Non-ASCII must fall back to '?' glyph");

  let thinPx = 0;
  let boldPx = 0;
  drawVectorString(() => { thinPx += 1; }, "FUGU 123!", 0, 0, 16, 0);
  drawVectorString(() => { boldPx += 1; }, "FUGU 123!", 0, 0, 24, 0);
  assert.ok(thinPx > 50, `Expected crisp thin strokes at size 16, got ${thinPx} pixels`);
  assert.ok(boldPx > thinPx * 2, `Expected bold 2px strokes at size >= 22 (thin=${thinPx}, bold=${boldPx})`);

  // Ensure every printable ASCII character 32..126 measures & rasterizes without throwing.
  let allAscii = "";
  for (let c = 32; c <= 126; c++) allAscii += String.fromCharCode(c);
  assert.ok(measureVectorString(allAscii, 20) > 500);
  let asciiPx = 0;
  drawVectorString(() => { asciiPx += 1; }, allAscii, 0, 0, 20, 0);
  assert.ok(asciiPx > 500);

  // 2. Full firmware boot inside offline simulator runtime with enableDirect2bpp + vectorFontRenderer + onLedWrite + onRender.
  const ledCallbacks = [];
  const renderCallbacks = [];
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, (_, k) => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(k === 0 ? 3 : 2),
    }))
  );
  const fvIdx = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE);
  for (let y = 0; y < PORTHOLE_SIZE; y++) {
    for (let x = 0; x < PORTHOLE_SIZE; x++) {
      fvIdx[y * PORTHOLE_SIZE + x] = ((x * 5 + y * 3) >> 2) & 3;
    }
  }
  const { rawBytes: fvBytes } = encodePortraitPayload(fvIdx);

  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    boardName: "EPAPER_BADGE",
    useFakeTimers: true,
    autoStart: false,
    noEchoNoise: true,
    vectorFontRenderer: renderer,
    enableDirect2bpp: true,
    onLedWrite: (arr, on) => ledCallbacks.push({ len: arr.length, on }),
    onRender: (payload) => renderCallbacks.push(payload),
  });
  t.after(() => mock.destroy());

  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  mock.storage.write("p_0.img", fvBytes);
  mock.storage.writeJSON("guestbook.json", {
    totalVisitors: 2,
    head: 2,
    entries: [
      { num: 2, name: "SimAda", note: "Direct 2bpp sim!", slot: 0, sticker: null, tttWins: 3, bestPearls: 14 },
      { num: 1, name: "SimBob", note: "Sticker guest", slot: null, sticker: "starfish", tttWins: 1, bestPearls: 8 },
    ],
  });
  mock.sandbox.FUGU.start();
  await mock.advanceTimeAsync(2000);

  assert.ok(ledCallbacks.length >= 1 && ledCallbacks.every((c) => c.len === 30), "onLedWrite must emit 30-byte GRB buffers");
  assert.ok(renderCallbacks.length >= 1, "onRender must fire on boot idle render");

  const idleCb = renderCallbacks[renderCallbacks.length - 1];
  assert.equal(idleCb.width, 800);
  assert.equal(idleCb.height, 480);
  assert.equal(idleCb.framebuffer.length, 800 * 480);
  assert.equal(mock.getLastFramebuffer(), idleCb.framebuffer);

  // Verify direct 2bpp blitted FV portrait bit-exact at (12, 8) inside 800x480 framebuffer!
  for (let y = 0; y < PORTHOLE_SIZE; y += 5) {
    for (let x = 0; x < PORTHOLE_SIZE; x += 5) {
      assert.equal(
        idleCb.framebuffer[(8 + y) * 800 + (12 + x)],
        fvIdx[y * PORTHOLE_SIZE + x],
        `Direct 2bpp simulator FV mismatch at (${x},${y})`
      );
    }
  }
  // Verify vector font actually rasterized black pixels inside "Sign & Play on Phone" text box (x=498..780, y=360..390).
  let textBlackPx = 0;
  for (let y = 358; y < 390; y++) {
    for (let x = 498; x < 780; x++) {
      if (idleCb.framebuffer[y * 800 + x] === 0) textBlackPx += 1;
    }
  }
  assert.ok(textBlackPx > 80, `Expected rasterized vector font text pixels in simulator framebuffer, got ${textBlackPx}`);

  // Render remaining screens (pair, leaderboard, puff, sleep) and verify clean 800x480 framebuffers.
  for (const job of [
    { screen: "pair", pairNums: [2, 1], fuguSlot: 0, qrTop: true, flipX: false },
    { screen: "leaderboard" },
    { screen: "puff", featuredNum: 2 },
    { screen: "sleep" },
  ]) {
    const before = renderCallbacks.length;
    mock.sandbox.FUGU.enqueueRender(job);
    await mock.advanceTimeAsync(1500);
    assert.equal(renderCallbacks.length, before + 1, `onRender must fire for ${job.screen}`);
    assert.equal(mock.getLastFramebuffer().length, 800 * 480);
  }
});

test("Build v5: probeBadgeStatus and readBadgePhoto(31) keep every wire command <= 128 bytes and recover via Ctrl-C retry on timeout", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(2),
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    boardName: "EPAPER_BADGE",
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);

  const expectedIdx = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE);
  for (let i = 0; i < expectedIdx.length; i++) expectedIdx[i] = (i * 5 + (i >> 8)) & 3;
  const { rawBytes } = encodePortraitPayload(expectedIdx);
  mock.storage.write("p_31.img", rawBytes);

  const wireWrites = [];
  let dropNextFramed = false;
  let ctrlCRetries = 0;
  const spyConn = {
    isOpen: true,
    on: (ev, fn) => mock.connection.on(ev, fn),
    close: () => mock.connection.close(),
    write(data, cb) {
      const str = String(data);
      wireWrites.push(str);
      if (str.includes("\x03")) ctrlCRetries += 1;
      if (dropNextFramed && !str.includes("\x03") && (str.includes("FUGU.d(") || str.includes('Storage").read('))) {
        dropNextFramed = false;
        if (cb) cb();
        return;
      }
      return mock.connection.write(data, cb);
    },
  };
  const tx = createBadgeTransport({ customConnection: spyConn, rpcTimeoutMs: 1500, ackTimeoutMs: 800 });

  // 1. probeBadgeStatus wire length <= 128 B AND Ctrl-C timeout recovery.
  wireWrites.length = 0;
  dropNextFramed = true;
  const probe = await tx.probeBadgeStatus(120);
  assert.equal(probe.hasFugu, true);
  assert.ok(ctrlCRetries >= 1, "probeBadgeStatus must send Ctrl-C retry after timeout");
  const maxProbeLen = Math.max(...wireWrites.map((s) => s.length));
  assert.ok(maxProbeLen <= 128, `Every probeBadgeStatus wire command must be <= 128B for ESP32-C3 RX FIFO, got ${maxProbeLen}B`);

  // 2. readBadgePhoto(31) worst-case 2-digit slot & max offset keeps every wire write <= 128 B AND recovers after timeout!
  wireWrites.length = 0;
  ctrlCRetries = 0;
  dropNextFramed = true;
  const rb = await tx.readBadgePhoto(31, { timeoutMs: 25000 });
  assert.equal(rb.slot, 31);
  assert.equal(rb.width, PORTHOLE_SIZE);
  assert.equal(rb.height, PORTHOLE_SIZE);
  assert.deepEqual(Array.from(rb.indices), Array.from(expectedIdx));
  assert.ok(ctrlCRetries >= 1, "readBadgePhoto must recover via Ctrl-C retry after a dropped framed read");
  const maxReadLen = Math.max(...wireWrites.map((s) => s.length));
  assert.ok(maxReadLen <= 128, `Every readBadgePhoto(31) wire command must be <= 128B for ESP32-C3 RX FIFO, got ${maxReadLen}B`);
});

test("Build v5: syncFromBadge recovers guestbook after fallback, photo read-back logs Diagnostics errors, cache persists, metadata-only resave skips upload, and preview zoom-out syncs", async (t) => {
  const preset140 = { dataset: { previewSize: "140" }, attrs: {}, listeners: new Map(), setAttribute(k, v) { this.attrs[k] = String(v); }, addEventListener(ev, fn) { if (!this.listeners.has(ev)) this.listeners.set(ev, []); this.listeners.get(ev).push(fn); }, async emit(ev, arg) { for (const fn of this.listeners.get(ev) || []) await fn(arg); } };
  const preset352 = { dataset: { previewSize: "352" }, attrs: {}, listeners: new Map(), setAttribute(k, v) { this.attrs[k] = String(v); }, addEventListener(ev, fn) { if (!this.listeners.has(ev)) this.listeners.set(ev, []); this.listeners.get(ev).push(fn); }, async emit(ev, arg) { for (const fn of this.listeners.get(ev) || []) await fn(arg); } };
  const { documentObj, storageMap } = setupSelfTestDom(t, {
    hash: "#guestbook",
    withLocalStorage: true,
    querySelectorAllMap: new Map([[".preview-size-preset", [preset140, preset352]]]),
  });
  const $id = (id) => documentObj.getElementById(id);
  const appMod = await import(`../js/app.js?buildV5Ui=${Date.now()}`);
  appMod.wireEvents();

  // 1. syncFromBadge recovers guestbook entries even when probeBadgeStatus fails -> falls back to probeDeviceDiagnostics -> first get_state fails once!
  let getStateAttempts = 0;
  let syncRawWrites = 0;
  appMod.appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "serial",
    async probeBadgeStatus() { throw new Error("Badge probe timed out"); },
    async probeDeviceDiagnostics() {
      return { ok: true, hasFugu: true, hasBadge: true, fw: "2v29", board: "EPAPER_BADGE" };
    },
    async rawWrite() { syncRawWrites += 1; },
    async rpc(op) {
      if (op === "get_state") {
        getStateAttempts += 1;
        if (getStateAttempts === 1) throw new Error("RPC timed out");
        return {
          ok: true,
          totalVisitors: 3,
          guestbookCount: 2,
          guestbook: [
            { num: 3, name: "Kira", note: "Hello reef", slot: 1, sticker: null },
            { num: 2, name: "Milo", note: "Dive in", slot: 0, sticker: null },
          ],
        };
      }
      return { ok: true };
    },
  };
  const synced = await appMod.syncFromBadge();
  assert.equal(synced, true);
  assert.equal(getStateAttempts, 2);
  assert.equal(syncRawWrites, 1);
  assert.equal(appMod.appState.guestbook.length, 2);
  assert.equal(appMod.appState.guestbook[0].name, "Kira");

  // 2. Diagnostics console logs photo read-back failures for both Calibration and Guestbook.
  const origConsoleErr = console.error;
  const loggedErrs = [];
  console.error = (...args) => { loggedErrs.push(args.join(" ")); };
  t.after(() => { console.error = origConsoleErr; });
  appMod.appState.consoleLines = [];
  appMod.appState.transport.readBadgePhoto = async () => {
    throw new Error("Badge probe timed out");
  };
  $id("eink-cal-slot").value = "1";
  const calFail = await appMod.loadEinkCalibrationPhotoFromBadge({ forceRefresh: true });
  assert.equal(calFail, false);
  assert.match($id("eink-cal-status").textContent, /Could not read p_1\.img: Badge probe timed out/);
  assert.ok(appMod.appState.consoleLines.some((l) => /\[eink_cal\] Error reading p_1\.img: Badge probe timed out/.test(l)));

  const gbFail = await appMod.loadGuestbookEntryPhoto(appMod.appState.guestbook[0], { forceRefresh: true });
  assert.equal(gbFail, false);
  assert.match($id("gb-status").textContent, /Could not load photo from p_1\.img: Badge probe timed out/);
  assert.ok(appMod.appState.consoleLines.some((l) => /\[gb_photo\] Error reading p_1\.img: Badge probe timed out/.test(l)));
  assert.ok(loggedErrs.length >= 2);

  // 3. Remembered photo cache persists to localStorage and serves both Diagnostics & Guestbook with 0 badge reads.
  const slot1Idx = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE);
  for (let i = 0; i < slot1Idx.length; i++) slot1Idx[i] = (i * 7) & 3;
  let badgeReads = 0;
  appMod.appState.transport.readBadgePhoto = async (slot) => {
    badgeReads += 1;
    return { slot, width: PORTHOLE_SIZE, height: PORTHOLE_SIZE, framed: true, indices: slot1Idx };
  };
  const calOk = await appMod.loadEinkCalibrationPhotoFromBadge({ slot: 1, forceRefresh: true });
  assert.equal(calOk, true);
  assert.equal(badgeReads, 1);
  assert.ok(storageMap.has("fugu_badge_photo_cache_v1"));
  assert.equal($id("eink-cal-cache-wrap").hidden, false);
  assert.equal($id("eink-cal-cache-list").children.length, 1);

  // Reload from localStorage into a cleared in-memory Map and confirm instant recall!
  appMod.appState.badgePhotoCache.clear();
  const reloadedCount = appMod.loadBadgePhotoCacheFromStorage();
  assert.equal(reloadedCount, 1);
  assert.deepEqual(Array.from(appMod.getCachedBadgePhoto(1).indices), Array.from(slot1Idx));

  // Selecting slot 1 in Diagnostics shows cached photo immediately without badge read.
  appMod.appState.einkCalIndices = null;
  $id("eink-cal-slot").value = "1";
  await $id("eink-cal-slot").emit("change");
  assert.equal(badgeReads, 1);
  assert.deepEqual(Array.from(appMod.appState.einkCalIndices), Array.from(slot1Idx));

  // Loading guestbook entry #3 (slot 1) hits cache (0 extra reads), sets keepPhoto=true, and resaving Name/Note skips photo upload!
  const uploadCalls = [];
  appMod.appState.transport.uploadGuestbookEntry = async (opts) => {
    uploadCalls.push({ ...opts });
    return { ok: true, num: opts.editNum || 3, slot: 1, guestbook: appMod.appState.guestbook, guestbookCount: 2, totalVisitors: 3 };
  };
  const gbCached = await appMod.loadGuestbookEntryPhoto(appMod.appState.guestbook[0]);
  assert.equal(gbCached, true);
  assert.equal(badgeReads, 1, "Guestbook Load Photo must hit shared photo cache without re-reading badge");
  assert.equal($id("gb-keep-photo").checked, true);
  assert.equal(appMod.appState.photoNeedsUpload, false);

  $id("gb-note").value = "Edited note only";
  await appMod.handleGuestbookSubmit({ preventDefault() {} });
  assert.equal(uploadCalls.length, 1);
  assert.equal(uploadCalls[0].editNum, 3);
  assert.equal(uploadCalls[0].keepPhoto, true);
  assert.equal($id("gb-keep-photo").checked, true, "After saving, gb-keep-photo must remain checked for subsequent metadata edits");

  // Editing brightness unchecks gb-keep-photo so next save uploads the adjusted photo!
  await $id("gb-brightness").emit("input");
  assert.equal($id("gb-keep-photo").checked, false);
  assert.equal(appMod.appState.photoNeedsUpload, true);
  await appMod.handleGuestbookSubmit({ preventDefault() {} });
  assert.equal(uploadCalls.length, 2);
  assert.equal(uploadCalls[1].keepPhoto, false);
  assert.equal($id("gb-keep-photo").checked, true, "After uploading adjusted photo, gb-keep-photo re-checks so further note edits do not re-upload");

  // 4. Preview zoom-out sizing clamps 96..352, persists, and syncs both canvases/sliders/presets.
  assert.equal(appMod.applyPreviewDisplaySize(50), 96);
  assert.equal(appMod.applyPreviewDisplaySize(900), 352);
  await preset140.emit("click");
  assert.equal(appMod.appState.previewDisplaySize, 140);
  assert.equal(appMod.loadStoredPreviewDisplaySize(), 140);
  assert.equal($id("eink-cal-canvas").style["--preview-display-size"], "140px");
  assert.equal($id("gb-preview-canvas").style["--preview-display-size"], "140px");
  assert.equal(preset140.attrs["aria-pressed"], "true");
  assert.equal(preset352.attrs["aria-pressed"], "false");

  appMod.forgetCachedBadgePhoto(1);
  assert.equal(appMod.getCachedBadgePhoto(1), null);
  appMod.appState.transport = null;
});

test("Build v5: 7-Stage self-test runs Stage 2 guestbook sync, Stage 5 calibration read-back + keepPhoto metaEdit, cleans cache, and dispatches fugu-selftest-complete", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({
      width: SPRITE_SIZE,
      height: SPRITE_SIZE,
      indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(2),
    }))
  );
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    boot0Code: POLYFILL_CODE,
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    firmwareVersion: "2v29",
    useFakeTimers: false,
    autoStart: false,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPackBytes);
  mock.sandbox.FUGU.start();
  await new Promise((r) => setTimeout(r, 90));

  const transport = createBadgeTransport({
    customConnection: mock.connection,
    rpcTimeoutMs: 3000,
    ackTimeoutMs: 1500,
  });
  const seedPortrait = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(2);
  await transport.uploadGuestbookEntry({ name: "Nora", note: "Seed", indices: seedPortrait });
  await new Promise((r) => setTimeout(r, 120));

  const { windowObj } = setupSelfTestDom(t, { hash: "#install", withLocalStorage: true });
  const completeEvents = [];
  windowObj.addEventListener("fugu-selftest-complete", (ev) => completeEvents.push(ev.detail));

  const appMod = await import(`../js/app.js?selftestV5=${Date.now()}`);
  const sentinelCal = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(1);
  appMod.appState.einkCalIndices = sentinelCal;
  appMod.appState.einkCalSlot = 0;
  appMod.appState.guestbook = [];
  appMod.appState.guestbookCount = 0;
  appMod.appState.transport = transport;

  const res = await appMod.runConnectedSelfTest({
    autoSetup: false,
    pollIntervalMs: 15,
    renderTimeoutMs: 5000,
    ledSettleMs: 15,
  });
  assert.equal(res.ok, true, `Self-test failed: ${res.report}`);
  assert.equal(res.passed, 7);
  assert.equal(res.total, 7);
  const st2 = res.checks.find((c) => c.name === "Stage 2: RPC & Storage Integrity");
  assert.match(st2?.detail || "", /gb=1\(ui=1\)/);
  assert.equal(appMod.appState.guestbook.length, 1);
  const st5 = res.checks.find((c) => c.name === "Stage 5: Ephemeral Guestbook");
  assert.match(st5?.detail || "", /readback=PASS\([^)]*cal=PASS\)/);
  assert.match(st5?.detail || "", /metaEdit=PASS\(/);
  assert.equal(appMod.appState.einkCalIndices, sentinelCal, "Stage 5 must restore previous calibration preview");
  assert.equal(appMod.getCachedBadgePhoto(1), null, "Stage 5 must forget ephemeral self-test slot from photo cache");
  assert.equal(completeEvents.length, 1);
  assert.equal(completeEvents[0].ok, true);
  assert.match(completeEvents[0].summary, /7\/7 checks passed/);
  appMod.appState.transport = null;
});

test("Build v6: zero-eval boot0Factory/bootFactory (including coldBoot) and parseEspruinoJson / MockStorage.readJSON under codeGeneration.strings=false", async (t) => {
  // Construct strict-mode factories inside a VM context with codeGeneration.strings=false and Function omitted.
  const destructure = `const { ${SANDBOX_GLOBAL_KEYS.join(", ")} } = s;`;
  const factorySrc = [
    '"use strict";',
    `function boot0Factory(s) {\n${destructure}\n${POLYFILL_CODE}\n}`,
    `function bootFactory(s) {\n${destructure}\n${BOOT_CODE}\n}`,
    "globalThis.__EXPORTED_FACTORIES__ = { boot0Factory, bootFactory };",
  ].join("\n");

  const noEvalCtx = {
    globalThis: null,
    console,
    Uint8Array,
    Uint16Array,
    Uint32Array,
    Int8Array,
    Float32Array,
    Uint8ClampedArray,
    ArrayBuffer,
    Map,
    Set,
    Promise,
    JSON,
    Math,
    Date,
    Object,
    Array,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    SyntaxError,
    TypeError,
    RangeError,
    parseInt,
    parseFloat,
    isFinite,
    isNaN,
  };
  noEvalCtx.globalThis = noEvalCtx;
  vm.createContext(noEvalCtx, { codeGeneration: { strings: false } });
  assert.throws(() => vm.runInContext('eval("1+1")', noEvalCtx), /Code generation from strings disallowed|eval is not defined/);
  vm.runInContext(factorySrc, noEvalCtx);

  const { boot0Factory, bootFactory } = noEvalCtx.__EXPORTED_FACTORIES__;
  assert.equal(typeof boot0Factory, "function");
  assert.equal(typeof bootFactory, "function");

  const mock = createMockBadgeRuntime({
    boot0Code: null,
    bootCode: null,
    boot0Factory,
    bootFactory,
    firmwareVersion: "2v29",
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    slicedRendering: true,
    enableDirect2bpp: true,
    useFakeTimers: true,
    autoStart: true,
    noEchoNoise: true,
    vectorFontRenderer: createVectorFontRenderer(),
  });
  t.after(() => mock.destroy());

  mock.coldBoot();
  assert.equal(mock.sandbox.Badge._fuguPolyfill, true);
  assert.equal(mock.sandbox.FUGU._status().booted, true);
  await mock.advanceTimeAsync(1500);
  assert.ok(mock.log.renders.length >= 1, "Initial zero-eval factory boot must render idle screen");

  // Second coldBoot() with wakeup cause 7/pin 2 re-invokes boot0Factory + bootFactory cleanly without evalInSandbox.
  mock.log.renders.length = 0;
  mock.coldBoot({ cause: 7, pin: 2 });
  assert.equal(mock.sandbox.Badge._fuguPolyfill, true);
  assert.equal(mock.sandbox.FUGU._status().mode, "ble");
  await mock.advanceTimeAsync(1500);
  assert.ok(mock.log.renders.length >= 1, "coldBoot() with boot0Factory/bootFactory must render BLE idle screen");

  // parseEspruinoJson & MockStorage.readJSON edge cases without eval.
  const trickySample = `{ambientPose:1, bestHolder:'Ada\\': {reef}', escaped:"line1\\nline2\\t\\x41\\u0042\\0", nested:{a:[1,-2.5,3e2,true,false,null], colonStr:"k: {v: [1,2]}"}, _$id$:42}`;
  const parsedDirect = parseEspruinoJson(trickySample);
  assert.equal(parsedDirect.ambientPose, 1);
  assert.equal(parsedDirect.bestHolder, "Ada': {reef}");
  assert.equal(parsedDirect.escaped, "line1\nline2\tAB\0");
  assert.deepEqual(parsedDirect.nested.a, [1, -2.5, 300, true, false, null]);
  assert.equal(parsedDirect.nested.colonStr, "k: {v: [1,2]}");
  assert.equal(parsedDirect._$id$, 42);

  // __proto__ stays own enumerable property without polluting Object.prototype.
  const protoParsed = parseEspruinoJson('{"__proto__":{polluted:true},ok:true}');
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.getOwnPropertyDescriptor(protoParsed, "__proto__")?.value?.polluted, true);

  mock.storage.write("esp_unquoted.json", trickySample);
  assert.deepEqual(mock.storage.readJSON("esp_unquoted.json"), parsedDirect);

  mock.storage.write("esp_invalid.json", "{unclosedKey: 'oops");
  assert.equal(mock.storage.readJSON("esp_invalid.json", true), undefined);
  assert.throws(() => mock.storage.readJSON("esp_invalid.json", false), SyntaxError);
  assert.throws(() => parseEspruinoJson("{badIdent: unquotedVal}"), SyntaxError);
});

test("Build v6: simulator.html aligns 10-LED C-arc (0..9) to left short edge (desktop & <=640px), places BTN1 + USB-C at top center, and secures split-pane iframe", () => {
  const simHtml = fs.readFileSync(path.join(ROOT, "simulator.html"), "utf8");
  const simJs = fs.readFileSync(path.join(ROOT, "js/simulator.js"), "utf8");

  // Top-center BTN1 (with hold meter) + USB-C port inside .sim-top-edge, and right/rear BTN2.
  assert.match(simHtml, /<div class="sim-top-edge">[\s\S]*id="btn-hw-btn1"[\s\S]*id="btn1-hold-fill"[\s\S]*id="sim-usb-port"[\s\S]*USB-C[\s\S]*<\/div>\s*<div class="sim-chassis-row">/);
  assert.match(simHtml, /<div class="sim-chassis-row">[\s\S]*id="sim-badge-hardware"[\s\S]*id="btn-hw-btn2"[^>]*class="sim-hw-btn2"/);
  assert.match(simHtml, /\.sim-hw-btn2\s*\{[^}]*right:\s*0;\s*top:\s*50%;/);
  assert.match(simHtml, /11-entry sprite pack/);
  assert.match(simJs, /11-entry sprite pack/);
  assert.equal(/8-sprite pack/.test(simHtml + simJs), false, "Stale 8-sprite pack copy must be removed");
  assert.match(simJs, /bundled\.boot0Factory/);
  assert.match(simJs, /bundled\.bootFactory/);
  assert.match(simJs, /new Float32Array\(30\)/, "Simulator LED buffers must hold all 10 physical LEDs (30 floats)");
  assert.match(simHtml, /id="sim-webapp-frame"/);
  assert.equal(/<iframe[^>]*id="sim-webapp-frame"[^>]*\bsrc\s*=/i.test(simHtml), false, "Simulator iframe must omit static src so standalone bundle makes zero broken requests");
  assert.match(simJs, /ev\.origin !== window\.location\.origin \|\| ev\.origin === "null" \|\| ev\.source !== frame\.contentWindow/);

  // Desktop CSS: all 10 physical LEDs wrapping left short edge (0..3 bottom-left, 4..5 left edge, 6..9 top-left).
  assert.match(simHtml, /#sim-led-0\s*\{\s*left:\s*46%;\s*bottom:\s*10px;/);
  assert.match(simHtml, /#sim-led-1\s*\{\s*left:\s*34%;\s*bottom:\s*10px;/);
  assert.match(simHtml, /#sim-led-2\s*\{\s*left:\s*22%;\s*bottom:\s*10px;/);
  assert.match(simHtml, /#sim-led-3\s*\{\s*left:\s*10%;\s*bottom:\s*10px;/);
  assert.match(simHtml, /#sim-led-4\s*\{\s*left:\s*10px;\s*top:\s*66%;/);
  assert.match(simHtml, /#sim-led-5\s*\{\s*left:\s*10px;\s*top:\s*34%;/);
  assert.match(simHtml, /#sim-led-6\s*\{\s*left:\s*10%;\s*top:\s*10px;/);
  assert.match(simHtml, /#sim-led-7\s*\{\s*left:\s*22%;\s*top:\s*10px;/);
  assert.match(simHtml, /#sim-led-8\s*\{\s*left:\s*34%;\s*top:\s*10px;/);
  assert.match(simHtml, /#sim-led-9\s*\{\s*left:\s*46%;\s*top:\s*10px;/);

  // Responsive @container (max-width: 640px) preserves all 10 left-edge LEDs and moves BTN2 to bottom.
  const narrowBlock = simHtml.slice(simHtml.indexOf("@container (max-width: 640px)"));
  assert.match(narrowBlock, /#sim-led-0,\s*#sim-led-1,\s*#sim-led-2,\s*#sim-led-3\s*\{[^}]*bottom:\s*10px;/);
  assert.match(narrowBlock, /#sim-led-4,\s*#sim-led-5\s*\{[^}]*left:\s*10px;/);
  assert.match(narrowBlock, /#sim-led-6,\s*#sim-led-7,\s*#sim-led-8,\s*#sim-led-9\s*\{[^}]*top:\s*10px;/);
  assert.match(narrowBlock, /\.sim-hw-btn2\s*\{[^}]*bottom:\s*0;/);
});

test("Build v6: 14-char wide guestbook name ('WWWWWWWWWWWWWW') fits pills on idle/pair/puff/leaderboard and bestHolder fits idle stage 2", async (t) => {
  const renderer = createVectorFontRenderer();
  const wideName = "WWWWWWWWWWWWWW";
  const entries = Array.from({ length: 11 }, (_, k) => ({
    width: SPRITE_SIZE,
    height: SPRITE_SIZE,
    indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(k >= 8 ? 1 : 2),
  }));
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    useFakeTimers: true,
    autoStart: false,
    slicedRendering: true,
    enableDirect2bpp: true,
    noEchoNoise: true,
    vectorFontRenderer: renderer,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", buildSpritesPack(entries));
  mock.storage.writeJSON("state.json", {
    bestMemory: 14,
    bestMemoryHolder: wideName,
    bestPearls: 20,
    bestHolder: wideName,
  });
  mock.storage.writeJSON("guestbook.json", {
    totalVisitors: 2,
    head: 2,
    entries: [
      { num: 2, name: wideName, note: "Wide name check", slot: null, sticker: "happy-fugu", bestMemory: 14, bestPearls: 20 },
      { num: 1, name: "IIIIIIIIIIIIII", note: "Narrow", slot: null, sticker: "crab", bestMemory: 4, bestPearls: 5 },
    ],
  });
  mock.sandbox.FUGU.start();
  await mock.advanceTimeAsync(1500);

  for (const job of [
    { screen: "idle", stage: 0, featuredNum: 2 },
    { screen: "pair", pairNums: [2, 1], fuguSlot: 0, qrTop: true, flipX: false },
    { screen: "puff", featuredNum: 2 },
    { screen: "leaderboard" },
    { screen: "idle", stage: 2, featuredNum: 2 },
  ]) {
    mock.log.renders.length = 0;
    mock.sandbox.FUGU.enqueueRender(job);
    await mock.advanceTimeAsync(1500);
    const r = mock.log.renders[mock.log.renders.length - 1];
    assert.ok(r, `Expected render for ${job.screen}`);

    if (job.screen === "idle" && job.stage === 0) {
      const banner = r.textEntries.find((e) => e.text.includes(wideName));
      assert.ok(banner, "Idle banner must retain full 14-char wideName");
      assert.equal(/^#\d+:/.test(banner.text), false, "Banner must drop #N: prefix");
      assert.ok(measureVectorString(banner.text, banner.fontSize) <= 352, `Idle pill text overflow: fs=${banner.fontSize}`);
    } else if (job.screen === "pair") {
      const banner = r.textEntries.find((e) => e.text.includes(wideName));
      assert.ok(banner, "Pair banner must retain full 14-char wideName");
      assert.equal(/^#\d+:/.test(banner.text), false, "Pair banner must drop #N: prefix");
      assert.ok(measureVectorString(banner.text, banner.fontSize) <= 364, `Pair pill text overflow: fs=${banner.fontSize}`);
    } else if (job.screen === "puff") {
      const banner = r.textEntries.find((e) => e.text.includes(wideName));
      assert.ok(banner, "Puff banner must retain full 14-char wideName");
      assert.equal(/^#\d+:/.test(banner.text), false, "Puff banner must drop #N: prefix");
      assert.ok(measureVectorString(banner.text, banner.fontSize) <= 352, `Puff pill text overflow: fs=${banner.fontSize}`);
    } else if (job.screen === "leaderboard") {
      const memLine = r.textEntries.find((e) => e.text.includes(wideName) && e.text.includes("14 Streak"));
      const pearlLine = r.textEntries.find((e) => e.text.includes(wideName) && e.text.includes("20 Pearls"));
      assert.ok(memLine && pearlLine, "Leaderboard must display full 14-char wideName on both Top 3 lists");
      assert.ok(measureVectorString(memLine.text, memLine.fontSize) <= 356);
      assert.ok(measureVectorString(pearlLine.text, pearlLine.fontSize) <= 356);
    } else if (job.screen === "idle" && job.stage === 2) {
      const memHolderLine = r.textEntries.find((e) => e.text === `14 (${wideName})`);
      const holderLine = r.textEntries.find((e) => e.text === `20 (${wideName})`);
      assert.ok(memHolderLine && holderLine, "Idle stage 2 must keep full 14-char bestMemoryHolder and bestHolder");
      assert.ok(measureVectorString(memHolderLine.text, memHolderLine.fontSize) <= 208, `Idle stage 2 bestMemoryHolder overflow: fs=${memHolderLine.fontSize}`);
      assert.ok(measureVectorString(holderLine.text, holderLine.fontSize) <= 208, `Idle stage 2 bestHolder overflow: fs=${holderLine.fontSize}`);
    }
  }
});

test("Build v6: 176x176 flash-streamed Reef Stickers (<=704B S.read, <=1056B RAM, 2x card, 1x empty & puff), 50,441B FGSP pack, and .bootcde <=76KB", async (t) => {
  assert.equal(STICKER_SPRITE_SIZE, 176);
  const compacted = compactBootCode(BOOT_CODE);
  assert.ok(compacted.length <= 76000, `Compacted .bootcde exceeded 76,000B cap: ${compacted.length}B`);

  // Build exact 11-entry FGSP v1 pack: 0..2 (88x88), 3..7 (176x176), 8..10 (88x88 masks).
  const stickerPatterns = Array.from({ length: 5 }, (_, sIdx) => {
    const idx = new Uint8Array(STICKER_SPRITE_SIZE * STICKER_SPRITE_SIZE);
    for (let y = 0; y < STICKER_SPRITE_SIZE; y++) {
      for (let x = 0; x < STICKER_SPRITE_SIZE; x++) {
        idx[y * STICKER_SPRITE_SIZE + x] = (x + y * 3 + sIdx) & 3;
      }
    }
    return idx;
  });
  const fgspEntries = [];
  for (let i = 0; i < 11; i++) {
    if (i >= 3 && i <= 7) {
      fgspEntries.push({ width: STICKER_SPRITE_SIZE, height: STICKER_SPRITE_SIZE, indices: stickerPatterns[i - 3] });
    } else {
      fgspEntries.push({ width: SPRITE_SIZE, height: SPRITE_SIZE, indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(i >= 8 ? 1 : 2) });
    }
  }
  const pack = buildSpritesPack(fgspEntries);
  assert.equal(pack.length, 50441, `Expected 50,441B 11-entry FGSP pack, got ${pack.length}`);
  const parsed = parseSpritesPackIndex(pack);
  assert.equal(parsed.count, 11);

  const mock = createMockBadgeRuntime({
    bootCode: null,
    boot0Code: POLYFILL_CODE,
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    firmwareVersion: "2v29",
    useFakeTimers: true,
    autoStart: false,
    slicedRendering: true,
    enableDirect2bpp: true,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());

  let trackingPhase = "idle";
  let peakSliceAlloc = 0;
  let maxSpriteRead = 0;
  const noteAlloc = (len) => {
    if (trackingPhase === "slice" && len > peakSliceAlloc) peakSliceAlloc = len;
  };
  const OrigU8 = Uint8Array;
  const OrigAb = ArrayBuffer;
  mock.sandbox.Uint8Array = class extends OrigU8 {
    constructor(a, b, c) {
      if (b !== undefined || c !== undefined) super(a, b, c);
      else super(a);
      noteAlloc(this.byteLength);
    }
  };
  mock.sandbox.ArrayBuffer = class extends OrigAb {
    constructor(len, ...rest) {
      super(len, ...rest);
      noteAlloc(len | 0);
    }
  };
  const origToU8 = mock.sandbox.E.toUint8Array;
  mock.sandbox.E.toUint8Array = (src) => {
    const out = origToU8(src);
    noteAlloc(out ? out.byteLength : 0);
    return out;
  };
  const origRead = mock.storage.read;
  mock.storage.read = (name, off, len) => {
    const res = origRead(name, off, len);
    if (name === "fugu_sprites.bin" && trackingPhase === "slice" && typeof len === "number" && len > maxSpriteRead) {
      maxSpriteRead = len;
    }
    return res;
  };
  const origShow = mock.sandbox.Badge.showRendering;
  let drawImgCallsInRender = [];
  mock.sandbox.Badge.showRendering = (cb) => {
    trackingPhase = "slice_wait";
    return origShow((g) => {
      const origDrawImg = g.drawImage;
      g.drawImage = (img, x, y, opts) => {
        drawImgCallsInRender.push({ width: img.width, height: img.height, x, y });
        return origDrawImg(img, x, y, opts);
      };
      trackingPhase = "slice";
      try {
        return cb(g);
      } finally {
        trackingPhase = "slice_wait";
      }
    }).finally(() => {
      trackingPhase = "idle";
    });
  };

  mock.storage.write("fugu_sprites.bin", pack);
  mock.storage.write(".bootcde", compacted);
  await mock.connection.write('\x10eval(require("Storage").read(".bootcde"));\n');

  // 1) Empty guestbook idle: 1x (176x176) sticker 3 at (12+88, 8+40) = (100, 48).
  drawImgCallsInRender = [];
  mock.log.renders.length = 0;
  mock.sandbox.FUGU.enqueueRender({ screen: "idle", stage: 0 });
  await mock.advanceTimeAsync(2000);
  const emptyRender = mock.log.renders[mock.log.renders.length - 1];
  for (let dy = 0; dy < 176; dy += 4) {
    for (let dx = 0; dx < 176; dx += 4) {
      assert.equal(emptyRender.framebuffer[(48 + dy) * 800 + (100 + dx)], stickerPatterns[0][dy * 176 + dx]);
    }
  }

  // 2) Sticker guestbook entry + puff: 2x direct-2bpp sticker (352x352) on photo card, and 1x (176x176) sticker 4 on puff at (496, 56).
  mock.storage.writeJSON("guestbook.json", {
    totalVisitors: 1,
    head: 1,
    entries: [{ num: 1, name: "ReefFan", note: "Crisp 176px sticker", slot: null, sticker: "starfish" }],
  });
  drawImgCallsInRender = [];
  mock.log.renders.length = 0;
  mock.sandbox.FUGU.enqueueRender({ screen: "puff", featuredNum: 1 });
  await mock.advanceTimeAsync(2000);
  const puffRender = mock.log.renders[mock.log.renders.length - 1];
  assert.equal(drawImgCallsInRender.some((c) => c.width === 352), false, "2x 176x176 sticker photo card must use direct 2bpp blit without drawImage");
  // Photo card at (12, 8) renders sticker 5 (starfish = stickerPatterns[2]) at 2x (352x352).
  for (let sy = 0; sy < 176; sy += 6) {
    for (let sx = 0; sx < 176; sx += 6) {
      const exp = stickerPatterns[2][sy * 176 + sx];
      assert.equal(puffRender.framebuffer[(8 + sy * 2) * 800 + (12 + sx * 2)], exp);
      assert.equal(puffRender.framebuffer[(8 + sy * 2 + 1) * 800 + (12 + sx * 2 + 1)], exp);
    }
  }
  // Puff mascot sprite 4 (puffed-fugu = stickerPatterns[1]) at (496, 56) renders 1x (176x176), staying cleanly inside 800px width.
  for (let dy = 0; dy < 176; dy += 5) {
    for (let dx = 0; dx < 176; dx += 5) {
      assert.equal(puffRender.framebuffer[(56 + dy) * 800 + (496 + dx)], stickerPatterns[1][dy * 176 + dx]);
    }
  }

  assert.ok(maxSpriteRead > 0 && maxSpriteRead <= 704, `Expected <= 704B per S.read for 176px sprites, got ${maxSpriteRead}B`);
  assert.ok(peakSliceAlloc <= 1056, `Expected <= 1,056B peak slice allocation, got ${peakSliceAlloc}B`);
});

test("Build v6: opaque white Fugu belly & eye block dark porthole pixels while exterior stays transparent (flipX false & true)", async (t) => {
  // Sprite 0 (88x88 color): exterior=1 (white/transparent), left band (x 20..29)=3 (red), center belly/eye (x 30..57)=1 (white!), right band (x 58..67)=2 (yellow).
  const fuguColor = new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(1);
  const fuguMask = new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(0);
  for (let y = 20; y < 68; y++) {
    for (let x = 20; x < 68; x++) {
      fuguMask[y * SPRITE_SIZE + x] = 1; // Interior opaque
      if (x < 30) fuguColor[y * SPRITE_SIZE + x] = 3;
      else if (x >= 58) fuguColor[y * SPRITE_SIZE + x] = 2;
      else fuguColor[y * SPRITE_SIZE + x] = 1; // White belly/eye
    }
  }
  const entries = [];
  for (let i = 0; i < 11; i++) {
    if (i === 0) entries.push({ width: SPRITE_SIZE, height: SPRITE_SIZE, indices: fuguColor });
    else if (i === 8) entries.push({ width: SPRITE_SIZE, height: SPRITE_SIZE, indices: fuguMask });
    else if (i >= 3 && i <= 7) entries.push({ width: STICKER_SPRITE_SIZE, height: STICKER_SPRITE_SIZE, indices: new Uint8Array(STICKER_SPRITE_SIZE * STICKER_SPRITE_SIZE).fill(2) });
    else entries.push({ width: SPRITE_SIZE, height: SPRITE_SIZE, indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(1) });
  }
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    boot0Code: POLYFILL_CODE,
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    firmwareVersion: "2v29",
    useFakeTimers: true,
    autoStart: false,
    slicedRendering: true,
    enableDirect2bpp: true,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", buildSpritesPack(entries));
  const blackFv = encodePortraitPayload(new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(0)).rawBytes;
  mock.storage.write("p_0.img", blackFv);
  mock.storage.write("p_1.img", blackFv);
  mock.storage.writeJSON("guestbook.json", {
    totalVisitors: 2,
    head: 2,
    entries: [
      { num: 2, name: "DarkA", note: "Black bg", slot: 0 },
      { num: 1, name: "DarkB", note: "Black bg", slot: 1 },
    ],
  });
  mock.sandbox.FUGU.start();
  await mock.advanceTimeAsync(2000);

  // fuguSlot: 1 places 1.5x (132x132) Fugu at (0, 40), overlapping left black porthole (x=16..368, y=40..392).
  // Scaled x map: dx = floor(sx * 1.5). sx=12 -> dx=18 (px=18, exterior over black porthole),
  // sx=24 -> dx=36 (px=36, left band), sx=44 -> dx=66 (px=66, white belly), sx=62 -> dx=93 (px=93, right band).
  for (const flipX of [false, true]) {
    mock.log.renders.length = 0;
    mock.sandbox.FUGU.enqueueRender({ screen: "pair", pairNums: [2, 1], fuguSlot: 1, qrTop: true, flipX });
    await mock.advanceTimeAsync(2000);
    const r = mock.log.renders[mock.log.renders.length - 1];
    const py = 40 + 66; // sy=44 -> dy=66, right in the vertical center of Fugu & black porthole
    assert.equal(r.framebuffer[py * 800 + 18], 0, `Exterior pixel over black porthole must remain Black (0) when flipX=${flipX}`);
    assert.equal(r.framebuffer[py * 800 + 114], 0, `Right exterior pixel over black porthole must remain Black (0) when flipX=${flipX}`);
    assert.equal(r.framebuffer[py * 800 + 66], 1, `Opaque white belly/eye must block black porthole pixels when flipX=${flipX}`);
    assert.equal(r.framebuffer[py * 800 + 36], flipX ? 2 : 3, `Left fin/band color mismatch for flipX=${flipX}`);
    assert.equal(r.framebuffer[py * 800 + 93], flipX ? 3 : 2, `Right fin/band color mismatch for flipX=${flipX}`);
  }
});

test("Build v6: 1:1 CSS rules, always-smooth previews, un-mirrored capture with mirrored viewfinder pan, and 3-way Replace vs New vs Cancel", async (t) => {
  const css = fs.readFileSync(path.join(ROOT, "styles.css"), "utf8");
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");

  // 1. Strict 1:1 CSS rules and unconditional smooth preview rendering (no smooth toggle checkboxes).
  assert.match(css, /\.porthole-ring canvas\s*\{[^}]*height:\s*auto;\s*aspect-ratio:\s*1\s*\/\s*1;[^}]*image-rendering:\s*auto;/);
  assert.match(css, /\.video-frame video\s*\{[^}]*position:\s*absolute;\s*inset:\s*0;\s*width:\s*100%;\s*height:\s*100%;\s*object-fit:\s*cover;/);
  assert.match(css, /#eink-cal-canvas\s*\{[^}]*image-rendering:\s*auto;/);
  assert.equal(html.includes('id="gb-preview-smooth"'), false, "Guestbook smooth checkbox must be removed");
  assert.equal(html.includes('id="eink-cal-smooth"'), false, "Calibration smooth checkbox must be removed");
  assert.match(html, /id="btn-dialog-alt"[^>]*value="alt"[^>]*hidden>Create New Entry<\/button>/);

  // 2. Setup mocked DOM + localStorage for smooth toggle, camera mirroring/pan, and 3-way Replace/New/Cancel dialog.
  const { documentObj, storageMap } = setupSelfTestDom(t, { hash: "#guestbook", withLocalStorage: true });
  const $id = (id) => documentObj.getElementById(id);

  const drawOps = [];
  const rawTrackCtx = {
    imageSmoothingEnabled: true,
    imageSmoothingQuality: "high",
    save() { drawOps.push("save"); },
    restore() { drawOps.push("restore"); },
    translate(x, y) { drawOps.push(["translate", x, y]); },
    scale(x, y) { drawOps.push(["scale", x, y]); },
    drawImage() { drawOps.push("drawImage"); },
    clearRect() {},
    fillRect() {},
    createImageData: (w = PORTHOLE_SIZE, h = PORTHOLE_SIZE) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
    getImageData: (_x = 0, _y = 0, w = PORTHOLE_SIZE, h = PORTHOLE_SIZE) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
    putImageData() {},
  };
  const origCreateEl = documentObj.createElement;
  let canvasSeq = 0;
  documentObj.createElement = (tag) => {
    const el = origCreateEl(tag);
    if (String(tag).toLowerCase() === "canvas") {
      canvasSeq += 1;
      if (canvasSeq === 1) el.getContext = () => rawTrackCtx;
    }
    return el;
  };

  let nextDialogChoice = "cancel";
  const dialogRequests = [];
  const dlg = $id("app-confirm-dialog");
  dlg.showModal = function () {
    dialogRequests.push({
      title: $id("confirm-dialog-title").textContent,
      confirmLabel: $id("btn-dialog-confirm").textContent,
      altLabel: $id("btn-dialog-alt").textContent,
      altHidden: $id("btn-dialog-alt").hidden,
      cancelLabel: $id("btn-dialog-cancel").textContent,
    });
    this.returnValue = nextDialogChoice;
    const fns = (this.listeners.get("close") || []).splice(0);
    queueMicrotask(() => { for (const fn of fns) fn(); });
  };

  const vidEl = $id("gb-video");
  vidEl.readyState = 4;
  vidEl.videoWidth = 640;
  vidEl.videoHeight = 480;
  const videoFrame = $id("video-frame");
  videoFrame.id = "video-frame";
  videoFrame.getBoundingClientRect = () => ({ width: 320, height: 320 });
  const previewCanvas = $id("gb-preview-canvas");
  previewCanvas.id = "gb-preview-canvas";
  previewCanvas.getBoundingClientRect = () => ({ width: 352, height: 352 });

  const appMod = await import(`../js/app.js?buildV6Ui=${Date.now()}`);
  appMod.wireEvents();

  // Preview size clamping and persistence work cleanly without any smooth toggle checkboxes.
  appMod.applyPreviewDisplaySize(140);
  assert.equal($id("gb-preview-canvas").style.width, "140px");
  assert.equal($id("eink-cal-canvas").style.width, "140px");
  appMod.applyPreviewDisplaySize(352);
  assert.equal($id("gb-preview-canvas").style.width, "352px");
  assert.equal($id("eink-cal-canvas").style.width, "352px");

  // Un-mirrored captureLiveVideoToRaw() with mirrored viewfinder applyLiveVideoTransform() & #video-frame inverted pan X.
  appMod.appState.portraitMode = "camera";
  appMod.appState.cameraMirrored = true;
  appMod.appState.cropZoom = 2;
  appMod.appState.cropPanX = 0.4;
  appMod.appState.cropPanY = -0.2;
  appMod.applyLiveVideoTransform();
  assert.match(vidEl.style.transform, /translate\(20\.000%, 10\.000%\) scale\(2\.000\) scaleX\(-1\)/);

  drawOps.length = 0;
  assert.equal(appMod.captureLiveVideoToRaw(), true);
  assert.equal(drawOps.some((op) => Array.isArray(op) && op[0] === "scale"), false, "captureLiveVideoToRaw must stay un-mirrored even when cameraMirrored=true");

  // Dragging right (+dx) on mirrored #video-frame increases cropPanX, while #gb-preview-canvas decreases cropPanX.
  appMod.appState.cameraStream = { getTracks: () => [] };
  $id("video-placeholder").hidden = true;
  appMod.appState.cropZoom = 2;
  appMod.appState.cropPanX = 0;
  const mkPtr = (x, y) => ({ pointerId: 1, button: 0, clientX: x, clientY: y, target: { closest: () => null } });
  await videoFrame.emit("pointerdown", mkPtr(100, 100));
  await videoFrame.emit("pointermove", mkPtr(140, 100));
  await videoFrame.emit("pointerup", mkPtr(140, 100));
  assert.ok(appMod.appState.cropPanX > 0, `Mirrored #video-frame drag right must increase cropPanX, got ${appMod.appState.cropPanX}`);

  appMod.appState.cropPanX = 0;
  await previewCanvas.emit("pointerdown", mkPtr(100, 100));
  await previewCanvas.emit("pointermove", mkPtr(140, 100));
  await previewCanvas.emit("pointerup", mkPtr(140, 100));
  assert.ok(appMod.appState.cropPanX < 0, `Un-mirrored #gb-preview-canvas drag right must decrease cropPanX, got ${appMod.appState.cropPanX}`);
  appMod.appState.cameraStream = null;

  // 3-way Replace vs Create New Entry vs Cancel dialog.
  const uploads = [];
  appMod.appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "ble",
    async uploadGuestbookEntry(opts) {
      uploads.push({ ...opts });
      const assignedNum = opts.editNum || 12;
      return {
        ok: true,
        num: assignedNum,
        slot: 2,
        guestbook: [{ num: assignedNum, name: opts.name, note: opts.note, slot: 2 }],
        guestbookCount: 1,
        totalVisitors: assignedNum,
      };
    },
  };

  const entry7 = { num: 7, name: "Coral", note: "Original", slot: 2, sticker: null };
  appMod.appState.photoCaptured = true;
  appMod.appState.photoNeedsUpload = true;
  appMod.appState.latestIndices = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(3);
  appMod.loginGuestbookEntry(entry7);
  assert.equal(appMod.appState.editingConfirmPending, true);
  $id("gb-name").value = "Coral";
  $id("gb-note").value = "Edited";

  // Cancel aborts without upload and preserves logged-in editing state.
  nextDialogChoice = "cancel";
  await appMod.handleGuestbookSubmit({ preventDefault() {} });
  assert.equal(dialogRequests.at(-1)?.altLabel, "Create New Entry");
  assert.equal(dialogRequests.at(-1)?.altHidden, false);
  assert.equal(uploads.length, 0);
  assert.equal(appMod.appState.activeProfile?.num, 7);
  assert.equal(appMod.appState.editingEntry?.num, 7);
  assert.equal(appMod.appState.editingConfirmPending, true);

  // Replace submits editNum === 7.
  nextDialogChoice = "confirm";
  await appMod.handleGuestbookSubmit({ preventDefault() {} });
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].editNum, 7);
  assert.equal(appMod.appState.editingConfirmPending, false);

  // Create New Entry clears activeProfile/editingEntry/#gb-keep-photo and submits editNum === undefined.
  appMod.loginGuestbookEntry(entry7);
  $id("gb-keep-photo").checked = true;
  appMod.appState.photoCaptured = true;
  appMod.appState.latestIndices = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(2);
  nextDialogChoice = "alt";
  await appMod.handleGuestbookSubmit({ preventDefault() {} });
  assert.equal(uploads.length, 2);
  assert.equal(uploads[1].editNum, undefined, "Create New Entry must clear editNum");
  assert.equal(uploads[1].keepPhoto, false, "Create New Entry must uncheck keepPhoto");
  assert.equal(appMod.appState.activeProfile?.num, 12);

  // Switching directly from a previously loaded/uploaded photo (photoCaptured=true, photoNeedsUpload=false)
  // to an uncached slot (slot 9) must clear stale photoCaptured/latestIndices without manual resets,
  // so Create New Entry prompts Missing Snapshot and canceling clears activeProfile/editingEntry/#gb-keep-photo.
  const entry8 = { num: 8, name: "Uncached", note: "Original", slot: 9, sticker: null };
  appMod.appState.photoCaptured = true;
  appMod.appState.photoNeedsUpload = false;
  appMod.appState.latestIndices = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(2);
  appMod.loginGuestbookEntry(entry8);
  assert.equal(appMod.appState.photoCaptured, false, "loginGuestbookEntry must clear stale photoCaptured on uncached slot");
  assert.equal(appMod.appState.photoNeedsUpload, false);
  assert.equal(appMod.appState.latestIndices, null, "loginGuestbookEntry must clear stale latestIndices on uncached slot");
  assert.equal($id("gb-keep-photo").checked, true);
  let callIdx = 0;
  dlg.showModal = function () {
    callIdx += 1;
    this.returnValue = callIdx === 1 ? "alt" : "cancel";
    const fns = (this.listeners.get("close") || []).splice(0);
    queueMicrotask(() => { for (const fn of fns) fn(); });
  };
  await appMod.handleGuestbookSubmit({ preventDefault() {} });
  assert.equal(callIdx, 2);
  assert.equal(uploads.length, 2);
  assert.equal(appMod.appState.activeProfile, null);
  assert.equal(appMod.appState.editingEntry, null);
  assert.equal($id("gb-keep-photo").checked, false);
  appMod.appState.transport = null;
});

test("loginGuestbookEntry clears stale photoCaptured and rawCanvas when switching to a sticker entry", async (t) => {
  const { documentObj } = setupSelfTestDom(t, { hash: "#guestbook", withLocalStorage: true });
  const $id = (id) => documentObj.getElementById(id);

  let rawHasPriorPhoto = false;
  let resurrectedPriorPhoto = false;
  let rawCanvasEl = null;
  let rawClearCalls = 0;

  const addPathStubs = (ctx) => {
    for (const fn of [
      "beginPath", "closePath", "moveTo", "lineTo", "quadraticCurveTo",
      "bezierCurveTo", "arc", "ellipse", "roundRect", "rotate", "fill", "stroke",
    ]) {
      if (typeof ctx[fn] !== "function") ctx[fn] = () => {};
    }
    return ctx;
  };

  const origCreateEl = documentObj.createElement;
  let canvasSeq = 0;
  documentObj.createElement = (tag) => {
    const el = origCreateEl(tag);
    if (String(tag).toLowerCase() === "canvas") {
      canvasSeq += 1;
      const origGetCtx = el.getContext.bind(el);
      if (canvasSeq === 1) {
        rawCanvasEl = el;
        el.getContext = (...args) => {
          const ctx = addPathStubs(origGetCtx(...args));
          if (ctx && !ctx._wrappedRaw) {
            ctx._wrappedRaw = true;
            const origClear = ctx.clearRect.bind(ctx);
            ctx.clearRect = (...cArgs) => {
              rawClearCalls += 1;
              rawHasPriorPhoto = false;
              return origClear(...cArgs);
            };
          }
          return ctx;
        };
      } else if (canvasSeq === 2) {
        el.getContext = (...args) => {
          const ctx = addPathStubs(origGetCtx(...args));
          if (ctx && !ctx._wrappedSrc) {
            ctx._wrappedSrc = true;
            const origDraw = ctx.drawImage.bind(ctx);
            ctx.drawImage = (img, ...dArgs) => {
              if (img === rawCanvasEl && rawHasPriorPhoto) {
                resurrectedPriorPhoto = true;
              }
              return origDraw(img, ...dArgs);
            };
          }
          return ctx;
        };
      }
    }
    return el;
  };

  const dlg = $id("app-confirm-dialog");
  const dialogTitles = [];
  dlg.showModal = function () {
    dialogTitles.push($id("confirm-dialog-title").textContent);
    this.returnValue = dialogTitles.length === 1 ? "confirm" : "cancel";
    const fns = (this.listeners.get("close") || []).splice(0);
    queueMicrotask(() => { for (const fn of fns) fn(); });
  };

  const appMod = await import(`../js/app.js?stickerClear=${Date.now()}`);
  const uploads = [];
  appMod.appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "ble",
    async uploadGuestbookEntry(opts) {
      uploads.push({ ...opts });
      return { ok: true, num: opts.editNum || 99, slot: null, guestbook: [], guestbookCount: 0, totalVisitors: 1 };
    },
  };

  // Simulate an active loaded visitor photo (photoCaptured=true, photoNeedsUpload=false, rawCanvas populated).
  appMod.appState.photoCaptured = true;
  appMod.appState.photoNeedsUpload = false;
  appMod.appState.latestIndices = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(3);
  rawHasPriorPhoto = true;
  rawClearCalls = 0;

  // Switching to a sticker-only entry must clear stale photoCaptured and rawCanvas before entering sticker mode.
  const stickerEntry = { num: 4, name: "Starfish", note: "Sticker guest", slot: null, sticker: "starfish" };
  appMod.loginGuestbookEntry(stickerEntry);
  assert.equal(appMod.appState.portraitMode, "sticker");
  assert.equal(appMod.appState.photoCaptured, false, "loginGuestbookEntry must clear stale photoCaptured on sticker entry");
  assert.equal(appMod.appState.photoNeedsUpload, false);
  assert.ok(rawClearCalls >= 1, "loginGuestbookEntry must clear rawCanvas on sticker entry");
  assert.equal(rawHasPriorPhoto, false);

  // Toggling from Sticker mode back to Live Camera mode must NOT resurrect the prior visitor's photo.
  appMod.setPortraitMode("camera");
  assert.equal(appMod.appState.portraitMode, "camera");
  assert.equal(appMod.appState.photoCaptured, false);
  assert.equal(resurrectedPriorPhoto, false, "Toggling back to camera mode must not resurrect prior visitor photo from rawCanvas");

  // Submitting in camera mode without a new snapshot must hit the Missing Snapshot guard instead of uploading prior photo.
  await appMod.handleGuestbookSubmit({ preventDefault() {} });
  assert.deepEqual(dialogTitles, ["Replace #4 (Starfish) or Create New Visitor?", "No Photo Snapshot Taken"]);
  assert.equal(uploads.length, 0);
  appMod.appState.transport = null;
});

test("Build v6.1: hidden-tab single-tick MessageChannel yield, browser support errors, rawWrite enqueue timeout/abort, and __fw off===0 / off>0 safety", async (t) => {
  // 1. Browser support & secure context user-facing errors.
  const insecureDriver = createWebUartDriver({
    window: { isSecureContext: false, location: { protocol: "http:", hostname: "example.com" } },
    navigator: {},
  });
  await assert.rejects(() => insecureDriver.connectAsync({ mode: "ble" }), /HTTPS or localhost/i);
  await assert.rejects(() => insecureDriver.connectAsync({ mode: "serial" }), /HTTPS or localhost/i);

  const unsupportedDriver = createWebUartDriver({
    window: { isSecureContext: true, location: { protocol: "https:", hostname: "googlechromelabs.github.io" } },
    navigator: {},
  });
  await assert.rejects(() => unsupportedDriver.connectAsync({ mode: "ble" }), /Web Bluetooth is not available/i);
  await assert.rejects(() => unsupportedDriver.connectAsync({ mode: "serial" }), /Web Serial is not available/i);

  // 2. Hidden-tab (>120B) fallback uses single-tick MessageChannel yield with zero setTimeout calls and clean close.
  let setTimeoutCalls = 0;
  let writtenBytes = 0;
  let openedChannels = 0;
  let closedPorts = 0;
  class TrackedMessageChannel {
    constructor() {
      openedChannels += 1;
      const inner = new MessageChannel();
      const wrap = (p) => {
        const origClose = p.close.bind(p);
        p.close = () => {
          closedPorts += 1;
          return origClose();
        };
        return p;
      };
      this.port1 = wrap(inner.port1);
      this.port2 = wrap(inner.port2);
    }
  }
  const fakePort = {
    open: async () => {},
    close: async () => {},
    writable: {
      locked: false,
      getWriter() {
        return {
          async write(ab) {
            writtenBytes += ab.byteLength;
          },
          releaseLock() {},
          abort: async () => {},
        };
      },
    },
    readable: {
      getReader() {
        return {
          read() {
            return new Promise((resolve) => {
              fakePort._resolveRead = resolve;
            });
          },
          cancel() {
            if (fakePort._resolveRead) fakePort._resolveRead({ value: undefined, done: true });
            return Promise.resolve();
          },
          releaseLock() {},
        };
      },
    },
  };
  const hiddenDriver = createWebUartDriver({
    window: { isSecureContext: true, location: { protocol: "https:", hostname: "googlechromelabs.github.io" } },
    navigator: { serial: { requestPort: async () => fakePort } },
    document: { hidden: true },
    MessageChannel: TrackedMessageChannel,
    setTimeout(fn, ms) {
      setTimeoutCalls += 1;
      return setTimeout(fn, ms);
    },
    clearTimeout,
  });
  const conn = await hiddenDriver.connectAsync({ mode: "serial", serialPort: fakePort });
  await conn.write("x".repeat(240));
  assert.equal(writtenBytes, 240);
  assert.equal(setTimeoutCalls, 0, "Hidden-tab fallback yield must not call clamped setTimeout");
  assert.equal(openedChannels, 1, "Driver must lazily reuse one MessageChannel per serial connection");

  // Mid-yield close in hidden tab must close both MessageChannel ports cleanly.
  const midYieldP = conn.write("y".repeat(240));
  await conn.close();
  await midYieldP.catch(() => {});
  assert.equal(closedPorts, 2, "close() must close both port1 and port2 of the lazy MessageChannel");

  // 3. rawWrite enqueue-time timeout bounds queued writes and AbortSignal cancels wedged first-party writers.
  let wedgedWriterAborted = false;
  let wedgedPortClosed = false;
  const wedgedPort = {
    async open() {},
    async close() { wedgedPortClosed = true; },
    readable: {
      getReader() {
        return {
          read() {
            return new Promise((resolve) => { wedgedPort._resolveRead = resolve; });
          },
          cancel() {
            if (wedgedPort._resolveRead) wedgedPort._resolveRead({ value: undefined, done: true });
            return Promise.resolve();
          },
          releaseLock() {},
        };
      },
    },
    writable: {
      locked: false,
      getWriter() {
        return {
          write() { return new Promise(() => {}); }, // intentionally wedged
          abort() { wedgedWriterAborted = true; return Promise.resolve(); },
          releaseLock() {},
        };
      },
    },
  };
  const abortDriver = createWebUartDriver({
    window: { isSecureContext: true, location: { protocol: "https:", hostname: "googlechromelabs.github.io" } },
    navigator: { serial: { requestPort: async () => wedgedPort } },
    document: { hidden: false },
    abortTeardownGraceMs: 15,
  });
  const abortTr = createBadgeTransport({ uart: abortDriver, writeTimeoutMs: 40 });
  await abortTr.connect("serial", { serialPort: wedgedPort });
  const w1 = abortTr.rawWrite("first\n", { timeoutMs: 40 });
  const w2 = abortTr.rawWrite("second\n", { timeoutMs: 25 });
  await assert.rejects(() => w2, /timed out after 25ms/);
  await assert.rejects(() => w1, /timed out after 40ms/);
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(wedgedWriterAborted, true, "AbortSignal timeout must abort wedged serial writer");
  assert.equal(wedgedPortClosed, true, "Wedged serial connection must tear down after abort grace window");

  // 4. _writeRawStorageFile protocol safety: off===0 never falsely ACKs, off>0 recovers on throw OR false, mismatch rejects, and global.__fw is deleted in finally.
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    autoStart: false,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  const storage = mock.storage;
  const origWrite = storage.write.bind(storage);

  // 4a. off > 0 throw AND off > 0 false return with matching flash CRC32 recover cleanly; global.__fw cleaned up.
  let injectedThrow = false;
  let injectedFalse = false;
  storage.write = (fn, data, offset, size) => {
    if (fn === ".testbin" && offset === 60 && !injectedThrow) {
      origWrite(fn, data, offset, size);
      injectedThrow = true;
      throw new Error("File already written with different data");
    }
    if (fn === ".testbin" && offset === 120 && !injectedFalse) {
      origWrite(fn, data, offset, size);
      injectedFalse = true;
      return false;
    }
    return origWrite(fn, data, offset, size);
  };
  const tr = createBadgeTransport({
    customConnection: mock.connection,
    chunkSizeRaw: 60,
    ackTimeoutMs: 1200,
    maxRetries: 2,
  });
  const payload = new Uint8Array(200);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 37 + 11) & 0xff;
  await tr.writeRawStorageFile(".testbin", payload);
  assert.equal(injectedThrow, true, "Duplicate write throw must be exercised");
  assert.equal(injectedFalse, true, "Duplicate write falsy return must be exercised");
  assert.equal(mock.sandbox.__fw, undefined, "Transient global.__fw must be deleted after upload");
  const stored = storage.read(".testbin");
  assert.equal(stored.length, payload.length);
  for (let i = 0; i < payload.length; i++) {
    assert.equal(stored.charCodeAt(i), payload[i]);
  }

  // 4b. off === 0 throw against pre-existing stale file with matching first 60 bytes must NOT falsely ACK!
  const stalePayload = new Uint8Array(60);
  stalePayload.set(payload.subarray(0, 60));
  storage.write = origWrite;
  origWrite(".stalebin", stalePayload, 0, 60);
  storage.write = (fn, data, offset, size) => {
    if (fn === ".stalebin" && offset === 0) {
      throw new Error("Storage full");
    }
    return origWrite(fn, data, offset, size);
  };
  const trStale = createBadgeTransport({
    customConnection: mock.connection,
    chunkSizeRaw: 60,
    ackTimeoutMs: 120,
    maxRetries: 1,
  });
  await assert.rejects(() => trStale.writeRawStorageFile(".stalebin", payload), /Chunk ACK:60 timeout/);
  assert.equal(mock.sandbox.__fw, undefined, "Transient global.__fw must be deleted even after error");

  // 4c. Genuine data mismatch at off > 0 still refuses to ACK.
  const trBad = createBadgeTransport({
    customConnection: mock.connection,
    chunkSizeRaw: 60,
    ackTimeoutMs: 120,
    maxRetries: 1,
  });
  const badPayload = new Uint8Array(120).fill(0x55);
  storage.write = (fn, data, offset, size) => {
    if (fn === ".badbin" && offset === 60) {
      origWrite(fn, new Uint8Array(60).fill(0xaa), offset, size);
      throw new Error("File already written with different data");
    }
    return origWrite(fn, data, offset, size);
  };
  await assert.rejects(() => trBad.writeRawStorageFile(".badbin", badPayload), /Chunk ACK:120 timeout/);
  assert.equal(mock.sandbox.__fw, undefined, "Transient global.__fw must be deleted on mismatch failure");
});

test("Serial and BLE abort teardown keeps txChain locked until hardware unwinds, closes errored streams, and unlocks sync throws", async () => {
  // 1. Web Serial: locked-enforcing WritableStream + immediate retry / queued write after timeout never overlaps getWriter().
  function makeLockedSerialPort({ writeFn, onClose }) {
    let resolveRead = null;
    const port = {
      async open() {},
      async close() {
        if (onClose) onClose();
      },
      readable: {
        getReader() {
          return {
            read() {
              return new Promise((resolve) => { resolveRead = resolve; });
            },
            cancel() {
              if (resolveRead) resolveRead({ value: undefined, done: true });
              return Promise.resolve();
            },
            releaseLock() {},
          };
        },
      },
      writable: {
        locked: false,
        getWriter() {
          if (port.writable.locked) {
            throw new TypeError("WritableStream is locked");
          }
          port.writable.locked = true;
          return {
            write(bytes) {
              return writeFn(bytes);
            },
            abort() {
              return Promise.resolve();
            },
            releaseLock() {
              port.writable.locked = false;
            },
          };
        },
      },
    };
    return port;
  }

  let serialOverlapErrors = 0;
  let serialPortClosed = false;
  let serialWriteAttempts = 0;
  const lockedWedgedPort = makeLockedSerialPort({
    writeFn() {
      serialWriteAttempts += 1;
      return new Promise(() => {});
    },
    onClose() {
      serialPortClosed = true;
    },
  });
  const origLockedGetWriter = lockedWedgedPort.writable.getWriter.bind(lockedWedgedPort.writable);
  lockedWedgedPort.writable.getWriter = () => {
    try {
      return origLockedGetWriter();
    } catch (err) {
      serialOverlapErrors += 1;
      throw err;
    }
  };
  const serialAbortDriver = createWebUartDriver({
    window: { isSecureContext: true, location: { protocol: "https:", hostname: "googlechromelabs.github.io" } },
    navigator: { serial: { requestPort: async () => lockedWedgedPort } },
    document: { hidden: false },
    abortTeardownGraceMs: 40,
  });
  const serialTr = createBadgeTransport({ uart: serialAbortDriver, writeTimeoutMs: 15, maxRetries: 3, ackTimeoutMs: 100 });
  await serialTr.connect("serial", { serialPort: lockedWedgedPort });

  let immediateRetryPromise = null;
  const firstTimedOut = assert.rejects(
    () =>
      serialTr.rawWrite("first\n", { timeoutMs: 15 }).catch((err) => {
        immediateRetryPromise = serialTr.rawWrite("retry\n", { timeoutMs: 250 });
        throw err;
      }),
    /timed out after 15ms/
  );
  const queuedAfterTimeout = assert.rejects(
    () => serialTr.rawWrite("queued\n", { timeoutMs: 250 }),
    /Connection closed|Not connected|Badge disconnected|timed out/
  );
  await Promise.all([firstTimedOut, queuedAfterTimeout]);
  assert.ok(immediateRetryPromise, "Immediate retry must be scheduled on timeout");
  await assert.rejects(() => immediateRetryPromise, /Connection closed|Not connected|Badge disconnected|timed out/);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(serialOverlapErrors, 0, "Queued/retry writes must never overlap locked Serial WritableStream");
  assert.equal(serialPortClosed, true);
  assert.equal(serialTr.isConnected(), false);

  // Also verify sendAckLine retry loop (via writeRawStorageFile) never sees WritableStream is locked during grace window.
  let ackOverlapErrors = 0;
  let ackWriteCalls = 0;
  const ackWedgedPort = makeLockedSerialPort({
    writeFn() {
      ackWriteCalls += 1;
      return new Promise(() => {});
    },
  });
  const origAckGetWriter = ackWedgedPort.writable.getWriter.bind(ackWedgedPort.writable);
  ackWedgedPort.writable.getWriter = () => {
    try {
      return origAckGetWriter();
    } catch (err) {
      ackOverlapErrors += 1;
      throw err;
    }
  };
  const ackDriver = createWebUartDriver({
    window: { isSecureContext: true, location: { protocol: "https:", hostname: "googlechromelabs.github.io" } },
    navigator: { serial: { requestPort: async () => ackWedgedPort } },
    document: { hidden: false },
    abortTeardownGraceMs: 40,
  });
  const ackTr = createBadgeTransport({ uart: ackDriver, writeTimeoutMs: 15, maxRetries: 3, ackTimeoutMs: 100 });
  await ackTr.connect("serial", { serialPort: ackWedgedPort });
  await assert.rejects(() => ackTr.writeRawStorageFile(".wedged", new Uint8Array([1, 2, 3])), /timed out|Connection closed|Not connected|Badge disconnected/);
  assert.equal(ackOverlapErrors, 0, "sendAckLine retries after write timeout must never call getWriter() while locked");
  assert.equal(ackWriteCalls, 1, "Only the initial wedged write should reach hardware before close()");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(ackTr.isConnected(), false);

  // 2. Web Serial: when w.abort() causes w.write() to settle before graceTimer, close() must still run (no zombie errored stream).
  let settleOnAbortClosed = false;
  let rejectPendingWrite = null;
  const settleOnAbortPort = makeLockedSerialPort({
    writeFn() {
      return new Promise((_, reject) => {
        rejectPendingWrite = reject;
      });
    },
    onClose() {
      settleOnAbortClosed = true;
    },
  });
  const origGetWriterSettle = settleOnAbortPort.writable.getWriter.bind(settleOnAbortPort.writable);
  settleOnAbortPort.writable.getWriter = () => {
    const w = origGetWriterSettle();
    w.abort = () => {
      if (rejectPendingWrite) rejectPendingWrite(new Error("Stream aborted"));
      return Promise.resolve();
    };
    return w;
  };
  const settleDriver = createWebUartDriver({
    window: { isSecureContext: true, location: { protocol: "https:", hostname: "googlechromelabs.github.io" } },
    navigator: { serial: { requestPort: async () => settleOnAbortPort } },
    document: { hidden: false },
    abortTeardownGraceMs: 250,
  });
  const settleTr = createBadgeTransport({ uart: settleDriver, writeTimeoutMs: 15 });
  await settleTr.connect("serial", { serialPort: settleOnAbortPort });
  await assert.rejects(() => settleTr.rawWrite("err\n", { timeoutMs: 15 }), /timed out after 15ms/);
  // Wait much less than abortTeardownGraceMs (250ms); close() must have run as soon as rawWriteP + abortP settled.
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(settleOnAbortClosed, true, "Port must close when w.write() settles after w.abort() before graceTimer");
  assert.equal(settleTr.isConnected(), false, "Transport must not remain connected with a zombie errored WritableStream");
  assert.equal(settleOnAbortPort.writable.locked, false, "Writer lock must be released");

  // 3. Web Serial: synchronous throw in w.write() must release writer lock so subsequent writes succeed.
  let syncThrowDone = false;
  let syncSucceeded = false;
  const syncThrowPort = makeLockedSerialPort({
    writeFn() {
      if (!syncThrowDone) {
        syncThrowDone = true;
        throw new Error("Sync write failure");
      }
      syncSucceeded = true;
      return Promise.resolve();
    },
  });
  const syncDriver = createWebUartDriver({
    window: { isSecureContext: true, location: { protocol: "https:", hostname: "googlechromelabs.github.io" } },
    navigator: { serial: { requestPort: async () => syncThrowPort } },
    document: { hidden: false },
  });
  const syncConn = await syncDriver.connectAsync({ mode: "serial", serialPort: syncThrowPort });
  await assert.rejects(() => syncConn.write("bad\n"), /Sync write failure/);
  assert.equal(syncThrowPort.writable.locked, false, "Sync throw in w.write() must release writer lock");
  await syncConn.write("good\n");
  assert.equal(syncSucceeded, true, "Subsequent write after sync throw must succeed");
  await syncConn.close();

  // 4. Web Bluetooth: txChain waits for in-flight writeValueWithResponse() to settle or grace-close before next queued write/retry.
  function makeBleEnv({ writeBehavior }) {
    let gattInFlight = 0;
    let gattOverlapErrors = 0;
    let gattDisconnected = false;
    let resolveNextWrite = null;
    const rxChar = {
      addEventListener() {},
      removeEventListener() {},
      async startNotifications() {},
    };
    const txChar = {
      writeValueWithResponse(bytes) {
        if (gattInFlight > 0) {
          gattOverlapErrors += 1;
          return Promise.reject(new Error("NetworkError: GATT operation already in progress"));
        }
        gattInFlight += 1;
        return writeBehavior(bytes, () => {
          gattInFlight -= 1;
        }, (res) => { resolveNextWrite = res; });
      },
    };
    const service = {
      async getCharacteristic(uuid) {
        if (uuid.endsWith("0003-b5a3-f393-e0a9-e50e24dcca9e")) return rxChar;
        return txChar;
      },
    };
    const server = {
      async connect() { return server; },
      async getPrimaryService() { return service; },
      disconnect() { gattDisconnected = true; },
    };
    const device = {
      gatt: server,
      addEventListener() {},
      removeEventListener() {},
    };
    return {
      env: {
        window: { isSecureContext: true, location: { protocol: "https:", hostname: "googlechromelabs.github.io" } },
        navigator: { bluetooth: { async requestDevice() { return device; } } },
        abortTeardownGraceMs: 80,
      },
      getOverlapErrors: () => gattOverlapErrors,
      isDisconnected: () => gattDisconnected,
      getResolveNext: () => resolveNextWrite,
    };
  }

  // 4a. First GATT write times out at 15ms, settles at 35ms (<80ms grace); immediate retry must wait and succeed with zero overlap.
  let bleWriteCount = 0;
  const slowBle = makeBleEnv({
    writeBehavior(_bytes, done) {
      bleWriteCount += 1;
      if (bleWriteCount === 1) {
        return new Promise((resolve) => {
          setTimeout(() => {
            done();
            resolve();
          }, 35);
        });
      }
      done();
      return Promise.resolve();
    },
  });
  const slowBleDriver = createWebUartDriver(slowBle.env);
  const slowBleTr = createBadgeTransport({ uart: slowBleDriver, writeTimeoutMs: 15 });
  await slowBleTr.connect("ble");
  let bleRetryP = null;
  await assert.rejects(
    () =>
      slowBleTr.rawWrite("slow\n", { timeoutMs: 15 }).catch((err) => {
        bleRetryP = slowBleTr.rawWrite("retry\n", { timeoutMs: 200 });
        throw err;
      }),
    /timed out after 15ms/
  );
  await bleRetryP;
  assert.equal(bleWriteCount, 2);
  assert.equal(slowBle.getOverlapErrors(), 0, "BLE retry must wait until in-flight GATT write settles");
  assert.equal(slowBle.isDisconnected(), false, "Settling within grace window keeps BLE link open");
  await slowBleTr.disconnect();

  // 4b. Wedged GATT write never settles: immediate retry waits for grace teardown, then fails cleanly with zero overlap.
  const wedgedBle = makeBleEnv({
    writeBehavior() {
      return new Promise(() => {});
    },
  });
  wedgedBle.env.abortTeardownGraceMs = 25;
  const wedgedBleDriver = createWebUartDriver(wedgedBle.env);
  const wedgedBleTr = createBadgeTransport({ uart: wedgedBleDriver, writeTimeoutMs: 15 });
  await wedgedBleTr.connect("ble");
  let wedgedBleRetryP = null;
  await assert.rejects(
    () =>
      wedgedBleTr.rawWrite("wedged\n", { timeoutMs: 15 }).catch((err) => {
        wedgedBleRetryP = wedgedBleTr.rawWrite("retry\n", { timeoutMs: 200 });
        throw err;
      }),
    /timed out after 15ms/
  );
  await assert.rejects(() => wedgedBleRetryP, /Connection closed|Not connected|Badge disconnected/);
  assert.equal(wedgedBle.getOverlapErrors(), 0, "Queued BLE retry must never overlap wedged GATT write");
  assert.equal(wedgedBle.isDisconnected(), true);

  // 4c. Multi-chunk BLE write aborted on chunk 1 when GATT settles within abortTeardownGraceMs must close the BLE link.
  let multiBleWriteCount = 0;
  let multiBleAbortCtrl = new AbortController();
  const multiBle = makeBleEnv({
    writeBehavior(_bytes, done) {
      multiBleWriteCount += 1;
      if (multiBleWriteCount === 1) {
        return new Promise((resolve) => {
          setTimeout(() => {
            done();
            resolve();
          }, 25);
        });
      }
      done();
      return Promise.resolve();
    },
  });
  multiBle.env.abortTeardownGraceMs = 80;
  const multiBleDriver = createWebUartDriver(multiBle.env);
  const multiBleConn = await multiBleDriver.connectAsync({ mode: "ble" });
  setTimeout(() => multiBleAbortCtrl.abort(), 10);
  await assert.rejects(
    () => multiBleConn.write("m".repeat(50) + "\n", { signal: multiBleAbortCtrl.signal }),
    (err) => err && err.name === "AbortError"
  );
  // Wait for chunk 1's in-flight GATT write (25ms < 80ms grace) to settle and verify close() runs anyway.
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(multiBleWriteCount, 1, "Chunk 2 must never be sent after chunk 1 aborts");
  assert.equal(multiBle.isDisconnected(), true, "Multi-chunk BLE abort on chunk 1 must close GATT link even within grace window");
  await assert.rejects(() => multiBleConn.write("retry\n"), /Connection closed/);

  // 4d. Multi-chunk BLE write aborted on chunk 2 (off > 0) when GATT settles within grace window must also close the BLE link.
  let multiBle2Count = 0;
  let multiBle2AbortCtrl = new AbortController();
  const multiBle2 = makeBleEnv({
    writeBehavior(_bytes, done) {
      multiBle2Count += 1;
      if (multiBle2Count === 2) {
        return new Promise((resolve) => {
          setTimeout(() => {
            done();
            resolve();
          }, 25);
        });
      }
      done();
      return Promise.resolve();
    },
  });
  multiBle2.env.abortTeardownGraceMs = 80;
  const multiBle2Driver = createWebUartDriver(multiBle2.env);
  const multiBle2Conn = await multiBle2Driver.connectAsync({ mode: "ble" });
  const multiBle2P = multiBle2Conn.write("n".repeat(50) + "\n", { signal: multiBle2AbortCtrl.signal });
  setTimeout(() => multiBle2AbortCtrl.abort(), 10);
  await assert.rejects(() => multiBle2P, (err) => err && err.name === "AbortError");
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(multiBle2Count, 2);
  assert.equal(multiBle2.isDisconnected(), true, "Multi-chunk BLE abort on chunk 2 must close GATT link");
  await assert.rejects(() => multiBle2Conn.write("retry\n"), /Connection closed/);

  // 5. Web Serial >120B write aborted during inter-chunk yield must close the serial port cleanly.
  let yieldAbortPortClosed = false;
  let yieldAbortCloseEvents = 0;
  const yieldSubChunks = [];
  const yieldAbortCtrl = new AbortController();
  const yieldAbortPort = makeLockedSerialPort({
    writeFn(bytes) {
      yieldSubChunks.push(bytes.byteLength);
      if (yieldSubChunks.length === 1) {
        setTimeout(() => yieldAbortCtrl.abort(), 10);
      }
      return Promise.resolve();
    },
    onClose() {
      yieldAbortPortClosed = true;
    },
  });
  const yieldAbortDriver = createWebUartDriver({
    window: { isSecureContext: true, location: { protocol: "https:", hostname: "googlechromelabs.github.io" } },
    navigator: { serial: { requestPort: async () => yieldAbortPort } },
    document: { hidden: false },
    serialYieldMs: 50,
  });
  const yieldAbortConn = await yieldAbortDriver.connectAsync({ mode: "serial", serialPort: yieldAbortPort });
  yieldAbortConn.on("close", () => { yieldAbortCloseEvents += 1; });
  let yieldRetryPromise = null;
  await assert.rejects(
    () =>
      yieldAbortConn.write("s".repeat(140) + "\n", { signal: yieldAbortCtrl.signal }).catch((err) => {
        yieldRetryPromise = yieldAbortConn.write("retry\n");
        throw err;
      }),
    (err) => err && err.name === "AbortError"
  );
  await assert.rejects(() => yieldRetryPromise, /Connection closed/);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(yieldSubChunks, [48], "Only sub-chunk 1 should be written before inter-chunk yield abort");
  assert.equal(yieldAbortPortClosed, true, "Aborting >120B Serial write during inter-chunk yield must close port");
  assert.equal(yieldAbortCloseEvents, 1, "Port close event must fire once");
});

test("Build v8: flash-streamed sprites <=352B, bit-exact 1.5x shift formula, compact FUGU.s probe, & selftest console filter", async (t) => {
  // 1. Exhaustive bit-exact proof of 1.5x 2bpp shift formula across all 256 x 256 (a0, a1) pairs.
  for (let a0 = 0; a0 < 256; a0++) {
    const p0 = (a0 >> 6) & 3, p1 = (a0 >> 4) & 3, p2 = (a0 >> 2) & 3, p3 = a0 & 3;
    const exp0 = (p0 << 6) | (p0 << 4) | (p1 << 2) | p2;
    assert.equal((a0 & 192) | (a0 >> 2), exp0);
    for (let a1 = 0; a1 < 256; a1++) {
      const p4 = (a1 >> 6) & 3, p5 = (a1 >> 4) & 3, p6 = (a1 >> 2) & 3, p7 = a1 & 3;
      const exp1 = (p2 << 6) | (p3 << 4) | (p4 << 2) | p4;
      const exp2 = (p5 << 6) | (p6 << 4) | (p6 << 2) | p7;
      assert.equal(((a0 << 4) & 240) | ((a1 >> 4) & 12) | (a1 >> 6), exp1);
      assert.equal(((a1 << 2) & 240) | (a1 & 15), exp2);
    }
  }

  // 2. Real runtime with 11-entry FGSP (88x88 Fugu + 176x176 stickers + 88x88 opacity masks):
  //    every Storage.read on fugu_sprites.bin & p_*.img during pair stays <= 352B!
  const spList = [];
  for (let i = 0; i < 3; i++) {
    const idx = new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(1);
    for (let y = 20; y < 68; y++) for (let x = 20; x < 68; x++) idx[y * SPRITE_SIZE + x] = (x + y + i) & 3;
    spList.push({ width: SPRITE_SIZE, height: SPRITE_SIZE, indices: idx });
  }
  for (let i = 3; i < 8; i++) {
    const idx = new Uint8Array(176 * 176);
    for (let k = 0; k < idx.length; k++) idx[k] = (k + i) & 3;
    spList.push({ width: 176, height: 176, indices: idx });
  }
  for (let i = 8; i < 11; i++) {
    const mask = new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(0);
    for (let y = 30; y < 58; y++) for (let x = 30; x < 58; x++) mask[y * SPRITE_SIZE + x] = 1;
    spList.push({ width: SPRITE_SIZE, height: SPRITE_SIZE, indices: mask });
  }
  const pack = buildSpritesPack(spList);
  const mock = createMockBadgeRuntime({
    board: "ESP32C3_IDF4",
    version: "2v29",
    omitNativeBadge: true,
    boot0Code: POLYFILL_CODE,
    bootCode: BOOT_CODE,
    spritesPackBytes: pack,
    enableDirect2bpp: true,
    useFakeTimers: true,
  });
  t.after(() => mock.destroy());

  const fvIndices = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE);
  for (let k = 0; k < fvIndices.length; k++) fvIndices[k] = (k * 3) & 3;
  const fvBytes = encodePortholePortrait(fvIndices);
  mock.storage.write("p_0.img", fvBytes, 0, fvBytes.length);
  mock.storage.writeJSON("guestbook.json", {
    totalVisitors: 2,
    head: 1,
    archiveCount: 0,
    entries: [
      { num: 2, name: "PhotoGuest", note: "FV photo", slot: 0, sticker: null },
      { num: 1, name: "StickerGuest", note: "176 sticker", slot: null, sticker: "happy-fugu" },
    ],
  });

  let maxSpriteRead = 0;
  let maxPhotoRead = 0;
  let gcCalls = 0;
  const origRead = mock.storage.read.bind(mock.storage);
  mock.storage.read = (fn, off, len) => {
    const out = origRead(fn, off, len);
    if (fn === "fugu_sprites.bin" && typeof len === "number") maxSpriteRead = Math.max(maxSpriteRead, len);
    if (fn === "p_0.img" && typeof len === "number") maxPhotoRead = Math.max(maxPhotoRead, len);
    return out;
  };
  const origMem = mock.sandbox.process.memory;
  mock.sandbox.process.memory = (gc) => {
    if (gc) gcCalls += 1;
    return origMem(gc);
  };

  mock.sandbox.FUGU.enqueueRender({ screen: "pair", pairNums: [2, 1], fuguSlot: 0, qrTop: true, flipX: true });
  await mock.advanceTimeAsync(4000);
  await mock.flushMicrotasks();
  assert.equal(mock.sandbox.FUGU._status().lastFault, null);
  assert.ok(maxSpriteRead <= 352, `Expected all fugu_sprites.bin reads <= 352B (streamed from flash), got ${maxSpriteRead}B`);
  assert.ok(maxPhotoRead <= 352, `Expected all p_0.img reads <= 352B (4-row strips), got ${maxPhotoRead}B`);
  assert.ok(gcCalls >= 10, `Expected periodic slice GC passes to prevent flat fragmentation, got ${gcCalls}`);

  // 3. Compact probeRenderStatus uses FUGU.s(id) (<= 100B wire line) and falls back cleanly when FUGU.s is absent.
  const wireCmds = [];
  const spyConn = {
    isOpen: true,
    on: (ev, fn) => mock.connection.on(ev, fn),
    close: () => mock.connection.close(),
    write(data, cb) {
      wireCmds.push(String(data));
      return mock.connection.write(data, cb);
    },
  };
  const tx = createBadgeTransport({
    customConnection: spyConn,
    rpcTimeoutMs: 2500,
    writeTimeoutMs: 2500,
    ackTimeoutMs: 1500,
  });
  t.after(() => tx.disconnect());
  const sRes = await tx.probeRenderStatus(2000);
  assert.equal(sRes.ok, true);
  assert.equal(sRes.hasFugu, true);
  assert.equal(wireCmds.length, 1, "FUGU.s fast path should complete in 1 compact wire command");
  assert.ok(wireCmds[0].length <= 100, `Expected FUGU.s wire command <= 100B, got ${wireCmds[0].length}B`);

  // Fallback path when FUGU.s is absent (older firmware).
  delete mock.sandbox.FUGU.s;
  wireCmds.length = 0;
  const fbRes = await tx.probeRenderStatus(2000);
  assert.equal(fbRes.ok, true);
  assert.equal(fbRes.hasFugu, true);
  assert.equal(wireCmds.length, 2, "Missing FUGU.s should trigger fallback framed eval");

  // 4. findFatalConsoleError ignores host [selftest] and [autoloop] lines while still catching badge UART LOW_MEMORY.
  setupSelfTestDom(t, { hash: "#install" });
  const appMod = await import(`../js/app.js?buildV8=${Date.now()}`);
  const mark = Math.max(appMod.appState.consoleLineSeq, appMod.appState.consoleLines.length);
  appMod.appendConsoleLine("[selftest] Aborting render wait: memory error flag reported (LOW_MEMORY)");
  appMod.appendConsoleLine("[autoloop] Iteration #2 reported LOW_MEMORY");
  assert.equal(appMod.findFatalConsoleError(mark), "", "Host [selftest]/[autoloop] lines must not trip findFatalConsoleError");
  appMod.appendConsoleLine("Execution Interrupted: LOW_MEMORY");
  assert.match(appMod.findFatalConsoleError(mark), /LOW_MEMORY/);
});

test("Build v9: full serial installBadgeApp + verifyFlashFileCrc keeps every wire line <= 120B, cleans global.__q, and recovers CRC digest timeout", async (t) => {
  const spritesPackBytes = buildSpritesPack(
    Array.from({ length: 8 }, () => ({ width: SPRITE_SIZE, height: SPRITE_SIZE, indices: new Uint8Array(SPRITE_SIZE * SPRITE_SIZE).fill(1) }))
  );
  const mock = createMockBadgeRuntime({
    board: "ESP32C3_IDF4",
    version: "2v29",
    omitNativeBadge: true,
    boot0Code: null,
    bootCode: null,
    useFakeTimers: false,
  });
  t.after(() => mock.destroy());

  const wireLens = [];
  let dropFirstDigestEval = true;
  let dupStageChunkOnce = true;
  let ctrlCRetries = 0;
  const serialSpy = {
    isOpen: true,
    on: (ev, fn) => mock.connection.on(ev, fn),
    close: () => mock.connection.close(),
    write(data, cb) {
      const s = String(data);
      wireLens.push(s.length);
      if (s.includes("\x03")) ctrlCRetries += 1;
      // Simulate duplicate execution of staged chunk 1 (timeout retry after Espruino already ran it).
      if (dupStageChunkOnce && s.includes("global.__q[1]=")) {
        dupStageChunkOnce = false;
        mock.connection.write(s.replace(/print\("\\nACK:2"\)/, "void 0"), () => {});
        if (cb) cb();
        return;
      }
      if (dropFirstDigestEval && s.includes("eval(_q)") && Array.isArray(mock.sandbox.__q) && mock.sandbox.__q.join("").includes("E.CRC32")) {
        dropFirstDigestEval = false;
        if (cb) cb();
        return;
      }
      return mock.connection.write(data, cb);
    },
  };
  const tx = createBadgeTransport({
    uart: { ports: [], async connectAsync() { return serialSpy; } },
    rpcTimeoutMs: 250,
    ackTimeoutMs: 500,
    writeTimeoutMs: 2000,
  });
  t.after(() => tx.disconnect());
  await tx.connect("serial");

  const tinyBoot = `/* tiny */ (function(G){G.FUGU={rpc:function(r){print("\\x02"+JSON.stringify({ok:true,id:r.id,fw:"2v29",booted:true,state:{},guestbook:[],guestbookCount:0,totalVisitors:0,hasSprites:true})+"\\x03");},d:function(id){print("\\x02"+JSON.stringify({ok:true,id:id,fw:"2v29",board:"ESP32C3_IDF4",hasBadge:true,hasPolyfill:true,hasFugu:true,status:G.FUGU._status(),files:require("Storage").list(),errFlags:[]})+"\\x03");},_status:function(){return{booted:true,renderBusy:false,lastFault:null};},_teardown:function(){return false;}};})(global);`;
  const tinyBoot0 = `/* boot0 */ (function(G){G.Badge={_fuguPolyfill:true,_teardown:function(){},showRendering:function(){return Promise.resolve();}};})(global);`;
  const res = await tx.installBadgeApp({
    bootCode: tinyBoot,
    polyfillCode: tinyBoot0,
    spritesPackBytes,
    preserveGuestbook: true,
  });
  assert.equal(res.installedPolyfill, true);
  assert.equal(mock.sandbox.__q, undefined, "global.__q must be deleted after staged serial execution");
  assert.equal(mock.sandbox.__fw, undefined, "global.__fw must be deleted after raw storage upload");
  assert.equal(dupStageChunkOnce, false, "Idempotent indexed staging retry must have been exercised cleanly");
  assert.equal(ctrlCRetries >= 1, true, "Timed-out readFlashRollingDigest must recover via Ctrl-C retry");
  const maxWire = Math.max(...wireLens);
  assert.ok(maxWire <= SERIAL_FALLBACK_THRESHOLD, `Every serial wire line during full install must stay <= ${SERIAL_FALLBACK_THRESHOLD}B, got ${maxWire}B`);
});

test("Serial staged eval(_q) failure/timeout cleans up global.__q in rpc, sendFramedEval, and sendAckLine", async (t) => {
  const mock = createMockBadgeRuntime({
    board: "ESP32C3_IDF4",
    version: "2v29",
    omitNativeBadge: true,
    boot0Code: null,
    bootCode: null,
    useFakeTimers: false,
  });
  t.after(() => mock.destroy());

  let dropEvalQ = false;
  let deleteQCount = 0;
  const serialSpy = {
    isOpen: true,
    on: (ev, fn) => mock.connection.on(ev, fn),
    close: () => mock.connection.close(),
    write(data, cb) {
      const s = String(data);
      if (s.includes("delete global.__q\n")) deleteQCount += 1;
      if (dropEvalQ && s.includes("eval(_q)")) {
        if (cb) cb();
        return;
      }
      return mock.connection.write(data, cb);
    },
  };
  const tx = createBadgeTransport({
    uart: { ports: [], async connectAsync() { return serialSpy; } },
    rpcTimeoutMs: 120,
    ackTimeoutMs: 120,
    writeTimeoutMs: 500,
    maxRetries: 2,
  });
  t.after(() => tx.disconnect());
  await tx.connect("serial");

  // 1. rpc() timeout after staging must delete global.__q.
  dropEvalQ = true;
  await assert.rejects(() => tx.rpc("ping", { pad: "x".repeat(120) }, 120), /timed out/);
  assert.equal(mock.sandbox.__q, undefined, "rpc() must delete global.__q if eval(_q) times out");
  assert.equal(deleteQCount, 1);

  // 2. sendFramedEval() timeout after staging must delete global.__q.
  await assert.rejects(() => tx.readRawStorageFile("guestbook.json", { encoding: "text" }), /timed out/);
  assert.equal(mock.sandbox.__q, undefined, "sendFramedEval() must delete global.__q if eval(_q) times out");
  assert.equal(deleteQCount, 2);

  // 3. sendAckLine() final-attempt timeout after staging must delete global.__q.
  await assert.rejects(() => tx.writeRawStorageFile("tmp.bin", new Uint8Array(120)), /Chunk ACK:0 timeout/);
  assert.equal(mock.sandbox.__q, undefined, "sendAckLine() must delete global.__q when final attempt eval(_q) fails");
  assert.equal(deleteQCount, 3);
});

test("Build v8: Hub waking guide, legacy mascot name removed, removed footer, adjacent preview size controls, and auto-scoped SVG gradient IDs", () => {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "styles.css"), "utf8");
  const appJs = fs.readFileSync(path.join(ROOT, "js/app.js"), "utf8");
  const epaperJs = fs.readFileSync(path.join(ROOT, "js/epaper.js"), "utf8");
  const simJs = fs.readFileSync(path.join(ROOT, "js/simulator.js"), "utf8");

  // 1. Hub Waking & Connecting guide heading matches Fishbowl Guestbook size (1.15rem) and list matches lead size (1.03rem).
  assert.match(html, /<h2 class="hub-wake-heading">Waking &amp; Connecting to the badge:<\/h2>/);
  assert.match(html, /Turn on the badge with the switch on the back\./);
  assert.match(html, /Press the button on the back to wake up Bluetooth \(BLE\)\./);
  assert.match(html, /<li>or plug in over USB-C\.<\/li>/);
  assert.match(html, /Then use the Connect button at top of page\./);
  assert.match(css, /\.hub-wake-heading\s*\{[^}]*font-size:\s*1\.15rem;/);
  assert.match(css, /\.hub-wake-list\s*\{[^}]*font-size:\s*1\.03rem;/);

  // 2. Zero legacy cookie-nickname mascot references across UI, JS, firmware, and docs.
  const bannedMascotWord = ["or", "eo"].join("");
  const bannedMascotRe = new RegExp(`\\b${bannedMascotWord}\\b|${bannedMascotWord.toUpperCase()}_`, "i");
  for (const [label, src] of [
    ["index.html", html],
    ["js/app.js", appJs],
    ["js/epaper.js", epaperJs],
    ["js/simulator.js", simJs],
    ["README.md", fs.readFileSync(path.join(ROOT, "README.md"), "utf8")],
    ["badge/fugu_badge_app.js", BOOT_CODE],
  ]) {
    assert.equal(bannedMascotRe.test(src), false, `${label} must not contain legacy mascot nickname references`);
  }

  // 3. Footer removed from index.html.
  assert.equal(html.includes('<footer class="app-footer">'), false, "Legacy footer must be removed from index.html");
  assert.equal(
    html.includes("Espruino ePaper Badge (800x480 Black, White, Yellow, Red"),
    false,
    "Legacy footer text must be removed from index.html"
  );

  // 4. Preview size buttons placed inside preview stage adjacent to preview canvas on both Guestbook and Calibration.
  const gbStageIdx = html.indexOf('class="porthole-preview-stage"');
  const gbSlidersIdx = html.indexOf('id="dither-sliders"');
  const gbPresetIdx = html.indexOf('aria-label="Guestbook preview display size presets"');
  assert.ok(gbStageIdx > 0 && gbPresetIdx > gbStageIdx && gbPresetIdx < gbSlidersIdx, "Guestbook preview size buttons must be inside porthole-preview-stage adjacent to preview");

  const calStageIdx = html.indexOf('class="eink-cal-preview-stage"');
  const calPresetIdx = html.indexOf('aria-label="Calibration preview display size presets"');
  assert.ok(calStageIdx > 0 && calPresetIdx > calStageIdx, "Calibration preview size buttons must be inside eink-cal-preview-stage adjacent to preview");

  // 5. Don't Puff copy, Rules heading, coach quote, and no "Zero-Luck" or "Diving (Zero-Luck Active)".
  assert.equal(html.includes("Zero-Luck"), false, "index.html must not contain 'Zero-Luck'");
  assert.equal(appJs.includes("Diving (Zero-Luck Active)"), false, "js/app.js must not contain 'Diving (Zero-Luck Active)'");
  assert.match(html, /<h1>Don't Puff!<\/h1>/);
  assert.match(html, /<p class="legend-title">Rules<\/p>/);
  assert.match(html, /Open the clams to find pearls! But watch out for my puffer friends swimming around!/);
  assert.match(html, /partial credit/i);

  // 6. Auto-scoped SVG gradient IDs prevent duplicate id="a".."d" across inline Fugu SVGs, while explicit idPrefix="" stays deterministic.
  const svg1 = getFuguSvg("cruising", { noBubbles: true });
  const svg2 = getFuguSvg("puffed", { flipX: true });
  const id1 = svg1.match(/linearGradient id="([^"]+)"/)?.[1];
  const id2 = svg2.match(/linearGradient id="([^"]+)"/)?.[1];
  assert.ok(id1 && id2 && id1 !== id2, `Inline getFuguSvg calls must emit distinct gradient IDs (${id1} vs ${id2})`);
  const svgFixed = getFuguSvg("cruising", { idPrefix: "" });
  assert.match(svgFixed, /linearGradient id="d"/);

  // 7. Closed clam and open clam with pearl SVGs render valid markup.
  const closedClam = getClosedClamSvg();
  const openClam = getOpenClamPearlSvg();
  assert.match(closedClam, /class="dp-clam-closed-svg"/);
  assert.match(openClam, /class="dp-clam-open-svg"/);
});

test("Build v8: transport rpc({ waitForTransfer: true }) waits behind withTransferLock and rejects on disconnect", async (t) => {
  const mock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v30",
    autoStart: false,
    useFakeTimers: false,
    noEchoNoise: true,
  });
  t.after(() => mock.destroy());
  mock.sandbox.FUGU.start();
  await mock.flushMicrotasks();

  let releaseUploadGate;
  const uploadGate = new Promise((resolve) => { releaseUploadGate = resolve; });
  const events = [];
  const wrappedConn = {
    on: (ev, fn) => mock.connection.on(ev, fn),
    close: () => mock.connection.close(),
    write(data, cb) {
      const s = String(data);
      if (s.includes('"op":"record_score"')) events.push("rpc:record_score");
      if (s.includes("FUGU.wr(")) events.push("upload:chunk");
      if (s.includes('"op":"wr_start"')) {
        events.push("upload:start");
        uploadGate.then(() => mock.connection.write(data, cb));
        return;
      }
      return mock.connection.write(data, cb);
    },
  };

  const tx = createBadgeTransport({
    customConnection: wrappedConn,
    rpcTimeoutMs: 2500,
    ackTimeoutMs: 2500,
  });
  t.after(() => tx.disconnect());

  // Start a chunked upload (holds transfer lock), then issue a score RPC with waitForTransfer: true.
  const uploadPromise = tx.uploadGuestbookEntry({
    name: "Coral",
    note: "Hello",
    indices: new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(1),
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(tx.isTransferBusy(), true, "Upload must hold transfer lock");

  const scorePromise = tx.rpc(
    "record_score",
    { game: "memory", score: 5, name: "Coral" },
    undefined,
    { waitForTransfer: true }
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(events.includes("rpc:record_score"), false, "record_score must wait until transfer lock releases");

  releaseUploadGate();
  const [upRes, scRes] = await Promise.all([uploadPromise, scorePromise]);
  assert.equal(upRes.ok, true);
  assert.equal(scRes.ok, true);
  assert.equal(scRes.state.bestMemory, 5);
  assert.ok(
    events.lastIndexOf("upload:chunk") < events.indexOf("rpc:record_score"),
    "record_score must execute strictly after all upload chunks finish"
  );

  // Disconnect while waiting on transfer lock rejects cleanly.
  let releaseGate2;
  const gate2 = new Promise((resolve) => { releaseGate2 = resolve; });
  const conn2 = {
    listeners: new Map(),
    on(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, []);
      this.listeners.get(ev).push(fn);
    },
    close() {
      for (const fn of this.listeners.get("close") || []) fn();
    },
    write(data, cb) {
      if (String(data).includes("wr_start")) {
        gate2.then(() => { if (cb) cb(); });
        return;
      }
      if (cb) cb();
    },
  };
  const tx2 = createBadgeTransport({ customConnection: conn2, rpcTimeoutMs: 2000 });
  const up2 = tx2.uploadGuestbookEntry({
    name: "Drop",
    note: "Test",
    indices: new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(2),
  });
  await new Promise((r) => setTimeout(r, 15));
  const waitingRpc = tx2.rpc("record_score", { game: "memory", score: 3 }, undefined, { waitForTransfer: true });
  await tx2.disconnect();
  releaseGate2();
  await assert.rejects(() => waitingRpc, /disconnected/i);
  await up2.catch(() => {});
});

test("Build v8: immediate Guestbook login during upload, concurrent Reef Memory score sync, rollback on failure, and Don't Puff clam/pearl/puffer visuals", async (t) => {
  const { elMap, documentObj, storageMap } = setupSelfTestDom(t, { hash: "#guestbook", withLocalStorage: true });
  const $id = (id) => documentObj.getElementById(id);

  const appMod = await import(`../js/app.js?buildV8Ui=${Date.now()}`);
  const { appState } = appMod;

  // Prepare a captured Guestbook portrait (all red=3 pixels inside porthole).
  const sampleIndices = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(3);
  appState.portraitMode = "camera";
  appState.photoCaptured = true;
  appState.photoNeedsUpload = true;
  appState.latestIndices = sampleIndices;
  $id("gb-name").value = "Coral";
  $id("gb-note").value = "Live demo!";

  let resolveUpload;
  const recordedRpcs = [];
  appState.hasFugu = true;
  appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "ble",
    uploadGuestbookEntry() {
      return new Promise((resolve) => {
        resolveUpload = resolve;
      });
    },
    async rpc(op, params, _timeout, opts) {
      recordedRpcs.push({
        op,
        params: { ...params },
        waitForTransfer: Boolean(opts && opts.waitForTransfer),
        compact: Boolean(opts && opts.compact),
      });
      return {
        ok: true,
        state: {
          bestMemory: params.score || 0,
          bestMemoryHolder: params.name || "Coral",
          bestPearls: params.pearls || 0,
          bestHolder: params.name || "Coral",
        },
        entry: {
          num: params.num || 7,
          name: params.name || "Coral",
          note: "Live demo!",
          slot: 2,
          bestMemory: params.score || 0,
          bestPearls: params.pearls || 0,
        },
      };
    },
  };

  // 1. Starting upload immediately logs user in (pending=true, no #null/#undefined, not saved to localStorage yet).
  const submitPromise = appMod.handleGuestbookSubmit({ preventDefault() {} });
  await Promise.resolve();
  assert.equal(appState.activeProfile.name, "Coral");
  assert.equal(appState.activeProfile.pending, true);
  assert.equal($id("top-session-bar").dataset.loggedIn, "true");
  assert.equal($id("top-session-state").textContent, "Logged In (Syncing)");
  assert.equal($id("top-session-text").textContent.includes("#null"), false);
  assert.equal($id("top-session-text").textContent.includes("#undefined"), false);
  assert.equal($id("top-session-avatar").hidden, false, "Logged-in bar avatar must appear immediately while uploading");
  assert.equal(storageMap.has("fugu_active_profile"), false, "Pending profile must not persist to localStorage before upload confirms");

  // 2. Immediately play Reef Memory while upload is still in flight -> round_clear does NOT fire record_score,
  //    then miss flushes score behind pending upload and saves with confirmed num=7!
  appMod.applyRoute("memory");
  appState.memScoreSynced = false;
  appState.memGame.reset();
  appState.memGame.sequence = [{ type: "tap", from: 0, to: 0 }];
  appState.memGame.round = 1;
  appState.memGame.status = "awaiting_input";
  appMod.handleMemoryInput({ type: "tap", from: 0, to: 0 });
  appMod.cancelMemoryPlayback();
  assert.equal(appState.memGame.score, 1);
  assert.equal(recordedRpcs.length, 0, "round_clear must NOT fire record_score");

  appState.memGame.nextRound();
  appState.memGame.markReadyForInput();
  const wrongCorner = appState.memGame.sequence[0].from === 0 ? 3 : 0;
  appMod.handleMemoryInput({ type: "tap", from: wrongCorner, to: wrongCorner });
  await Promise.resolve();
  assert.equal(recordedRpcs.length, 0, "End-of-run memory score RPC must wait for pending Guestbook upload before firing");

  // Complete the Guestbook upload with assigned visitor #7.
  resolveUpload({
    ok: true,
    num: 7,
    slot: 2,
    totalVisitors: 7,
    guestbookCount: 1,
    guestbook: [{ num: 7, name: "Coral", note: "Live demo!", slot: 2 }],
  });
  await submitPromise;
  await appState.scoreSyncChain;
  assert.equal(appState.activeProfile.num, 7);
  assert.equal(appState.activeProfile.pending, false);
  assert.equal(recordedRpcs.length, 1);
  assert.equal(recordedRpcs[0].op, "record_score");
  assert.equal(recordedRpcs[0].params.game, "memory");
  assert.equal(recordedRpcs[0].params.score, 1);
  assert.equal(recordedRpcs[0].params.num, 7, "Queued game score must receive confirmed visitor num=7");
  assert.equal(recordedRpcs[0].params.name, "Coral");
  assert.equal(recordedRpcs[0].waitForTransfer, true);
  assert.equal(recordedRpcs[0].compact, true);

  // Logging out hides the logged-in bar portrait cleanly.
  appMod.setActiveProfile(null, null);
  assert.equal($id("top-session-avatar").hidden, true);

  // 3. New-visitor upload failure rolls back tentative pending profile and drops upload-bound score (prevents wrong-guest attribution).
  recordedRpcs.length = 0;
  let rejectUpload;
  appState.transport.uploadGuestbookEntry = () => new Promise((_res, rej) => { rejectUpload = rej; });
  $id("gb-name").value = "Alice";
  $id("gb-note").value = "Retry me";
  appState.photoCaptured = true;
  appState.latestIndices = sampleIndices;
  const failSubmit = appMod.handleGuestbookSubmit({ preventDefault() {} });
  await Promise.resolve();
  assert.equal(appState.activeProfile.pending, true);
  const droppedScore = appMod.syncGameScoreToBadge({ game: "memory", score: 4, name: "Alice" });
  rejectUpload(new Error("BLE write error"));
  await failSubmit;
  const dropRes = await droppedScore;
  assert.equal(dropRes.dropped, true, "Score bound to failed new-visitor upload must be dropped");
  assert.equal(recordedRpcs.length, 0, "Failed new-visitor upload must not send unbound name-only record_score");
  assert.equal(appState.activeProfile, null, "Tentative pending profile must roll back on upload failure");
  assert.equal($id("top-session-bar").dataset.loggedIn, "false");

  // 4. Don't Puff! UI: closed clams, open clam+pearl+count, hidden state pill while playing, angry hit vs normal puffers on loss, normal puffers on win.
  appMod.applyRoute("dont-puff");
  appState.dpGame.reset();
  appMod.renderDontPuff();
  const dpBoard = $id("dp-board");
  assert.equal($id("dp-state-pill").hidden, true, "dp-state-pill must be hidden when ready");
  assert.match(dpBoard.children[0].innerHTML, /dp-clam-closed-svg/, "Unopened tiles must render closed clam SVG");

  // Opening safe cells hides state pill (no 'Diving (Zero-Luck Active)') and renders open clam + pearl + count overlay.
  await appMod.handleDpCellClick(12);
  assert.equal($id("dp-state-pill").hidden, true, "dp-state-pill must stay hidden while playing (no Diving banner)");
  assert.equal($id("dp-state-pill").textContent, "");
  const snapPlay = appState.dpGame.getSnapshot();
  const openZero = snapPlay.cells.find((c) => c.open && c.count === 0);
  const openNum = snapPlay.cells.find((c) => c.open && c.count > 0);
  assert.ok(openZero && openNum, "Opening cascade must contain both 0-count and >0-count safe clams");
  assert.match(dpBoard.children[openZero.idx].innerHTML, /dp-clam-open-svg/);
  assert.equal(dpBoard.children[openZero.idx].children.length, 0, "0-count open clam shows pure open clam + pearl without '0' clutter");
  assert.match(dpBoard.children[openNum.idx].innerHTML, /dp-clam-open-svg/);
  assert.equal(dpBoard.children[openNum.idx].children[0].className, "dp-cell-count");
  assert.equal(dpBoard.children[openNum.idx].children[0].textContent, String(openNum.count));

  // Loss shows angry puffer (puffed) on hit cell and normal puffer (cruising) on other 4 puffers, with partial credit.
  const puffers = snapPlay.cells.filter((c) => c.type === "puffer").map((c) => c.idx);
  assert.equal(puffers.length, 5);
  await appMod.handleDpCellClick(puffers[0]);
  assert.equal(dpBoard.children[puffers[0]].dataset.state, "hit");
  assert.match(dpBoard.children[puffers[0]].innerHTML, /dp-puffer-angry/, "Hit puffer must render angered puffed mascot");
  for (const otherIdx of puffers.slice(1)) {
    assert.equal(dpBoard.children[otherIdx].dataset.state, "puffer");
    assert.match(dpBoard.children[otherIdx].innerHTML, /dp-puffer-normal/, "Other puffers on loss must render normal puffer");
    assert.ok(dpBoard.children[otherIdx].dataset.flipX === "true" || dpBoard.children[otherIdx].dataset.flipX === "false");
  }
  assert.match($id("dp-explanation").textContent, /Partial credit:/i);

  // Win (cleared) renders ALL 5 puffers as normal puffer fish with data-win="true".
  appState.dpGame.reset();
  appState.dpGame.tap(0, "Coral");
  let safety = 0;
  while (appState.dpGame.status === "playing" && safety++ < 30) {
    const hint = appState.dpGame.getHint();
    let move = hint.cell;
    if (move === null) {
      move = appState.dpGame.getSnapshot().cells.find((c) => !c.open && c.type !== "puffer")?.idx;
    }
    appState.dpGame.tap(move, "Coral");
  }
  assert.equal(appState.dpGame.status, "cleared");
  appMod.renderDontPuff();
  const winSnap = appState.dpGame.getSnapshot();
  const winPuffers = winSnap.cells.filter((c) => c.type === "puffer");
  assert.equal(winPuffers.length, 5);
  for (const p of winPuffers) {
    assert.equal(dpBoard.children[p.idx].dataset.state, "puffer");
    assert.equal(dpBoard.children[p.idx].dataset.win, "true");
    assert.match(dpBoard.children[p.idx].innerHTML, /dp-puffer-normal/, "All puffers on win must render normal puffer");
    assert.equal(dpBoard.children[p.idx].innerHTML.includes("dp-puffer-angry"), false);
  }
  appState.transport = null;
});


test("keepPhoto ignores unsaved latestIndices and sticker updates evict/bypass stale cached badge photos", async (t) => {
  const { documentObj } = setupSelfTestDom(t, { hash: "#guestbook", withLocalStorage: true });
  const $id = (id) => documentObj.getElementById(id);
  const origCreateElement = documentObj.createElement.bind(documentObj);
  documentObj.createElement = (tag) => {
    const node = origCreateElement(tag);
    if (String(tag).toLowerCase() === "canvas") {
      const origGetContext = node.getContext.bind(node);
      node.getContext = (...args) => {
        const ctx = origGetContext(...args);
        if (ctx && !ctx.__with2dNoops) {
          ctx.__with2dNoops = true;
          for (const m of [
            "beginPath", "closePath", "moveTo", "lineTo", "arc", "ellipse",
            "bezierCurveTo", "quadraticCurveTo", "fill", "stroke", "clip", "rotate",
            "fillText", "strokeText", "setTransform", "resetTransform",
          ]) {
            if (!ctx[m]) ctx[m] = () => {};
          }
          if (!ctx.measureText) ctx.measureText = () => ({ width: 0 });
        }
        return ctx;
      };
    }
    return node;
  };

  const appMod = await import(`../js/app.js?keepPhotoAndStickerFix=${Date.now()}`);
  const { appState } = appMod;

  const cachedSlot1 = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(1);
  const unsavedDraft = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(3);

  const entrySlot1 = { num: 5, name: "Coral", note: "Old note", slot: 1, sticker: null };
  const entrySlot2Uncached = { num: 6, name: "Milo", note: "Uncached", slot: 2, sticker: null };
  appState.guestbook = [entrySlot1, entrySlot2Uncached];
  appMod.rememberBadgePhoto(1, {
    width: PORTHOLE_SIZE,
    height: PORTHOLE_SIZE,
    framed: true,
    indices: cachedSlot1,
    name: "Coral",
    num: 5,
  });

  appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "ble",
    async uploadGuestbookEntry({ editNum, name, note, sticker }) {
      const isSticker = Boolean(sticker);
      const updated = {
        num: editNum,
        name,
        note,
        slot: isSticker ? null : (editNum === 5 ? 1 : 2),
        sticker: isSticker ? sticker : null,
      };
      appState.guestbook = appState.guestbook.map((e) => (e.num === editNum ? updated : e));
      return {
        ok: true,
        num: editNum,
        slot: updated.slot,
        sticker: updated.sticker,
        guestbook: appState.guestbook,
        guestbookCount: appState.guestbook.length,
        totalVisitors: 6,
      };
    },
  };

  // 1a. Unsaved latestIndices must not leak into TTT avatar when keepPhoto=true on a cached slot.
  appState.portraitMode = "camera";
  appState.photoCaptured = true;
  appState.photoNeedsUpload = true;
  appState.latestIndices = unsavedDraft;
  appMod.loginGuestbookEntry(entrySlot1);
  appState.editingConfirmPending = false;
  $id("gb-keep-photo").checked = true;
  $id("gb-name").value = "Coral";
  $id("gb-note").value = "New note";
  await appMod.handleGuestbookSubmit({ preventDefault() {} });
  assert.ok(appState.activeProfilePhoto, "Cached badge photo should remain active on keepPhoto");
  assert.deepEqual(
    Array.from(appState.activeProfilePhoto.indices),
    Array.from(cachedSlot1),
    "TTT avatar must use cached badge photo instead of unsaved latestIndices"
  );

  // 1b. Unsaved latestIndices must not leak into TTT avatar when keepPhoto=true on an uncached slot.
  appState.latestIndices = unsavedDraft;
  appMod.loginGuestbookEntry(entrySlot2Uncached);
  appState.editingConfirmPending = false;
  $id("gb-keep-photo").checked = true;
  $id("gb-name").value = "Milo";
  $id("gb-note").value = "Still uncached";
  await appMod.handleGuestbookSubmit({ preventDefault() {} });
  assert.equal(
    appState.activeProfilePhoto,
    null,
    "TTT avatar must remain null when keepPhoto=true and slot is not cached"
  );

  // 2. Updating a cached photo entry (#5, slot 1) to a Reef Sticker forgets slot 1 cache,
  //    and resolveProfilePhotoIndices skips prof.num cache lookup when entry.sticker is set.
  appMod.loginGuestbookEntry(appState.guestbook[0]);
  appState.editingConfirmPending = false;
  appMod.setPortraitMode("sticker");
  appState.selectedSticker = "happy-fugu";
  appState.latestIndices = null;
  $id("gb-name").value = "Coral";
  $id("gb-note").value = "Sticker now";
  await appMod.handleGuestbookSubmit({ preventDefault() {} });
  assert.equal(appMod.getCachedBadgePhoto(1), null, "Sticker update must forget prior cached photo slot");

  // Even if a stale cached photo for num=5 exists under another slot, sticker entry must not be shadowed.
  appMod.rememberBadgePhoto(4, {
    width: PORTHOLE_SIZE,
    height: PORTHOLE_SIZE,
    framed: true,
    indices: cachedSlot1,
    name: "Coral",
    num: 5,
  });
  appMod.loginGuestbookEntry({ num: 5, name: "Coral", note: "Sticker now", slot: null, sticker: "happy-fugu" });
  appMod.renderTopSessionAvatar();
  assert.ok(appState.activeProfilePhoto, "Sticker entry must resolve a profile photo for session avatar");
  assert.equal(appState.activeProfilePhoto.sticker, "happy-fugu", "Reef Sticker must not be shadowed by stale num cache");
  assert.notDeepEqual(Array.from(appState.activeProfilePhoto.indices), Array.from(cachedSlot1));

  appState.transport = null;
});

test("Logged-in bar avatar, preset-only preview sizes (no sliders), and enforced smoothPreviewRgba smoothing at 140px", async (t) => {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "styles.css"), "utf8");

  // 1. Markup & CSS checks: #top-session-avatar present inside #top-session-bar, sliders removed, presets kept.
  assert.match(html, /id="top-session-bar"[\s\S]*<canvas id="top-session-avatar" class="session-avatar"/);
  assert.match(css, /\.session-avatar\s*\{[^}]*border-radius:\s*50%;[^}]*image-rendering:\s*auto;/);
  assert.equal(html.includes('id="gb-preview-size"'), false, "Guestbook preview size slider must be removed");
  assert.equal(html.includes('id="eink-cal-size"'), false, "Calibration preview size slider must be removed");
  assert.equal(css.includes(".preview-size-slider-row"), false, "Dead preview slider CSS must be removed");
  assert.match(html, /data-preview-size="140"/);
  assert.match(html, /data-preview-size="240"/);
  assert.match(html, /data-preview-size="352"/);

  // 2. smoothPreviewRgba: identity at radius 0, does not mutate input, and strongly smooths checkerboard dither at radius 6.
  const cw = 32;
  const ch = 32;
  const checker = new Uint8ClampedArray(cw * ch * 4);
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const off = (y * cw + x) * 4;
      const v = (x ^ y) & 1 ? 255 : 0;
      checker[off] = v;
      checker[off + 1] = v;
      checker[off + 2] = v;
      checker[off + 3] = 255;
    }
  }
  const checkerSnap = new Uint8ClampedArray(checker);
  assert.equal(smoothPreviewRgba(checker, cw, ch, 0), checker);
  const smooth2 = smoothPreviewRgba(checker, cw, ch, 2);
  const smooth6 = smoothPreviewRgba(checker, cw, ch, 6);
  assert.deepEqual(checker, checkerSnap, "smoothPreviewRgba must never mutate caller RGBA buffer");

  // Measure high-frequency horizontal neighbor contrast inside the interior of the checkerboard.
  const avgNeighborDiff = (buf) => {
    let sum = 0;
    let count = 0;
    for (let y = 6; y < ch - 6; y++) {
      for (let x = 6; x < cw - 7; x++) {
        sum += Math.abs(buf[(y * cw + x) * 4] - buf[(y * cw + x + 1) * 4]);
        count += 1;
      }
    }
    return sum / count;
  };
  const rawDiff = avgNeighborDiff(checker);
  const r2Diff = avgNeighborDiff(smooth2);
  const r6Diff = avgNeighborDiff(smooth6);
  assert.equal(rawDiff, 255);
  assert.ok(r2Diff < 30, `Expected radius=2 to significantly soften dither contrast, got ${r2Diff}`);
  assert.ok(r6Diff <= r2Diff && r6Diff < 5, `Expected radius=6 to strongly smooth 140px preview, got ${r6Diff}`);

  // 3. App integration: preview size switches re-render with stronger smoothing at 140px without altering latestIndices,
  //    and #top-session-avatar tracks login, cache hydration, E-Ink tuning updates, and logout cleanly.
  const { documentObj } = setupSelfTestDom(t, { hash: "#guestbook", withLocalStorage: true });
  const $id = (id) => documentObj.getElementById(id);
  const appMod = await import(`../js/app.js?avatarAndSmooth=${Date.now()}`);
  const { appState } = appMod;

  assert.equal(appMod.previewSmoothRadiusForSize(140), 6);
  assert.equal(appMod.previewSmoothRadiusForSize(240), 2);
  assert.equal(appMod.previewSmoothRadiusForSize(352), 0);

  // Build alternating 2px-band dither indices so 140px smoothing visibly softens neighbor contrast on #gb-preview-canvas.
  const ditherIdx = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE);
  for (let y = 0; y < PORTHOLE_SIZE; y++) {
    for (let x = 0; x < PORTHOLE_SIZE; x++) {
      ditherIdx[y * PORTHOLE_SIZE + x] = ((x >> 1) ^ (y >> 1)) & 1; // 0=Black, 1=White
    }
  }
  const idxBefore = new Uint8Array(ditherIdx);
  appState.latestIndices = ditherIdx;
  appMod.applyPreviewDisplaySize(352);
  const px352 = new Uint8ClampedArray($id("gb-preview-canvas").lastPutImageData);
  appMod.applyPreviewDisplaySize(140);
  const px140 = new Uint8ClampedArray($id("gb-preview-canvas").lastPutImageData);
  assert.deepEqual(appState.latestIndices, idxBefore, "Preview smoothing must never mutate lossless 2-bit latestIndices");
  // Compare center-row 2px-step contrast at 352px (sharp black/white) vs 140px (strongly smoothed mid-gray).
  const centerY = 176;
  const stepContrast = (rgba) => {
    let sum = 0;
    for (let x = 140; x < 212; x += 2) {
      sum += Math.abs(rgba[(centerY * PORTHOLE_SIZE + x) * 4] - rgba[(centerY * PORTHOLE_SIZE + x + 2) * 4]);
    }
    return sum / 36;
  };
  assert.ok(stepContrast(px352) > 150, "Full 352px preview should stay crisp");
  assert.ok(stepContrast(px140) < stepContrast(px352) * 0.25, "140px Badge Scale preview must enforce strong smoothing");

  // Logged-out avatar stays hidden.
  appMod.setActiveProfile(null, null);
  assert.equal($id("top-session-avatar").hidden, true);

  // Logging into an entry whose photo is not cached yet keeps avatar hidden until photo is remembered/loaded.
  const entry = { num: 4, name: "Mina", note: "Hi", slot: 3, sticker: null };
  appState.guestbook = [entry];
  appMod.loginGuestbookEntry(entry);
  assert.equal($id("top-session-avatar").hidden, true, "Avatar stays hidden when no cached photo exists yet");

  // Remembering slot 3 immediately unhides and paints #top-session-avatar!
  appMod.rememberBadgePhoto(3, {
    width: PORTHOLE_SIZE,
    height: PORTHOLE_SIZE,
    framed: true,
    indices: ditherIdx,
    name: "Mina",
    num: 4,
  });
  assert.equal($id("top-session-avatar").hidden, false, "Avatar must unhide as soon as logged-in photo is cached");
  assert.ok($id("top-session-avatar").lastPutImageData, "Avatar canvas must receive calibrated e-ink portrait pixels");
  const avatarBeforeTune = new Uint8ClampedArray($id("top-session-avatar").lastPutImageData);

  // Adjusting E-Ink tuning repaints #top-session-avatar with updated palette colors.
  appMod.applyEinkPreviewTuningUpdate({ ...appState.einkTuning, enabled: true, warmth: 100 });
  assert.equal($id("top-session-avatar").hidden, false);
  assert.notDeepEqual(
    Array.from($id("top-session-avatar").lastPutImageData.slice(0, 64)),
    Array.from(avatarBeforeTune.slice(0, 64)),
    "Avatar must repaint when E-Ink preview tuning changes"
  );

  // Logging out hides #top-session-avatar cleanly.
  appMod.setActiveProfile(null, null);
  assert.equal($id("top-session-avatar").hidden, true);
});

function createMockIndexedDB({
  failOpen = false,
  blockOpen = false,
  throwOpen = false,
  failPut = false,
  failGetAll = false,
  initialRows = null,
} = {}) {
  const databases = new Map();
  const cloneValue = (val) => {
    if (!val || typeof val !== "object") return val;
    const out = { ...val };
    if (out.packed instanceof Uint8Array) out.packed = new Uint8Array(out.packed);
    return out;
  };
  const ensureDbState = (name) => {
    if (!databases.has(name)) {
      databases.set(name, { name, version: 0, stores: new Map() });
    }
    return databases.get(name);
  };
  if (Array.isArray(initialRows)) {
    const dbState = ensureDbState("fugu_badge_photos_v1");
    dbState.version = 1;
    const records = new Map();
    for (const r of initialRows) {
      records.set(r.slot, cloneValue(r));
    }
    dbState.stores.set("photos", { keyPath: "slot", records });
  }

  let openCount = 0;
  let lastDbHandle = null;

  const idb = {
    databases,
    get openCount() { return openCount; },
    get lastDbHandle() { return lastDbHandle; },
    open(name, version = 1) {
      openCount += 1;
      if (throwOpen) {
        throw new Error("Simulated IndexedDB open throw");
      }
      const req = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        if (blockOpen) {
          req.onblocked?.({ target: req });
          return;
        }
        if (failOpen) {
          req.error = new Error("Simulated IndexedDB open error");
          req.onerror?.({ target: req });
          return;
        }
        const dbState = ensureDbState(name);
        const needsUpgrade = version > dbState.version;
        const dbHandle = {
          name,
          version,
          closed: false,
          onclose: null,
          onversionchange: null,
          objectStoreNames: {
            contains: (storeName) => dbState.stores.has(storeName),
          },
          createObjectStore(storeName, opts = {}) {
            if (!dbState.stores.has(storeName)) {
              dbState.stores.set(storeName, {
                keyPath: opts.keyPath || "slot",
                records: new Map(),
              });
            }
            return {};
          },
          close() {
            this.closed = true;
          },
          transaction(storeName) {
            const tx = {
              error: null,
              oncomplete: null,
              onerror: null,
              onabort: null,
              objectStore(nameArg) {
                const st = dbState.stores.get(nameArg || storeName);
                if (!st) throw new Error(`Missing object store ${nameArg || storeName}`);
                return {
                  put(val) {
                    const putReq = { result: null, error: null, onsuccess: null, onerror: null };
                    queueMicrotask(() => {
                      const shouldFail = typeof failPut === "function" ? failPut(val) : failPut;
                      if (shouldFail) {
                        putReq.error = new Error("Simulated IDB put failure");
                        tx.error = putReq.error;
                        putReq.onerror?.({ target: putReq });
                        tx.onerror?.({ target: tx });
                        return;
                      }
                      const key = val[st.keyPath];
                      st.records.set(key, cloneValue(val));
                      putReq.result = key;
                      putReq.onsuccess?.({ target: putReq });
                      tx.oncomplete?.({ target: tx });
                    });
                    return putReq;
                  },
                  delete(key) {
                    const delReq = { result: undefined, error: null, onsuccess: null, onerror: null };
                    queueMicrotask(() => {
                      st.records.delete(key);
                      delReq.onsuccess?.({ target: delReq });
                      tx.oncomplete?.({ target: tx });
                    });
                    return delReq;
                  },
                  getAll() {
                    const getReq = { result: null, error: null, onsuccess: null, onerror: null };
                    queueMicrotask(() => {
                      if (failGetAll) {
                        getReq.error = new Error("Simulated IDB getAll failure");
                        tx.error = getReq.error;
                        getReq.onerror?.({ target: getReq });
                        tx.onerror?.({ target: tx });
                        return;
                      }
                      getReq.result = Array.from(st.records.values()).map(cloneValue);
                      getReq.onsuccess?.({ target: getReq });
                      tx.oncomplete?.({ target: tx });
                    });
                    return getReq;
                  },
                };
              },
            };
            return tx;
          },
        };
        lastDbHandle = dbHandle;
        req.result = dbHandle;
        if (needsUpgrade) {
          dbState.version = version;
          req.onupgradeneeded?.({ target: req });
        }
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };
  return idb;
}

test("Reload sign-out: init() clears legacy fugu_active_profile, signs out UI, preserves cached photos, and keeps session login in-memory across routes", async (t) => {
  const { documentObj, storageMap } = setupSelfTestDom(t, { hash: "#hub", withLocalStorage: true });
  const $id = (id) => documentObj.getElementById(id);

  const origIdb = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  const sampleIdx = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE);
  for (let i = 0; i < sampleIdx.length; i++) sampleIdx[i] = (i * 3) & 3;
  const packed = packEspruinoImage2Bit(sampleIdx, PORTHOLE_SIZE, PORTHOLE_SIZE, { framed: true });

  const mockIdb = createMockIndexedDB({
    initialRows: [
      {
        slot: 2,
        width: PORTHOLE_SIZE,
        height: PORTHOLE_SIZE,
        framed: true,
        name: "Coral",
        num: 7,
        savedAt: 1700000000000,
        packed,
      },
    ],
  });
  Object.defineProperty(globalThis, "indexedDB", { value: mockIdb, configurable: true, writable: true });
  t.after(() => {
    if (origIdb) Object.defineProperty(globalThis, "indexedDB", origIdb);
    else delete globalThis.indexedDB;
  });

  // Pre-seed legacy localStorage profile from older versions before init().
  storageMap.set("fugu_active_profile", JSON.stringify({ num: 7, name: "Coral" }));

  const appMod = await import(`../js/app.js?reloadSignOut=${Date.now()}`);
  const { appState } = appMod;

  const hydratedCount = await appMod.init();
  assert.equal(hydratedCount, 1);

  assert.equal(storageMap.has("fugu_active_profile"), false, "init() must clear legacy fugu_active_profile");
  assert.equal(appState.activeProfile, null);
  assert.equal(appState.editingEntry, null);
  assert.equal(appState.activeProfilePhoto, null);
  assert.equal(appState.activeProfileCanvas, null);
  assert.equal($id("top-session-bar").dataset.loggedIn, "false");
  assert.equal($id("top-session-state").textContent, "Not Logged In");
  assert.equal($id("top-session-avatar").hidden, true);
  assert.equal($id("gb-name").value, "");

  // Cached photo from IndexedDB is preserved across reload sign-out and restores avatar immediately on sign-in with 0 badge reads.
  const entry = { num: 7, name: "Coral", note: "Back again", slot: 2, sticker: null };
  appState.guestbook = [entry];
  appMod.loginGuestbookEntry(entry);
  assert.equal(storageMap.has("fugu_active_profile"), false, "setActiveProfile must never persist fugu_active_profile to localStorage");
  assert.equal(appState.activeProfile.num, 7);
  assert.equal($id("top-session-bar").dataset.loggedIn, "true");
  assert.equal($id("top-session-avatar").hidden, false, "Signing back in must immediately restore #top-session-avatar from cached photo");

  // In-page route navigation preserves in-memory login across all routes.
  for (const route of ["hub", "guestbook", "tictactoe", "dont-puff", "install"]) {
    appMod.applyRoute(route);
    assert.equal(appState.activeProfile?.num, 7, `Route #${route} must preserve activeProfile in memory`);
    assert.equal(appState.activeProfile?.name, "Coral");
  }

  // Submitting guestbook entry also never writes fugu_active_profile to localStorage.
  appState.editingConfirmPending = false;
  $id("gb-keep-photo").checked = true;
  $id("gb-name").value = "Coral";
  $id("gb-note").value = "Updated note";
  appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "ble",
    async uploadGuestbookEntry({ editNum, name, note }) {
      return {
        ok: true,
        num: editNum,
        slot: 2,
        guestbook: [{ num: editNum, name, note, slot: 2, sticker: null }],
        guestbookCount: 1,
        totalVisitors: 7,
      };
    },
  };
  await appMod.handleGuestbookSubmit({ preventDefault() {} });
  assert.equal(storageMap.has("fugu_active_profile"), false, "handleGuestbookSubmit must never write fugu_active_profile");
  appState.transport = null;
});

test("IndexedDB primary photo store: 32-slot capacity, compact 30980B Uint8Array storage, legacy localStorage migration, delete, and fallback", async (t) => {
  const { documentObj, storageMap } = setupSelfTestDom(t, { hash: "#guestbook", withLocalStorage: true });
  const $id = (id) => documentObj.getElementById(id);

  const origIdb = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  const mockIdb = createMockIndexedDB();
  Object.defineProperty(globalThis, "indexedDB", { value: mockIdb, configurable: true, writable: true });
  t.after(() => {
    if (origIdb) Object.defineProperty(globalThis, "indexedDB", origIdb);
    else delete globalThis.indexedDB;
  });

  const appMod = await import(`../js/app.js?idbStoreAndMigrate=${Date.now()}`);
  const { appState } = appMod;
  assert.equal(appMod.BADGE_PHOTO_CACHE_MAX, 32);

  // 1. openBadgePhotoDb caches promise only for default globalThis.indexedDB and resets on onclose/onversionchange.
  const db1 = await appMod.openBadgePhotoDb();
  const db2 = await appMod.openBadgePhotoDb();
  assert.equal(db1, db2);
  assert.equal(mockIdb.openCount, 1);
  db1.onclose();
  const db3 = await appMod.openBadgePhotoDb();
  assert.equal(mockIdb.openCount, 2);
  db3.onversionchange();
  assert.equal(db3.closed, true);
  const customIdb = createMockIndexedDB();
  await appMod.openBadgePhotoDb(customIdb);
  await appMod.openBadgePhotoDb(customIdb);
  assert.equal(customIdb.openCount, 2, "Injectable non-default idb must not reuse cached default promise");

  // 2. Photos uploaded via handleGuestbookSubmit and read via loadGuestbookEntryPhoto & loadEinkCalibrationPhotoFromBadge store 30,980B packed Uint8Array in IndexedDB.
  const flushAsyncIdb = () => new Promise((r) => setTimeout(r, 15));
  const uploadIdx = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE);
  for (let i = 0; i < uploadIdx.length; i++) uploadIdx[i] = (i * 5 + 1) & 3;
  const gbReadIdx = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(2);
  const calReadIdx = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(3);

  appState.portraitMode = "camera";
  appState.photoCaptured = true;
  appState.photoNeedsUpload = true;
  appState.latestIndices = uploadIdx;
  $id("gb-name").value = "Maya";
  $id("gb-note").value = "IDB upload";
  appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "ble",
    async uploadGuestbookEntry() {
      return {
        ok: true,
        num: 1,
        slot: 0,
        guestbook: [{ num: 1, name: "Maya", note: "IDB upload", slot: 0, sticker: null }],
        guestbookCount: 1,
        totalVisitors: 1,
      };
    },
    async readBadgePhoto(slot) {
      return {
        slot,
        width: PORTHOLE_SIZE,
        height: PORTHOLE_SIZE,
        framed: true,
        indices: slot === 1 ? gbReadIdx : calReadIdx,
      };
    },
  };

  await appMod.handleGuestbookSubmit({ preventDefault() {} });
  await appMod.loadGuestbookEntryPhoto({ num: 2, name: "Leo", note: "Read", slot: 1 }, { forceRefresh: true });
  await appMod.loadEinkCalibrationPhotoFromBadge({ slot: 2, forceRefresh: true });
  await flushAsyncIdb();

  const photosMap = mockIdb.databases.get(appMod.BADGE_PHOTO_IDB_NAME)?.stores.get(appMod.BADGE_PHOTO_IDB_STORE)?.records;
  assert.ok(photosMap, "IndexedDB photos object store must exist");
  for (const s of [0, 1, 2]) {
    const row = photosMap.get(s);
    assert.ok(row, `Slot ${s} must be persisted in IndexedDB`);
    assert.ok(row.packed instanceof Uint8Array, `Slot ${s} packed payload must be Uint8Array`);
    assert.equal(row.packed.length, PORTHOLE_BYTES, `Slot ${s} packed payload must be 30,980 B`);
    assert.equal(row.b64, undefined, "IndexedDB record must have zero Base64 bloat");
  }

  // 3. All 32 flash slots (0..31) persist and reload bit-exactly from IndexedDB.
  const expectedBySlot = new Map();
  for (let slot = 0; slot < 32; slot++) {
    const arr = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE);
    for (let p = 0; p < arr.length; p++) arr[p] = (p + slot) & 3;
    expectedBySlot.set(slot, arr);
    appMod.rememberBadgePhoto(slot, {
      width: PORTHOLE_SIZE,
      height: PORTHOLE_SIZE,
      framed: true,
      indices: arr,
      name: `Guest${slot}`,
      num: slot + 10,
    }, globalThis.localStorage, mockIdb);
  }
  await flushAsyncIdb();
  assert.equal(appState.badgePhotoCache.size, 32);

  appState.badgePhotoCache.clear();
  const restored = await appMod.loadBadgePhotoCacheFromDb(mockIdb, globalThis.localStorage);
  assert.equal(restored, 32);
  assert.equal(appState.badgePhotoCache.size, 32);
  for (let slot = 0; slot < 32; slot++) {
    const got = appMod.getCachedBadgePhoto(slot);
    assert.ok(got, `Slot ${slot} must be restored from IndexedDB`);
    assert.deepEqual(Array.from(got.indices), Array.from(expectedBySlot.get(slot)));
  }

  // 4. forgetCachedBadgePhoto removes slot from IndexedDB as well as memory.
  assert.equal(appMod.forgetCachedBadgePhoto(5, globalThis.localStorage, mockIdb), true);
  await flushAsyncIdb();
  assert.equal(photosMap.has(5), false, "forgetCachedBadgePhoto must delete slot from IndexedDB");
  assert.equal(appMod.getCachedBadgePhoto(5), null);

  // 5. Legacy localStorage migration: entries migrate into IndexedDB and remove redundant localStorage key only when all writes succeed.
  const legacySlotIdx = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(1);
  appState.badgePhotoCache.clear();
  appMod.rememberBadgePhoto(8, {
    width: PORTHOLE_SIZE,
    height: PORTHOLE_SIZE,
    framed: true,
    indices: legacySlotIdx,
    name: "Legacy",
    num: 88,
  }, globalThis.localStorage, null);
  assert.ok(storageMap.has("fugu_badge_photo_cache_v1"));

  const failingMigrateDb = createMockIndexedDB({ failPut: true });
  appMod.loadBadgePhotoCacheFromStorage(globalThis.localStorage);
  await appMod.loadBadgePhotoCacheFromDb(failingMigrateDb, globalThis.localStorage);
  assert.equal(storageMap.has("fugu_badge_photo_cache_v1"), true, "localStorage fallback must remain intact when IndexedDB migration fails");

  const migrateIdb = createMockIndexedDB();
  appMod.loadBadgePhotoCacheFromStorage(globalThis.localStorage);
  const migratedFromEmptyDb = await appMod.loadBadgePhotoCacheFromDb(migrateIdb, globalThis.localStorage);
  assert.equal(migratedFromEmptyDb, 0);
  assert.equal(storageMap.has("fugu_badge_photo_cache_v1"), false, "Redundant localStorage key must be removed after clean IndexedDB migration");
  const migratedRow = migrateIdb.databases.get(appMod.BADGE_PHOTO_IDB_NAME)?.stores.get(appMod.BADGE_PHOTO_IDB_STORE)?.records.get(8);
  assert.ok(migratedRow && migratedRow.packed instanceof Uint8Array && migratedRow.packed.length === PORTHOLE_BYTES);

  // 6. Failure-safe fallback: missing/failing/blocked/throwing indexedDB never throws and falls back cleanly to localStorage.
  for (const badIdb of [
    null,
    createMockIndexedDB({ failOpen: true }),
    createMockIndexedDB({ blockOpen: true }),
    createMockIndexedDB({ throwOpen: true }),
    createMockIndexedDB({ failGetAll: true }),
  ]) {
    assert.equal(await appMod.loadBadgePhotoCacheFromDb(badIdb, globalThis.localStorage), 0);
  }
  delete globalThis.indexedDB;
  assert.equal(await appMod.loadBadgePhotoCacheFromDb(undefined, globalThis.localStorage), 0);
  storageMap.delete("fugu_badge_photo_cache_v1");
  appMod.rememberBadgePhoto(9, {
    width: PORTHOLE_SIZE,
    height: PORTHOLE_SIZE,
    framed: true,
    indices: legacySlotIdx,
    name: "Fallback",
    num: 99,
  }, globalThis.localStorage, createMockIndexedDB({ failOpen: true }));
  await flushAsyncIdb();
  assert.equal(storageMap.has("fugu_badge_photo_cache_v1"), true, "rememberBadgePhoto must fall back to localStorage when IndexedDB open fails");

  appState.transport = null;
});

test("Stale slot eviction: getCachedBadgePhoto rejects mismatched visitor num and applyBadgeStatePayload prunes overwritten/sticker slots", async (t) => {
  const { documentObj } = setupSelfTestDom(t, { hash: "#guestbook", withLocalStorage: true });
  const $id = (id) => documentObj.getElementById(id);

  const origIdb = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  const mockIdb = createMockIndexedDB();
  Object.defineProperty(globalThis, "indexedDB", { value: mockIdb, configurable: true, writable: true });
  t.after(() => {
    if (origIdb) Object.defineProperty(globalThis, "indexedDB", origIdb);
    else delete globalThis.indexedDB;
  });

  const appMod = await import(`../js/app.js?staleSlotEvict=${Date.now()}`);
  const { appState } = appMod;

  const photoA = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(1);
  const photoB = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(3);

  appMod.rememberBadgePhoto(4, {
    width: PORTHOLE_SIZE,
    height: PORTHOLE_SIZE,
    framed: true,
    indices: photoA,
    name: "OldGuest",
    num: 10,
  });
  appMod.rememberBadgePhoto(5, {
    width: PORTHOLE_SIZE,
    height: PORTHOLE_SIZE,
    framed: true,
    indices: photoB,
    name: "StickyGuest",
    num: 12,
  });

  // getCachedBadgePhoto checks visitor num when provided.
  assert.ok(appMod.getCachedBadgePhoto(4, 10));
  assert.equal(appMod.getCachedBadgePhoto(4, 11), null, "Mismatched visitor num must be rejected");
  assert.ok(appMod.getCachedBadgePhoto(4), "Omitting expectedNum preserves backwards-compatible lookup");

  // loginGuestbookEntry passes entry.num so visitor #11 never sees visitor #10's stale photo in slot 4.
  const entryNewHost = { num: 11, name: "NewGuest", note: "Fresh", slot: 4, sticker: null };
  appMod.loginGuestbookEntry(entryNewHost);
  assert.equal(appState.activeProfilePhoto, null);
  assert.equal($id("top-session-avatar").hidden, true);

  // applyBadgeStatePayload prunes both slot 4 (taken over by #11) and slot 5 (#12 switched to Reef Sticker).
  appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "ble",
    async probeBadgeStatus() {
      return { ok: true, hasFugu: true, hasBadge: true, fw: "2v30", board: "EPAPER_BADGE" };
    },
    async rpc(op) {
      if (op === "get_state") {
        return {
          ok: true,
          totalVisitors: 12,
          guestbookCount: 2,
          guestbook: [
            { num: 11, name: "NewGuest", note: "Fresh", slot: 4, sticker: null },
            { num: 12, name: "StickyGuest", note: "Sticker now", slot: null, sticker: "starfish" },
          ],
        };
      }
      return { ok: true };
    },
  };

  const synced = await appMod.syncFromBadge();
  assert.equal(synced, true);
  assert.equal(appMod.getCachedBadgePhoto(4), null, "Slot 4 taken over by #11 must be evicted from cache");
  assert.equal(appMod.getCachedBadgePhoto(5), null, "Slot 5 belonging to #12 (now sticker) must be evicted from cache");
  appState.transport = null;
});

function wrapMockIdbStore(baseIdb, wrapStore) {
  return {
    open(name, ver) {
      const req = baseIdb.open(name, ver);
      let realOnSuccess = null;
      Object.defineProperty(req, "onsuccess", {
        configurable: true,
        get() { return realOnSuccess; },
        set(fn) {
          realOnSuccess = (ev) => {
            const db = ev?.target?.result || req.result;
            if (db && !db.__wrappedByTest) {
              db.__wrappedByTest = true;
              const origTx = db.transaction.bind(db);
              db.transaction = (st, mode) => {
                const tx = origTx(st, mode);
                const origObj = tx.objectStore.bind(tx);
                tx.objectStore = (n) => wrapStore(origObj(n));
                return tx;
              };
            }
            return fn?.(ev);
          };
        },
      });
      return req;
    },
  };
}

test("Regression: eviction after localStorage reload evicts smallest savedAt (never newest) and syncs IndexedDB delete", async (t) => {
  const { storageMap } = setupSelfTestDom(t, { hash: "#guestbook", withLocalStorage: true });
  const appMod = await import(`../js/app.js?evictAfterReload=${Date.now()}`);
  const { appState } = appMod;

  // 1. Persist all 32 slots (0..31) with ascending savedAt (slot 0 oldest, slot 31 newest) and reload.
  const entries = [];
  for (let s = 31; s >= 0; s--) {
    const idx = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(s & 3);
    const packed = packEspruinoImage2Bit(idx, PORTHOLE_SIZE, PORTHOLE_SIZE, { framed: true });
    entries.push({
      slot: s,
      width: PORTHOLE_SIZE,
      height: PORTHOLE_SIZE,
      framed: true,
      name: `G${s}`,
      num: s + 1,
      savedAt: 1000 + s * 100,
      b64: Buffer.from(packed).toString("base64"),
    });
  }
  // Stored newest-first (just as persistBadgePhotoCacheToStorage writes).
  storageMap.set("fugu_badge_photo_cache_v1", JSON.stringify(entries));

  const loaded = appMod.loadBadgePhotoCacheFromStorage(globalThis.localStorage);
  assert.equal(loaded, 32);
  assert.equal(appState.badgePhotoCache.size, 32);
  assert.deepEqual(
    Array.from(appState.badgePhotoCache.keys()),
    Array.from({ length: 32 }, (_, i) => i),
    "loadBadgePhotoCacheFromStorage must order cache oldest-to-newest despite newest-first JSON"
  );

  // 2. Even if an extra entry is placed first in Map insertion order with a newer savedAt (e.g. synthetic slot 99),
  //    rememberBadgePhoto evicts the entry with the smallest savedAt (slot 1), NOT the newest entry.
  appState.badgePhotoCache.clear();
  const subset = entries.filter((e) => e.slot >= 1 && e.slot <= 31); // 31 slots: 1..31 (savedAt 1100..4100)
  storageMap.set("fugu_badge_photo_cache_v1", JSON.stringify(subset));
  appMod.loadBadgePhotoCacheFromStorage(globalThis.localStorage);
  // Prepend synthetic slot 99 with newer savedAt (5000) before re-inserting slot 1..31.
  const existing = Array.from(appState.badgePhotoCache.values());
  appState.badgePhotoCache.clear();
  appState.badgePhotoCache.set(99, {
    slot: 99,
    width: PORTHOLE_SIZE,
    height: PORTHOLE_SIZE,
    framed: true,
    indices: new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(2),
    name: "SyntheticNew",
    num: 999,
    savedAt: 5000,
  });
  for (const item of existing) appState.badgePhotoCache.set(item.slot, item);
  assert.equal(appState.badgePhotoCache.size, 32);

  const deletedFromIdb = [];
  const spyIdb = wrapMockIdbStore(createMockIndexedDB(), (store) => {
    const origDel = store.delete.bind(store);
    store.delete = (k) => {
      deletedFromIdb.push(k);
      return origDel(k);
    };
    return store;
  });

  appMod.rememberBadgePhoto(0, {
    width: PORTHOLE_SIZE,
    height: PORTHOLE_SIZE,
    framed: true,
    indices: new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(1),
    name: "Fresh0",
    num: 1,
  }, globalThis.localStorage, spyIdb);
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(appState.badgePhotoCache.size, 32);
  assert.equal(appMod.getCachedBadgePhoto(1), null, "Slot 1 (smallest savedAt=1100) must be evicted");
  assert.ok(appState.badgePhotoCache.has(99), "First-in-Map newer synthetic slot (savedAt=5000) must NOT be evicted");
  assert.ok(appMod.getCachedBadgePhoto(31), "Newest real slot 31 (savedAt=4100) must NOT be evicted");
  assert.ok(appMod.getCachedBadgePhoto(0), "Newly added slot 0 must remain cached");
  assert.deepEqual(deletedFromIdb, [1], "Evicted slot 1 must also be deleted from IndexedDB");
});

test("Regression: forgetCachedBadgePhoto during pending loadBadgePhotoCacheFromDb getAll() does not resurrect or re-put deleted slots", async (t) => {
  setupSelfTestDom(t, { hash: "#guestbook", withLocalStorage: true });
  const appMod = await import(`../js/app.js?noResurrect=${Date.now()}`);
  const { appState } = appMod;

  const idx3 = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(1);
  const idx4 = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(2);
  const idx7 = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(3);
  const putSlots = [];

  let releaseGetAll;
  const getAllGate = new Promise((resolve) => { releaseGetAll = resolve; });

  const baseIdb = createMockIndexedDB({
    initialRows: [
      {
        slot: 3,
        width: PORTHOLE_SIZE,
        height: PORTHOLE_SIZE,
        framed: true,
        name: "Three",
        num: 3,
        savedAt: 2000,
        packed: packEspruinoImage2Bit(idx3, PORTHOLE_SIZE, PORTHOLE_SIZE, { framed: true }),
      },
      {
        slot: 4,
        width: PORTHOLE_SIZE,
        height: PORTHOLE_SIZE,
        framed: true,
        name: "Four",
        num: 4,
        savedAt: 2100,
        packed: packEspruinoImage2Bit(idx4, PORTHOLE_SIZE, PORTHOLE_SIZE, { framed: true }),
      },
      {
        slot: 7,
        width: PORTHOLE_SIZE,
        height: PORTHOLE_SIZE,
        framed: true,
        name: "Seven",
        num: 7,
        savedAt: 2200,
        packed: packEspruinoImage2Bit(idx7, PORTHOLE_SIZE, PORTHOLE_SIZE, { framed: true }),
      },
    ],
  });

  const gatedIdb = wrapMockIdbStore(baseIdb, (store) => {
    const origGetAll = store.getAll.bind(store);
    const origPut = store.put.bind(store);
    store.getAll = () => {
      const gReq = { result: null, error: null, onsuccess: null, onerror: null };
      const inner = origGetAll();
      inner.onsuccess = (iev) => {
        getAllGate.then(() => {
          gReq.result = iev?.target?.result ?? inner.result;
          gReq.onsuccess?.({ target: gReq });
        });
      };
      inner.onerror = (iev) => {
        gReq.error = inner.error;
        gReq.onerror?.(iev);
      };
      return gReq;
    };
    store.put = (val) => {
      putSlots.push(val.slot);
      return origPut(val);
    };
    return store;
  });

  // Pre-seed slot 3 in memory before hydration starts.
  appState.badgePhotoCache.set(3, {
    slot: 3,
    width: PORTHOLE_SIZE,
    height: PORTHOLE_SIZE,
    framed: true,
    indices: idx3,
    name: "Three",
    num: 3,
    savedAt: 1500,
  });

  const loadPromise = appMod.loadBadgePhotoCacheFromDb(gatedIdb, globalThis.localStorage);
  // Wait for getAll() to pause behind getAllGate.
  await new Promise((r) => setTimeout(r, 15));

  // Forget slots 3 (in memory + DB) and 4 (only in DB) while getAll() is pending.
  appMod.forgetCachedBadgePhoto(3, globalThis.localStorage, gatedIdb);
  appMod.forgetCachedBadgePhoto(4, globalThis.localStorage, gatedIdb);

  releaseGetAll();
  const loaded = await loadPromise;

  assert.equal(loaded, 1, "Only non-mutated slot 7 should be counted as hydrated");
  assert.equal(appMod.getCachedBadgePhoto(3), null, "Forgotten slot 3 must not resurrect from pending getAll()");
  assert.equal(appMod.getCachedBadgePhoto(4), null, "Forgotten slot 4 must not resurrect from pending getAll()");
  assert.ok(appMod.getCachedBadgePhoto(7), "Untouched slot 7 must still hydrate cleanly");
  assert.equal(putSlots.includes(3), false, "Forgotten slot 3 must not be re-put into IndexedDB");
  assert.equal(putSlots.includes(4), false, "Forgotten slot 4 must not be re-put into IndexedDB");
});

test("Regression: concurrent rememberBadgePhoto localStorage fallback during in-flight migration is not wiped by removeItem", async (t) => {
  const { storageMap } = setupSelfTestDom(t, { hash: "#guestbook", withLocalStorage: true });
  const appMod = await import(`../js/app.js?noWipeFallback=${Date.now()}`);

  const idx1 = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(1);
  const idx2 = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(2);

  // Case A: Legacy localStorage has slot 1; while slot 1 is migrating into IndexedDB,
  // slot 2 is remembered with a failing IDB put that falls back to localStorage.
  appMod.rememberBadgePhoto(1, {
    width: PORTHOLE_SIZE,
    height: PORTHOLE_SIZE,
    framed: true,
    indices: idx1,
    name: "Legacy1",
    num: 1,
  }, globalThis.localStorage, null);
  assert.equal(storageMap.has("fugu_badge_photo_cache_v1"), true);

  let releaseSlot1Put;
  const slot1PutGate = new Promise((resolve) => { releaseSlot1Put = resolve; });
  const baseIdb = createMockIndexedDB({
    failPut: (val) => val.slot === 2,
  });
  const gatedIdb = wrapMockIdbStore(baseIdb, (store) => {
    const origPut = store.put.bind(store);
    store.put = (val) => {
      if (val.slot === 1) {
        const gatedReq = { result: null, error: null, onsuccess: null, onerror: null };
        slot1PutGate.then(() => {
          const inner = origPut(val);
          inner.onsuccess = (iev) => {
            gatedReq.result = inner.result;
            gatedReq.onsuccess?.(iev);
          };
          inner.onerror = (iev) => {
            gatedReq.error = inner.error;
            gatedReq.onerror?.(iev);
          };
        });
        return gatedReq;
      }
      return origPut(val);
    };
    return store;
  });

  appMod.loadBadgePhotoCacheFromStorage(globalThis.localStorage);
  const migratePromise = appMod.loadBadgePhotoCacheFromDb(gatedIdb, globalThis.localStorage);
  // Wait for slot 1 migration put to block on slot1PutGate.
  await new Promise((r) => setTimeout(r, 15));

  // Concurrent rememberBadgePhoto(2) fails IDB put and falls back to localStorage while migration is in-flight.
  appMod.rememberBadgePhoto(2, {
    width: PORTHOLE_SIZE,
    height: PORTHOLE_SIZE,
    framed: true,
    indices: idx2,
    name: "Fallback2",
    num: 2,
  }, globalThis.localStorage, gatedIdb);
  await new Promise((r) => setTimeout(r, 15));

  releaseSlot1Put();
  await migratePromise;

  assert.equal(storageMap.has("fugu_badge_photo_cache_v1"), true, "Migration must not remove concurrent localStorage fallback write");
  appMod.appState.badgePhotoCache.clear();
  appMod.loadBadgePhotoCacheFromStorage(globalThis.localStorage);
  assert.ok(appMod.getCachedBadgePhoto(2), "Fallback slot 2 must survive in localStorage after migration completes");

  // Case B: Empty initial localStorage + concurrent fallback write during getAll() must also preserve localStorage.
  storageMap.delete("fugu_badge_photo_cache_v1");
  appMod.appState.badgePhotoCache.clear();
  let releaseGetAll;
  const getAllGate = new Promise((resolve) => { releaseGetAll = resolve; });
  const idbCaseB = wrapMockIdbStore(baseIdb, (store) => {
    const origGetAll = store.getAll.bind(store);
    store.getAll = () => {
      const gReq = { result: null, error: null, onsuccess: null, onerror: null };
      const inner = origGetAll();
      inner.onsuccess = (iev) => {
        getAllGate.then(() => {
          gReq.result = iev?.target?.result ?? inner.result;
          gReq.onsuccess?.({ target: gReq });
        });
      };
      return gReq;
    };
    return store;
  });

  const loadB = appMod.loadBadgePhotoCacheFromDb(idbCaseB, globalThis.localStorage);
  await new Promise((r) => setTimeout(r, 15));
  appMod.rememberBadgePhoto(2, {
    width: PORTHOLE_SIZE,
    height: PORTHOLE_SIZE,
    framed: true,
    indices: idx2,
    name: "FallbackB",
    num: 20,
  }, globalThis.localStorage, idbCaseB);
  await new Promise((r) => setTimeout(r, 15));
  releaseGetAll();
  await loadB;
  assert.equal(storageMap.has("fugu_badge_photo_cache_v1"), true, "Empty-start hydration must not remove fallback written mid-flight");
});

test("Regression: openBadgePhotoDb does not cache permanently-null promise on synchronous open failures", async (t) => {
  setupSelfTestDom(t, { hash: "#guestbook", withLocalStorage: true });
  const origIdb = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  t.after(() => {
    if (origIdb) Object.defineProperty(globalThis, "indexedDB", origIdb);
    else delete globalThis.indexedDB;
  });

  const baseIdb = createMockIndexedDB();
  let mode = "throw";
  const flakyIdb = {
    open(name, ver) {
      if (mode === "throw") {
        throw new Error("Sync open throw");
      }
      if (mode === "null") {
        return null;
      }
      if (mode === "sync-error" || mode === "sync-blocked") {
        const req = {
          result: null,
          error: new Error("Sync open failure"),
          onupgradeneeded: null,
          onsuccess: null,
          _onerror: null,
          _onblocked: null,
          set onerror(fn) {
            this._onerror = fn;
            if (mode === "sync-error") fn?.({ target: this });
          },
          get onerror() { return this._onerror; },
          set onblocked(fn) {
            this._onblocked = fn;
            if (mode === "sync-blocked") fn?.({ target: this });
          },
          get onblocked() { return this._onblocked; },
        };
        return req;
      }
      return baseIdb.open(name, ver);
    },
  };
  Object.defineProperty(globalThis, "indexedDB", { value: flakyIdb, configurable: true, writable: true });

  const appMod = await import(`../js/app.js?syncOpenFail=${Date.now()}`);

  for (const failMode of ["throw", "null", "sync-error", "sync-blocked"]) {
    mode = failMode;
    const failedDb = await appMod.openBadgePhotoDb();
    assert.equal(failedDb, null, `Mode ${failMode} must resolve to null`);
  }

  mode = "ok";
  const recoveredDb = await appMod.openBadgePhotoDb();
  assert.ok(recoveredDb, "openBadgePhotoDb must retry and succeed after prior synchronous failures");
  const cachedDb = await appMod.openBadgePhotoDb();
  assert.equal(cachedDb, recoveredDb, "Successful default open must still reuse cached promise");
  assert.equal(baseIdb.openCount, 1);
});

test("Regression: async loadBadgePhotoCacheFromDb prunes stale slots against arrived guestbook and refreshes guestbook Load Photo buttons", async (t) => {
  const { documentObj } = setupSelfTestDom(t, { hash: "#guestbook", withLocalStorage: true });
  const origIdb = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  t.after(() => {
    if (origIdb) Object.defineProperty(globalThis, "indexedDB", origIdb);
    else delete globalThis.indexedDB;
  });

  const idx4 = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(1);
  const idx5 = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(2);
  const idx6 = new Uint8Array(PORTHOLE_SIZE * PORTHOLE_SIZE).fill(3);

  const baseIdb = createMockIndexedDB({
    initialRows: [
      {
        slot: 4,
        width: PORTHOLE_SIZE,
        height: PORTHOLE_SIZE,
        framed: true,
        name: "OldHost4",
        num: 10,
        savedAt: 1000,
        packed: packEspruinoImage2Bit(idx4, PORTHOLE_SIZE, PORTHOLE_SIZE, { framed: true }),
      },
      {
        slot: 5,
        width: PORTHOLE_SIZE,
        height: PORTHOLE_SIZE,
        framed: true,
        name: "Sticker12",
        num: 12,
        savedAt: 1100,
        packed: packEspruinoImage2Bit(idx5, PORTHOLE_SIZE, PORTHOLE_SIZE, { framed: true }),
      },
      {
        slot: 6,
        width: PORTHOLE_SIZE,
        height: PORTHOLE_SIZE,
        framed: true,
        name: "Valid13",
        num: 13,
        savedAt: 1200,
        packed: packEspruinoImage2Bit(idx6, PORTHOLE_SIZE, PORTHOLE_SIZE, { framed: true }),
      },
    ],
  });

  let releaseGetAll;
  const getAllGate = new Promise((resolve) => { releaseGetAll = resolve; });
  const gatedIdb = wrapMockIdbStore(baseIdb, (store) => {
    const origGetAll = store.getAll.bind(store);
    store.getAll = () => {
      const gReq = { result: null, error: null, onsuccess: null, onerror: null };
      const inner = origGetAll();
      inner.onsuccess = (iev) => {
        getAllGate.then(() => {
          gReq.result = iev?.target?.result ?? inner.result;
          gReq.onsuccess?.({ target: gReq });
        });
      };
      return gReq;
    };
    return store;
  });
  Object.defineProperty(globalThis, "indexedDB", { value: gatedIdb, configurable: true, writable: true });

  const gbListEl = documentObj.getElementById("gb-log-list");
  let gbListHtml = "";
  Object.defineProperty(gbListEl, "innerHTML", {
    configurable: true,
    get() { return gbListHtml; },
    set(v) {
      gbListHtml = String(v);
      if (!gbListHtml) gbListEl.children = [];
    },
  });
  const findLoadPhotoButtons = (node) => {
    const found = [];
    if (!node) return found;
    if (typeof node.className === "string" && node.className.split(/\s+/).includes("gb-load-photo-btn")) {
      found.push(node);
    }
    if (Array.isArray(node.children)) {
      for (const ch of node.children) found.push(...findLoadPhotoButtons(ch));
    }
    return found;
  };

  const appMod = await import(`../js/app.js?asyncHydratePrune=${Date.now()}`);
  const { appState } = appMod;

  const initPromise = appMod.init();
  // Wait for getAll() to pause behind getAllGate while guestbook sync arrives first.
  await new Promise((r) => setTimeout(r, 15));

  appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "ble",
    async probeBadgeStatus() {
      return { ok: true, hasFugu: true, hasBadge: true, fw: "2v30", board: "EPAPER_BADGE" };
    },
    async rpc(op) {
      if (op === "get_state") {
        return {
          ok: true,
          totalVisitors: 13,
          guestbookCount: 3,
          guestbook: [
            { num: 11, name: "NewHost4", note: "Overwrote slot 4", slot: 4, sticker: null },
            { num: 12, name: "Sticker12", note: "Switched to sticker", slot: null, sticker: "starfish" },
            { num: 13, name: "Valid13", note: "Still on slot 6", slot: 6, sticker: null },
          ],
        };
      }
      return { ok: true };
    },
  };
  await appMod.syncFromBadge();
  // Disconnect before DB hydration finishes to verify cached button enabled state updates too.
  appState.transport = {
    isConnected: () => false,
    isTransferBusy: () => false,
    getMode: () => "disconnected",
  };
  appMod.renderGuestbookLog();

  const buttonsBefore = findLoadPhotoButtons(gbListEl);
  assert.equal(buttonsBefore.length, 2);
  assert.equal(buttonsBefore[0].textContent, "Load Photo");
  assert.equal(buttonsBefore[1].textContent, "Load Photo");
  assert.equal(buttonsBefore[1].disabled, true);

  releaseGetAll();
  await initPromise;
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(appMod.getCachedBadgePhoto(4), null, "Stale slot 4 hydrated after syncFromBadge must be pruned");
  assert.equal(appMod.getCachedBadgePhoto(5), null, "Stale sticker slot 5 hydrated after syncFromBadge must be pruned");
  assert.ok(appMod.getCachedBadgePhoto(6, 13), "Valid slot 6 must remain cached after hydration");

  const photosMap = baseIdb.databases.get(appMod.BADGE_PHOTO_IDB_NAME)?.stores.get(appMod.BADGE_PHOTO_IDB_STORE)?.records;
  assert.equal(photosMap.has(4), false, "Pruned stale slot 4 must also be deleted from IndexedDB");
  assert.equal(photosMap.has(5), false, "Pruned stale slot 5 must also be deleted from IndexedDB");
  assert.equal(photosMap.has(6), true, "Valid slot 6 must remain in IndexedDB");

  const buttonsAfter = findLoadPhotoButtons(gbListEl);
  assert.equal(buttonsAfter.length, 2);
  assert.equal(buttonsAfter[0].textContent, "Load Photo");
  assert.equal(buttonsAfter[0].disabled, true);
  assert.equal(buttonsAfter[1].textContent, "Load Photo (Cached)");
  assert.equal(buttonsAfter[1].disabled, false);

  appState.transport = null;
});

test("Reef Memory firmware: swim screen with ifChanged/keepLeds, slice-deferred mem_seq during 4s epdUpdate, color-shifting swipes, mem_done event, and Cold Reboot D0 recovery", async (t) => {
  const sprites = Array.from({ length: 11 }, (_, k) => ({
    width: k >= 3 && k <= 7 ? 176 : SPRITE_SIZE,
    height: k >= 3 && k <= 7 ? 176 : SPRITE_SIZE,
    indices: new Uint8Array((k >= 3 && k <= 7 ? 176 : SPRITE_SIZE) ** 2).fill(k >= 8 ? 1 : 2),
  }));
  const spritesPack = buildSpritesPack(sprites);

  // 1. Test on generic ESP32C3 + .boot0 polyfill with 4000ms realistic epdUpdate delay!
  const ledHistory = [];
  const mock = createMockBadgeRuntime({
    boot0Code: POLYFILL_CODE,
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    boardName: "ESP32C3_IDF4",
    omitNativeBadge: true,
    useFakeTimers: true,
    autoStart: false,
    slicedRendering: true,
    enableDirect2bpp: true,
    noEchoNoise: true,
    epdUpdateDelayMs: 4000,
    onLedWrite: (arr, on) => {
      ledHistory.push({ at: mock.sandbox.Date.now(), on, arr: new Uint8Array(arr) });
    },
  });
  t.after(() => mock.destroy());
  mock.storage.write("fugu_sprites.bin", spritesPack);
  const transport = createBadgeTransport({ customConnection: mock.connection });
  const frames = [];
  transport.onEvent((ev) => {
    if (ev.type === "frame") frames.push(ev.data);
  });

  // Start firmware and finish initial boot render.
  mock.sandbox.FUGU.start();
  await mock.advanceTimeAsync(6000);
  const rendersAfterBoot = mock.log.renders.length;
  assert.ok(rendersAfterBoot >= 1, "Initial boot render must complete");

  // Request swim screen with keepLeds:1 and ifChanged:1 -> starts epdInit/slices.
  ledHistory.length = 0;
  const posePromise = transport.rpc("set_pose", { screen: "swim", keepLeds: 1, ifChanged: 1 });
  await mock.flushMicrotasks();
  const poseRes = await posePromise;
  assert.equal(poseRes.ok, true);
  assert.equal(poseRes.screen, "swim");
  assert.equal(poseRes.skipped, undefined);

  // Immediately send compact FUGU.fx("mem_seq") while epdInit/slices are active -> runs IMMEDIATELY (zero 7s delay!)
  // pausing .boot0 slices cleanly via __FUGU_UPLOADING__ while LEDs flash, then resuming slices + epdUpdate!
  const fxPromise = transport.sendLedFx("mem_seq", { s: "0a", seq: 7 });
  await mock.flushMicrotasks();
  await fxPromise;
  assert.equal(mock.sandbox.__FUGU_UPLOADING__, 1, "mem_seq must pause .boot0 slices cleanly while LEDs flash");
  assert.equal(mock.sandbox.FUGU._status().ledActive, true, "mem_seq must start flashing immediately without waiting 7s for slices");

  // Corner 0 (Cyan) starts immediately at frame 0 with a soft 60ms fade-in and peaks on physical LED 0.
  const corner0Start = ledHistory.find((h) => h.on && h.arr[2] > 0 && h.arr[0] > 0 && h.arr[1] === 0);
  assert.ok(corner0Start, "Corner 0 (Cyan) must start soft fade-in immediately on physical LED 0");

  // Firing NRF disconnect (abortUpload with up === null) while mem_seq is active must NOT unpause slices!
  const seqStartMs = corner0Start.at;
  mock.sandbox.NRF.disconnect();
  assert.equal(mock.sandbox.__FUGU_UPLOADING__, 1, "abortUpload with up===null must not clear __FUGU_UPLOADING__ during active mem_seq");

  // Advance 2400ms: tap (1000ms) + 1100ms Fill-Then-Drain swipe + 300ms of 500ms gap -> mem_done must NOT fire early!
  await mock.advanceTimeAsync(2400);
  assert.equal(frames.some((f) => f && f.ev === "mem_done" && f.seq === 7), false, "1100ms swipe step must not complete early at 2400ms");

  // Advance another 300ms (2700ms total > 1000 + 1600 = 2600ms) -> mem_done fires!
  await mock.advanceTimeAsync(300);
  const doneFrame = frames.find((f) => f && f.ev === "mem_done" && f.seq === 7);
  assert.ok(doneFrame, "Firmware must emit non-colliding { ev: 'mem_done', seq: 7 }");
  assert.equal(doneFrame.id, undefined, "mem_done event frame must not include an RPC id field");
  assert.equal(mock.sandbox.__FUGU_UPLOADING__, undefined, "mem_seq completion must clear __FUGU_UPLOADING__ so slices resume");

  const litLeds = (arr) => {
    const out = [];
    for (let li = 0; li < 10; li++) {
      if (arr[li * 3] > 0 || arr[li * 3 + 1] > 0 || arr[li * 3 + 2] > 0) out.push(li);
    }
    return out;
  };
  const ledPeak = (arr, li) => Math.max(arr[li * 3], arr[li * 3 + 1], arr[li * 3 + 2]);

  // Verify soft single-corner tap envelope on corner 0 (60ms gamma-2 fade-in, hold, 110ms fade-out over 500ms):
  const tapSamples = ledHistory.filter((h) => h.on && h.at >= seqStartMs && h.at < seqStartMs + 500);
  assert.ok(tapSamples.length >= 16, `Soft 500ms corner tap must tick at 20ms, got ${tapSamples.length} frames`);
  const tapPeakSample = tapSamples.find((h) => h.at - seqStartMs >= 70 && h.at - seqStartMs <= 125);
  assert.ok(tapPeakSample && ledPeak(tapPeakSample.arr, 0) >= 180, "Soft corner tap must reach peak cyan after 60ms fade-in");
  assert.ok(ledPeak(tapSamples[0].arr, 0) < ledPeak(tapPeakSample.arr, 0), "Soft corner tap frame 0 must start dimmer than peak");
  const tapTail = tapSamples.filter((h) => h.at - seqStartMs >= 400);
  assert.ok(tapTail.length >= 3, "Soft corner tap must include multi-frame 110ms fade-out tail");
  const tapTailPeaks = tapTail.map((h) => ledPeak(h.arr, 0));
  assert.ok(tapTailPeaks[0] > tapTailPeaks[tapTailPeaks.length - 1], `Soft corner tap tail must fade smoothly (${tapTailPeaks.join(" -> ")})`);
  for (let ti = 1; ti < tapTailPeaks.length; ti++) {
    assert.ok(tapTailPeaks[ti] <= tapTailPeaks[ti - 1], `Soft corner tap fade-out must be monotonic (${tapTailPeaks.join(" -> ")})`);
  }

  // Verify 1100ms Fill-Then-Drain Ribbon default ([150, 120, 410, 120, 165, 330], gamma-2) across 0->3 swipe (seqStartMs + 1000 .. +2100):
  const swipeStartAt = seqStartMs + 1000;
  const swipeSamples = ledHistory.filter(
    (h) => h.on && h.at >= swipeStartAt && h.at < swipeStartAt + 1100
  );
  assert.ok(swipeSamples.length >= 45, `Expected dense 20ms swipe samples across 1100ms swipe, got ${swipeSamples.length}`);

  // Frame 0 (sub = 0) must illuminate ONLY LED 0 with non-zero start floor (never dark).
  const frame0 = swipeSamples[0];
  assert.ok(frame0 && frame0.at - swipeStartAt <= 20, "First swipe frame must occur at start of swipe");
  assert.deepEqual(litLeds(frame0.arr), [0], "Swipe frame 0 must illuminate ONLY start LED 0 (never dark)");
  assert.ok(ledPeak(frame0.arr, 0) > 0, "Swipe frame 0 must have non-zero brightness");

  // Fill phase lights LEDs 0, 1, 2, 3 in sequence so all 4 edge LEDs glow simultaneously in the ~400..540ms overlap window.
  const all4Sample = swipeSamples.find((h) => {
    const dt = h.at - swipeStartAt;
    return dt >= 425 && dt <= 525 && litLeds(h.arr).length === 4;
  });
  assert.ok(all4Sample, "Fill-Then-Drain Ribbon default must light all 4 edge LEDs simultaneously (~425..525ms)");
  assert.deepEqual(litLeds(all4Sample.arr), [0, 1, 2, 3], "Fill-Then-Drain Ribbon default must illuminate [0, 1, 2, 3] together");

  // Drain phase fades LEDs 0, 1, 2 out in swipe direction (165ms tail), then destination LED 3 gets a full 330ms silky tail
  // stepping all the way down through dim low-end PWM (<=6) before dark at 1100ms so it never blinks out abruptly.
  const soloDestFade = swipeSamples.filter((h) => h.at - swipeStartAt >= 820);
  assert.ok(soloDestFade.length >= 10, `Swipe must have extended solo fade-out tail for LED 3, got ${soloDestFade.length} frames`);
  assert.deepEqual(litLeds(soloDestFade[0].arr), [3], "LEDs 0..2 must finish draining in swipe order leaving solo LED 3");
  const tailPeaks = soloDestFade.map((h) => ledPeak(h.arr, 3));
  assert.ok(tailPeaks[0] > tailPeaks[tailPeaks.length - 1], `LED 3 must smoothly fade downward (${tailPeaks.join(" -> ")})`);
  assert.ok(
    tailPeaks.some((p) => p >= 1 && p <= 6),
    `Destination LED 3 must step through ultra-dim low-end PWM (1..6) instead of blinking out (${tailPeaks.join(" -> ")})`
  );
  for (let ti = 1; ti < tailPeaks.length; ti++) {
    assert.ok(tailPeaks[ti] <= tailPeaks[ti - 1], `Destination fade-out must be monotonic with zero bounce (${tailPeaks.join(" -> ")})`);
  }
  const darkGapSample = ledHistory.find((h) => h.on && h.at >= swipeStartAt + 1100 && h.at < swipeStartAt + 1500);
  assert.ok(darkGapSample && litLeds(darkGapSample.arr).length === 0, "LEDs must reach dark (0 lit) cleanly at 1100ms gap start");

  // Verify intermediate LEDs 1 and 2 carry shifted Cyan->Violet colors and LED 3 is Violet.
  const led1Lit = swipeSamples.some((h) => h.arr[3 + 1] > 15 && h.arr[3 + 2] > 80);
  const led2Lit = swipeSamples.some((h) => h.arr[6 + 1] > 40 && h.arr[6 + 2] > 80);
  const led3Violet = swipeSamples.some((h) => h.arr[9 + 1] > 70 && h.arr[9 + 2] > 120);
  assert.ok(led1Lit && led2Lit && led3Violet, "0->3 swipe must shift colors smoothly from Cyan toward Violet across LEDs 0..3");

  // Verify finishLedCue('mem_seq') did NOT hijack back into cyan render LEDs while swim render is still active!
  const lastLedAfterDone = ledHistory[ledHistory.length - 1];
  assert.equal(lastLedAfterDone.on, false, "finishLedCue('mem_seq') must leave LEDs OFF while keepLeds:1 render is active");

  // Slices now resume and enter the 4000ms epdUpdate window while a second mem_seq plays concurrently during epdUpdate!
  await mock.advanceTimeAsync(1100);
  assert.equal(mock.sandbox.D0.read(), 0, "D0 BUSY pin must be held LOW during 4s epdUpdate");
  assert.equal(mock.sandbox.FUGU._status().renderBusy, true, "renderBusy must remain true during 4s epdUpdate");
  await transport.sendLedFx("mem_seq", { s: "9", seq: 8 });
  await mock.advanceTimeAsync(1100);
  assert.ok(frames.some((f) => f && f.ev === "mem_done" && f.seq === 8), "Round 2 mem_seq must complete live during 4s epdUpdate");
  assert.equal(mock.sandbox.FUGU._status().renderBusy, true, "4s epdUpdate must still be running after round 2 mem_done");

  // Complete remaining 4s epdUpdate and verify large 4x left-facing Fugu drew on swim screen.
  await mock.advanceTimeAsync(3500);
  assert.equal(mock.sandbox.FUGU._status().renderBusy, false);
  assert.equal(mock.sandbox.FUGU._status().lastRender.screen, "swim");
  assert.equal(mock.log.renders.length, rendersAfterBoot + 1);

  // Calling set_pose swim with ifChanged:1 again must SKIP redrawing e-ink without leaking rKeep while idle!
  const skipRes = await transport.rpc("set_pose", { screen: "swim", keepLeds: 1, ifChanged: 1 });
  assert.equal(skipRes.ok, true);
  assert.equal(skipRes.skipped, 1, "ifChanged:1 must skip redundant e-ink redraw when already on swim");
  assert.equal(mock.log.renders.length, rendersAfterBoot + 1);

  // Playing connect flashes all 10 physical LEDs 0..9 crisp white for 0.2s in ONE static write (no 60ms interval spam).
  ledHistory.length = 0;
  mock.sandbox.FUGU.fx("connect", { duration: 200 });
  assert.equal(mock.sandbox.FUGU._status().ledActive, true);
  const whiteSample = ledHistory.find((h) => {
    if (!h.on || h.arr.length < 30) return false;
    for (let li = 0; li < 10; li++) {
      const g = h.arr[li * 3], r = h.arr[li * 3 + 1], b = h.arr[li * 3 + 2];
      if (!(r >= 160 && r === g && g === b)) return false;
    }
    return true;
  });
  assert.ok(whiteSample, "connect LED fx must flash all 10 physical LEDs 0..9 crisp white");
  await mock.advanceTimeAsync(240);
  assert.equal(mock.sandbox.FUGU._status().ledActive, false, "connect white flash must turn off cleanly after 0.2s");
  assert.equal(
    ledHistory.filter((h) => h.on).length,
    1,
    "connect static white flash must write LEDs once without redundant 60ms interval ticks"
  );

  // Playing single-corner mem_tap ("0") uses soft 60ms fade-in + 110ms fade-out at 20ms ticks over 380ms.
  ledHistory.length = 0;
  const tapCornerStart = mock.sandbox.Date.now();
  mock.sandbox.FUGU.fx("mem_tap", { s: "0" });
  await mock.advanceTimeAsync(410);
  assert.equal(mock.sandbox.FUGU._status().ledActive, false, "Single-corner mem_tap must finish cleanly after 380ms");
  const tapCornerFrames = ledHistory.filter((h) => h.on);
  assert.ok(tapCornerFrames.length >= 12, `Single-corner mem_tap must tick at 20ms over 380ms, got ${tapCornerFrames.length} frames`);
  const tapCornerPeak = tapCornerFrames.find((h) => h.at - tapCornerStart >= 75 && h.at - tapCornerStart <= 150);
  const tapCornerTail = tapCornerFrames.filter((h) => h.at - tapCornerStart >= 275);
  assert.ok(tapCornerPeak && ledPeak(tapCornerFrames[0].arr, 0) > 0 && ledPeak(tapCornerFrames[0].arr, 0) < ledPeak(tapCornerPeak.arr, 0), "Single-corner mem_tap must ramp softly from frame 0 to peak");
  assert.ok(tapCornerTail.length >= 3 && ledPeak(tapCornerTail[0].arr, 0) > ledPeak(tapCornerTail[tapCornerTail.length - 1].arr, 0), "Single-corner mem_tap must fade softly over final 110ms");

  // Playing mem_tap swipe ("a") uses 1100ms Fill-Then-Drain Ribbon gamma-2 default at 20ms ticks, pauses slices, and restores cleanly.
  ledHistory.length = 0;
  const tapSwStart = mock.sandbox.Date.now();
  mock.sandbox.FUGU.fx("mem_tap", { s: "a" });
  assert.equal(mock.sandbox.__FUGU_UPLOADING__, 1, "mem_tap must pause slices via syncSlicePause");
  await mock.advanceTimeAsync(900);
  assert.equal(mock.sandbox.FUGU._status().ledActive, true, "1100ms mem_tap swipe must still be active at 900ms");
  await mock.advanceTimeAsync(240);
  assert.equal(mock.sandbox.FUGU._status().ledActive, false, "mem_tap swipe must finish after 1100ms");
  assert.equal(mock.sandbox.__FUGU_UPLOADING__, undefined, "mem_tap completion must clear __FUGU_UPLOADING__");
  const tapSwSamples = ledHistory.filter((h) => h.on);
  assert.ok(tapSwSamples.length >= 45, `mem_tap swipe must run at 20ms ticks over 1100ms, got ${tapSwSamples.length} frames`);
  assert.deepEqual(litLeds(tapSwSamples[0].arr), [0], "mem_tap swipe frame 0 must illuminate LED 0 (never dark)");
  const tapSwAll4 = tapSwSamples.find((h) => h.at - tapSwStart >= 425 && h.at - tapSwStart <= 525 && litLeds(h.arr).length === 4);
  assert.ok(tapSwAll4, "Default mem_tap swipe must match Fill-Then-Drain Ribbon lighting all 4 edge LEDs");

  // 6-element runtime override `p` allows customizing the final destination LED tail independently (e.g. 420ms -> 1190ms total).
  ledHistory.length = 0;
  mock.sandbox.FUGU.fx("mem_tap", { s: "a", p: [150, 120, 410, 120, 165, 420] });
  await mock.advanceTimeAsync(1120);
  assert.equal(mock.sandbox.FUGU._status().ledActive, true, "6-element override with 420ms final tail must still be active at 1120ms");
  await mock.advanceTimeAsync(100);
  assert.equal(mock.sandbox.FUGU._status().ledActive, false, "6-element override with 420ms final tail must finish after 1190ms");

  // Custom runtime envelope `p` supports Overlapping Crossfade Wave ([150,200,230,200,295], 1125ms) as an override!
  ledHistory.length = 0;
  const waveStart = mock.sandbox.Date.now();
  mock.sandbox.FUGU.fx("mem_tap", { s: "a", p: [150, 200, 230, 200, 295] });
  await mock.advanceTimeAsync(1160);
  assert.equal(mock.sandbox.FUGU._status().ledActive, false, "Crossfade Wave override must finish after 1125ms");
  const waveOverlap = ledHistory.find((h) => h.on && h.at - waveStart >= 740 && h.at - waveStart <= 775);
  assert.ok(waveOverlap && ledPeak(waveOverlap.arr, 3) >= 180 && ledPeak(waveOverlap.arr, 2) >= 40, "Crossfade Wave override must overlap LED 2 & LED 3 at ~750ms");

  // Custom envelope with non-1100ms total (600ms) drives BOTH mem_tap duration AND mem_seq step duration + linear curve c:1!
  ledHistory.length = 0;
  const shortStart = mock.sandbox.Date.now();
  mock.sandbox.FUGU.fx("mem_tap", { s: "a", p: [100, 100, 200, 100, 100], c: 1 });
  await mock.advanceTimeAsync(640);
  assert.equal(mock.sandbox.FUGU._status().ledActive, false, "Custom 600ms mem_tap envelope must finish at 600ms (not 1100ms)");
  const linMid = ledHistory.find((h) => h.on && h.at - shortStart >= 45 && h.at - shortStart <= 65);
  ledHistory.length = 0;
  const g2Start = mock.sandbox.Date.now();
  mock.sandbox.FUGU.fx("mem_tap", { s: "a", p: [100, 100, 200, 100, 100], c: 2 });
  await mock.advanceTimeAsync(640);
  const g2Mid = ledHistory.find((h) => h.on && h.at - g2Start >= 45 && h.at - g2Start <= 65);
  assert.ok(linMid && g2Mid && ledPeak(linMid.arr, 0) > ledPeak(g2Mid.arr, 0), "Linear curve (c:1) must produce brighter mid-ramp PWM than gamma-2 (c:2)");

  const customSeqDoneBefore = frames.filter((f) => f && f.ev === "mem_done" && f.seq === 19).length;
  mock.sandbox.FUGU.fx("mem_seq", { s: "a", seq: 19, p: [100, 100, 200, 100, 100] });
  await mock.advanceTimeAsync(1160);
  assert.equal(
    frames.filter((f) => f && f.ev === "mem_done" && f.seq === 19).length,
    customSeqDoneBefore + 1,
    "Custom 600ms mem_seq envelope must finish after 600ms + 500ms gap = 1100ms (not 1600ms)"
  );

  // Playing mem_err flashes all 10 physical LEDs 0..9 in random red/orange without touching e-ink.
  ledHistory.length = 0;
  const errRes = await transport.rpc("led_fx", { kind: "mem_err", r: 255, g: 77, b: 26 });
  assert.equal(errRes.ok, true);
  await mock.advanceTimeAsync(150);
  const errSample = ledHistory.find((h) => h.on && h.arr[1] > 80 && h.arr[28] > 80);
  assert.ok(errSample, "mem_err must flash all 10 physical LEDs (including LED 0 and LED 9) in red/orange");
  assert.equal(mock.log.renders.length, rendersAfterBoot + 1, "mem_err must never trigger an e-ink redraw");

  // Starting a normal idle render right after the skipped ifChanged+keepLeds call must still drive render LEDs cleanly!
  ledHistory.length = 0;
  await transport.rpc("set_pose", { screen: "idle", stage: 0 });
  assert.equal(mock.sandbox.FUGU._status().ledActive, true, "Idle ifChanged+keepLeds skip must not leak rKeep onto subsequent renders");
  await mock.advanceTimeAsync(1100);
  assert.equal(mock.sandbox.D0.read(), 0, "D0 must be LOW mid-epdUpdate before Cold Reboot");
  mock.coldBoot();
  assert.equal(mock.sandbox.D0.read(), 1, "coldBoot() mid-epdUpdate must immediately restore D0 BUSY HIGH");

  // 2. Verify native EPAPER_BADGE 2v29 (no .boot0) also supports deferred mem_seq during epdUpdate!
  const nativeFrames = [];
  const nativeMock = createMockBadgeRuntime({
    bootCode: BOOT_CODE,
    firmwareVersion: "2v29",
    boardName: "EPAPER_BADGE",
    omitNativeBadge: false,
    useFakeTimers: true,
    autoStart: false,
    slicedRendering: true,
    enableDirect2bpp: true,
    noEchoNoise: true,
    epdUpdateDelayMs: 3000,
  });
  t.after(() => nativeMock.destroy());
  nativeMock.storage.write("fugu_sprites.bin", spritesPack);
  const nativeTransport = createBadgeTransport({ customConnection: nativeMock.connection });
  nativeTransport.onEvent((ev) => {
    if (ev.type === "frame") nativeFrames.push(ev.data);
  });
  nativeMock.sandbox.FUGU.start();
  await nativeMock.advanceTimeAsync(3500);
  await nativeTransport.rpc("set_pose", { screen: "swim", keepLeds: 1, ifChanged: 1 });
  const nFx = await nativeTransport.rpc("led_fx", { kind: "mem_seq", s: "9", seq: 11 });
  assert.equal(nFx.ok, true);
  assert.equal(nFx.deferred, 0, "Native mock finishes slices synchronously and enters 3s epdUpdate immediately");
  await nativeMock.advanceTimeAsync(1200);
  assert.ok(nativeFrames.some((f) => f && f.ev === "mem_done" && f.seq === 11), "Native EPAPER_BADGE must emit mem_done during epdUpdate");
});

test("Reef Memory Web UI, blocker SVGs, setupSelfTestDom safety, and strict same-origin ?sim=1 virtual UART bridge", async (t) => {
  const { getMemoryBlockerSvg } = await import("../js/epaper.js");
  for (const creature of ["starfish", "jellyfish", "octopus"]) {
    const svgA = getMemoryBlockerSvg(creature, "#ff4d1a");
    const svgB = getMemoryBlockerSvg(creature, "#ff261e");
    assert.match(svgA, /<svg\b[^>]*viewBox="0 0 128 128"/);
    assert.match(svgA, /#ff4d1a/);
    const idA = svgA.match(/id="(mb_\d+)"/)?.[1];
    const idB = svgB.match(/id="(mb_\d+)"/)?.[1];
    assert.ok(idA && idB && idA !== idB, "getMemoryBlockerSvg must auto-scope gradient IDs");
  }

  // 1. Disconnected setupSelfTestDom (no location.search, no window.parent) must initialize cleanly.
  const { documentObj } = setupSelfTestDom(t, { hash: "#memory" });
  const appMod = await import(`../js/app.js?memUiTest=${Date.now()}`);
  await appMod.init();
  assert.equal(appMod.appState.route, "memory");
  assert.equal(appMod.appState.memEmbeddedSim, false);

  // 2. Strict same-origin ?sim=1 virtual UART bridge: rejects foreign origins/sources and handles Cold Reboot re-attach!
  const parentMessages = [];
  const winListeners = new Map();
  const fakeParent = {
    postMessage(msg, targetOrigin) {
      parentMessages.push({ msg, targetOrigin });
    },
  };
  const origWin = globalThis.window;
  const origDocBody = documentObj.body;
  documentObj.body = { classList: new Set() };
  documentObj.body.classList.add = function(v) { Set.prototype.add.call(this, v); };
  const fakeWin = {
    ...origWin,
    location: { hash: "#memory", search: "?sim=1", origin: "https://example.test" },
    parent: fakeParent,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
  };
  globalThis.window = fakeWin;
  t.after(() => {
    appMod.appState.memSimBridge?.destroy();
    appMod.appState.memSimBridge = null;
    appMod.appState.transport = null;
    globalThis.window = origWin;
    documentObj.body = origDocBody;
  });

  const bridge = appMod.initEmbeddedSimulatorBridge();
  assert.ok(bridge, "Bridge must initialize in same-origin ?sim=1 iframe mode");
  assert.equal(documentObj.body.classList.has("sim-embedded"), true);
  assert.equal(parentMessages.length, 1);
  assert.deepEqual(parentMessages[0], { msg: { type: "fugu-sim-ready" }, targetOrigin: "https://example.test" });

  const dispatchMsg = (ev) => {
    for (const fn of winListeners.get("message") || []) fn(ev);
  };

  // Evil cross-origin or wrong-source or null-origin messages must be strictly ignored!
  dispatchMsg({ origin: "https://evil.example", source: fakeParent, data: { type: "fugu-sim-attached" } });
  dispatchMsg({ origin: "null", source: fakeParent, data: { type: "fugu-sim-attached" } });
  dispatchMsg({ origin: "https://example.test", source: {}, data: { type: "fugu-sim-attached" } });
  assert.equal(appMod.appState.transport, null, "Untrusted origins/sources must not attach simulator transport");

  // Trusted parent handshake attaches live Simulator Bridge transport.
  dispatchMsg({ origin: "https://example.test", source: fakeParent, data: { type: "fugu-sim-attached" } });
  assert.ok(appMod.appState.transport && appMod.appState.transport.isConnected());
  assert.equal(appMod.appState.connectedLabel, "Simulator Bridge");

  // Verify web page draws NO LED numbers over corners or inside Reef Memory description/buttons,
  // and exposes the simulator button ONLY on the Setup Badge (#view-install) page!
  const indexHtmlSrc = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const memSectionMatch = indexHtmlSrc.match(/<section id="view-memory"[\s\S]*?<\/section>/);
  const installSectionMatch = indexHtmlSrc.match(/<section id="view-install"[\s\S]*?<\/section>/);
  assert.ok(memSectionMatch, "index.html must include #view-memory section");
  assert.ok(installSectionMatch, "index.html must include #view-install section");
  assert.doesNotMatch(memSectionMatch[0], /mem-corner-tag/, "Corner orbs must not draw numeric LED tags");
  assert.doesNotMatch(memSectionMatch[0], /\(0-3,\s*3-6,\s*6-9\)/, "Intro text must not describe LEDs with numbers");
  assert.doesNotMatch(memSectionMatch[0], />[0369]\s*-&gt;\s*[0369]</, "Swipe buttons must not label LEDs with numbers");
  assert.equal((indexHtmlSrc.match(/simulator\.html/g) || []).length, 1, "simulator.html button must appear ONLY once (on Setup page)");
  assert.match(installSectionMatch[0], /simulator\.html/, "simulator.html button must live on Setup Badge (#view-install) page");
  assert.doesNotMatch(memSectionMatch[0], /simulator\.html/, "Reef Memory game page must not include simulator button");
  assert.match(memSectionMatch[0], /Look at the badge!/, "Reef Memory stage must include prominent Look at the badge overlay");
  assert.match(memSectionMatch[0], /<span class="mem-pair-label">Bottom<\/span>/, "Swipe pairs must include Bottom label");
  assert.match(memSectionMatch[0], /<span class="mem-pair-label">Left<\/span>/, "Swipe pairs must include Left label");
  assert.match(memSectionMatch[0], /<span class="mem-pair-label">Top<\/span>/, "Swipe pairs must include Top label");

  // Cross-layer color, ordering & timing parity check across js/games.js, styles.css, index.html, and badge/fugu_badge_app.js!
  const { MEMORY_CORNER_COLORS, MEMORY_SWIPE_STEP_MS } = await import("../js/games.js");
  const stylesCssSrc = fs.readFileSync(new URL("../styles.css", import.meta.url), "utf8");
  assert.equal(MEMORY_CORNER_COLORS[9].hex, "#afee1a");
  assert.deepEqual(Array.from(MEMORY_CORNER_COLORS[9].rgb), [175, 238, 26]);
  assert.equal(MEMORY_SWIPE_STEP_MS, 1100);
  assert.match(stylesCssSrc, /\[data-corner="9"\][\s\S]*?--orb-color:\s*#afee1a[\s\S]*?--orb-rgb:\s*175,\s*238,\s*26/);
  assert.match(memSectionMatch[0], /--dot:#afee1a/);
  assert.match(BOOT_CODE, /MEM_C\s*=\s*new Uint8Array\(\[0,195,255,\s*155,85,255,\s*25,230,140,\s*175,238,26\]\)/);
  assert.match(BOOT_CODE, /MEM_SW\s*=\s*1100/);
  assert.match(BOOT_CODE, /MEM_ENV\s*=\s*\[150,\s*120,\s*410,\s*120,\s*165,\s*330\]/);
  const navMatch = indexHtmlSrc.match(/<nav class="primary-nav"[\s\S]*?<\/nav>/);
  assert.ok(navMatch, "index.html must include primary nav");
  assert.ok(
    navMatch[0].indexOf('data-route="memory"') < navMatch[0].indexOf('data-route="dont-puff"'),
    "Reef Memory must be the first game in primary navigation"
  );
  const hubCardsMatch = indexHtmlSrc.match(/<div class="grid-cards">[\s\S]*?<\/div>/);
  assert.ok(hubCardsMatch, "index.html must include Hub feature cards");
  assert.ok(
    hubCardsMatch[0].indexOf("2. Reef Memory") < hubCardsMatch[0].indexOf("3. Don't Puff!"),
    "Reef Memory must be the first game on Hub feature cards"
  );
  assert.match(indexHtmlSrc, /href="#memory"[^>]*>Play Reef Memory<\/a>/, "Hub hero CTA must point to Reef Memory");
  assert.equal(indexHtmlSrc.includes('id="view-tictactoe"'), false, "Tic Tac Toe section must be removed from index.html");

  // Verify end-of-game blocker status uses plain creature phrase ("An octopus blocked Fugu on round 5.") with no color adjectives.
  appMod.appState.memGame.round = 5;
  appMod.appState.memGame.score = 4;
  appMod.appState.memGame.status = "missed";
  appMod.appState.memGame.lastMiss = {
    creature: "octopus",
    color: { name: "Flame Orange", hex: "#ff7f11", rgb: [255, 127, 17] },
  };
  appMod.renderMemoryUi();
  const octoStatus = documentObj.getElementById("mem-status").textContent;
  assert.match(octoStatus, /^An octopus blocked Fugu on round 5\./);
  assert.doesNotMatch(octoStatus, /orange|crimson|vermilion|tangerine|coral|flame|red/i);
  assert.equal(documentObj.getElementById("mem-look-overlay").hidden, true, "Look at badge overlay must stay hidden after miss");
  appMod.appState.memGame.lastMiss.creature = "starfish";
  appMod.renderMemoryUi();
  assert.match(documentObj.getElementById("mem-status").textContent, /^A starfish blocked Fugu on round 5\./);
  appMod.appState.memGame.reset();

  // Verify Start Game shows "Look at the badge!" + "Get ready..." on tick 1 (no subtitle flash),
  // fires compact set_pose non-blocking, waits 1.5s, then sends compact non-coalescing FUGU.fx("mem_seq")!
  appMod.appState.hasFugu = true;
  const sentBefore = parentMessages.length;
  appMod.startMemoryGame();
  assert.equal(documentObj.getElementById("mem-look-overlay").hidden, false, "Look at the badge overlay must show synchronously on tick 1");
  assert.equal(documentObj.getElementById("mem-look-sub").textContent, "Get ready...", "Subtitle must show Get ready... immediately without flashing Watch the LEDs blink...");
  await new Promise((r) => setTimeout(r, 30));
  const msgsAt30ms = parentMessages.slice(sentBefore).map((m) => String(m.msg?.payload || ""));
  const setPoseMsg = msgsAt30ms.find((p) => p.includes('"op":"set_pose"'));
  assert.ok(setPoseMsg, "Connected Reef Memory must transmit set_pose immediately");
  assert.ok(setPoseMsg.length <= 120, `Compact Round 1 set_pose must stay <=120B (got ${setPoseMsg.length}B)`);
  assert.equal(msgsAt30ms.some((p) => p.includes('"mem_seq"')), false, "mem_seq must wait 1.5s after Start Game before flashing badge");
  await new Promise((r) => setTimeout(r, 1150));
  const msgsAt1180ms = parentMessages.slice(sentBefore).map((m) => String(m.msg?.payload || ""));
  assert.equal(msgsAt1180ms.some((p) => p.includes('"mem_seq"')), false, "mem_seq must still wait at 1180ms during 1.5s lead-in");
  await new Promise((r) => setTimeout(r, 450));
  const memSeqMsg = parentMessages.slice(sentBefore).map((m) => String(m.msg?.payload || "")).find((p) => p.includes('"mem_seq"'));
  assert.ok(memSeqMsg, "compact FUGU.fx('mem_seq') must fire right after 1.5s lead-in even if set_pose reply has not arrived");
  assert.ok(memSeqMsg.length <= 100, `mem_seq wire command must stay <=100B for direct single-write Serial/BLE (got ${memSeqMsg.length}B)`);
  assert.equal(documentObj.getElementById("mem-stage").dataset.phase, "watching-badge");
  assert.equal(documentObj.getElementById("mem-look-overlay").hidden, false);
  assert.equal(documentObj.getElementById("mem-look-sub").textContent, "Watch the LEDs blink...");
  appMod.cancelMemoryPlayback();

  // Verify stage tap snapping between corners and near Fugu via pointerdown/pointerup on #mem-stage.
  const stageEl = documentObj.getElementById("mem-stage");
  stageEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 480 });
  appMod.appState.memGame.reset();
  appMod.appState.memGame.sequence = [{ type: "tap", from: 9, to: 9 }];
  appMod.appState.memGame.round = 1;
  appMod.appState.memGame.status = "awaiting_input";
  await stageEl.emit("pointerdown", { pointerId: 1, pointerType: "touch", clientX: 505, clientY: 130, target: stageEl });
  await stageEl.emit("pointerup", { pointerId: 1, pointerType: "touch", clientX: 505, clientY: 130, target: stageEl });
  assert.equal(appMod.appState.memGame.status, "round_clear", "Tap near Fugu upper side must snap to top-right orb (9) and clear round");
  appMod.cancelMemoryPlayback();

  // Verify end-of-run Reef Memory score sync on navigating away and restart, and post-swipe round_clear timer >= 1100ms.
  const origTx = appMod.appState.transport;
  const memScoreRpcs = [];
  appMod.appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "ble",
    async sendLedFx() {},
    async rpc(op, params, _timeout, opts) {
      memScoreRpcs.push({ op, params: { ...params }, opts: { ...opts } });
      return { ok: true, state: { bestMemory: params.score || 0, bestMemoryHolder: params.name || "Guest", bestPearls: 0, bestHolder: "Maya" } };
    },
  };
  appMod.appState.route = "memory";
  appMod.appState.memScoreSynced = false;
  appMod.appState.memGame.reset();
  appMod.appState.memGame.sequence = [{ type: "swipe", from: 0, to: 3 }];
  appMod.appState.memGame.round = 1;
  appMod.appState.memGame.status = "awaiting_input";
  const origSetTimeout = globalThis.setTimeout;
  const scheduledRoundDelays = [];
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms >= 800 && ms <= 1500) scheduledRoundDelays.push(ms);
    return origSetTimeout(fn, ms, ...args);
  };
  try {
    appMod.handleMemoryInput({ type: "swipe", from: 0, to: 3 });
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }
  assert.ok(
    scheduledRoundDelays.some((ms) => ms >= MEMORY_SWIPE_STEP_MS),
    `Swipe round_clear must delay next round by >= ${MEMORY_SWIPE_STEP_MS}ms (got ${JSON.stringify(scheduledRoundDelays)})`
  );
  assert.equal(memScoreRpcs.length, 0, "round_clear must not emit record_score during active play");
  // Navigating away from #memory flushes score once cleanly.
  appMod.applyRoute("hub");
  await appMod.appState.scoreSyncChain;
  assert.equal(memScoreRpcs.filter((r) => r.op === "record_score").length, 1, "Leaving #memory with score > 0 must flush record_score once");
  assert.equal(memScoreRpcs[0].params.game, "memory");
  assert.equal(memScoreRpcs[0].params.score, 1);
  // Repeating flush for the same run must not duplicate RPC.
  appMod.flushMemoryScoreToBadge();
  await appMod.appState.scoreSyncChain;
  assert.equal(memScoreRpcs.filter((r) => r.op === "record_score").length, 1, "Score must never flush twice for the same run");
  appMod.appState.transport = origTx;
  appMod.cancelMemoryPlayback();

  // Verify connectPhysical triggers brief 0.2s white connect flash on established USB-C/BLE connections.
  const appSrc = fs.readFileSync(new URL("../js/app.js", import.meta.url), "utf8");
  assert.match(appSrc, /fireLedFx\("connect",\s*\{\s*duration:\s*200\s*\}\)/, "connectPhysical must trigger 200ms white connect LED flash");

  // Simulated Cold Reboot re-emits fugu-sim-attached WITHOUT triggering a destructive fugu-sim-detach back to parent!
  const detachBeforeReboot = parentMessages.filter((m) => m.msg?.type === "fugu-sim-detach").length;
  dispatchMsg({ origin: "https://example.test", source: fakeParent, data: { type: "fugu-sim-attached" } });
  const detachAfterReboot = parentMessages.filter((m) => m.msg?.type === "fugu-sim-detach").length;
  assert.equal(detachAfterReboot, detachBeforeReboot, "Cold Reboot re-attach must not emit fugu-sim-detach back to parent");
  assert.ok(appMod.appState.transport && appMod.appState.transport.isConnected());

  // connection.off on mock_badge_runtime removes only the specified listener without closing the runtime!
  const rtCheck = createMockBadgeRuntime({ bootCode: null, autoStart: false });
  t.after(() => rtCheck.destroy());
  let rxCount = 0;
  const rxFn = () => { rxCount += 1; };
  rtCheck.connection.on("data", rxFn);
  rtCheck.sandbox.print("hello");
  assert.equal(rxCount, 1);
  rtCheck.connection.off("data", rxFn);
  rtCheck.sandbox.print("world");
  assert.equal(rxCount, 1);
  assert.equal(rtCheck.connection.isOpen, true, "connection.off must be non-destructive");

  // Verify simulator.js registers toggle and postMessage listeners exactly once (never inside updateGuestCountButtons).
  const simSrc = fs.readFileSync(new URL("../js/simulator.js", import.meta.url), "utf8");
  assert.equal((simSrc.match(/window\.addEventListener\("message",\s*handleIframeMessage\)/g) || []).length, 1);
  assert.equal((simSrc.match(/\$\("btn-epd-delay"\)/g) || []).length, 1);
  assert.equal((simSrc.match(/\$\("btn-toggle-webapp"\)/g) || []).length, 2, "btn-toggle-webapp should appear once in setSplitViewOpen and once in wireControls");

  appMod.cancelMemoryPlayback();
  bridge.destroy();
  appMod.appState.memSimBridge = null;
  appMod.appState.transport = null;
});

test("Transport compact serial set_pose (<=120B), non-coalescing mem_seq, and early post-probe connect white flash", async (t) => {
  // 1. Over USB-C Serial, compact rpc("set_pose") and 64-move non-coalescing sendLedFx("mem_seq") stay <=120B (no chunk staging).
  const writes = [];
  let releaseFirstWrite;
  let blockFirstWrite = false;
  let failNextWrite = false;
  const listeners = { data: new Set(), close: new Set() };
  const fakeSerialConn = {
    isOpen: true,
    on(ev, fn) { listeners[ev]?.add(fn); },
    write(data, cb) {
      const s = String(data);
      writes.push(s);
      if (failNextWrite) {
        failNextWrite = false;
        return Promise.reject(new Error("Simulated serial write error"));
      }
      if (blockFirstWrite) {
        blockFirstWrite = false;
        return new Promise((resolve) => {
          releaseFirstWrite = () => {
            if (cb) cb();
            resolve();
          };
        });
      }
      if (cb) cb();
      return Promise.resolve();
    },
    close() { fakeSerialConn.isOpen = false; },
  };
  const tx = createBadgeTransport({
    uart: {
      connectAsync: async () => fakeSerialConn,
    },
    rpcTimeoutMs: 200,
    writeTimeoutMs: 500,
  });
  await tx.connect("serial");

  // Compact set_pose must emit a single <=120B line without staging global.__q.
  const poseP = tx.rpc("set_pose", { screen: "swim", keepLeds: 1, ifChanged: 1 }, 200, { compact: true }).catch(() => {});
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(writes.length, 1, "Compact set_pose on serial must emit exactly 1 wire write (zero serial staging)");
  assert.ok(writes[0].length <= 120, `Expected <=120B compact set_pose, got ${writes[0].length}B`);
  assert.doesNotMatch(writes[0], /global\.__q/, "Compact set_pose must not trigger serial chunk staging");
  await poseP;

  // Non-coalescing mem_seq must never be overwritten by concurrent transient cues and stays <=120B even for 64 moves.
  writes.length = 0;
  blockFirstWrite = true;
  const pTap1 = tx.sendLedFx("mem_tap", { s: "0" });
  const pTap2 = tx.sendLedFx("mem_tap", { s: "3" });
  const seq64 = "a".repeat(64);
  const pSeq = tx.sendLedFx("mem_seq", { s: seq64, seq: 99 }, { coalesce: false });
  await new Promise((r) => setTimeout(r, 10));
  releaseFirstWrite();
  await Promise.all([pTap1, pTap2, pSeq]);
  const seqWrite = writes.find((w) => w.includes('"mem_seq"'));
  assert.ok(seqWrite, "Non-coalescing mem_seq must be written even when transient cues overlap");
  assert.ok(seqWrite.length <= 120, `64-move mem_seq wire line must stay <=120B (got ${seqWrite.length}B)`);
  assert.doesNotMatch(seqWrite, /global\.__q/, "64-move mem_seq must fit in single serial write without chunk staging");
  assert.equal(
    writes.some((w) => w.includes('"s":"3"')),
    false,
    "Stale queued transient cue must be cleared before non-coalescing mem_seq so it cannot cancel mem_seq"
  );

  // Write errors on non-coalescing mem_seq must propagate to caller instead of silently returning false.
  failNextWrite = true;
  await assert.rejects(
    () => tx.sendLedFx("mem_seq", { s: "0", seq: 100 }, { coalesce: false }),
    /Simulated serial write error/
  );
  await tx.disconnect();

  // 2. syncFromBadge({ flashConnect: true }) fires 200ms connect flash right after probeBadgeStatus() confirms hasFugu,
  // BEFORE get_state resolves (and even if get_state rejects), once per connection, and NOT when flashConnect is omitted!
  setupSelfTestDom(t, { hash: "#hub" });
  const appMod = await import(`../js/app.js?earlyConnectFlash=${Date.now()}`);
  const timeline = [];
  appMod.appState.connectFlashed = false;
  appMod.appState.transport = {
    isConnected: () => true,
    isTransferBusy: () => false,
    getMode: () => "serial",
    async probeBadgeStatus() {
      timeline.push("probe");
      return { ok: true, hasFugu: true, hasBadge: true, fw: "2v29", board: "EPAPER_BADGE" };
    },
    async sendLedFx(kind, opts) {
      timeline.push(`fx:${kind}:${opts?.duration}`);
      return true;
    },
    async rpc(op) {
      timeline.push(`rpc:${op}`);
      throw new Error("Simulated get_state timeout");
    },
    async rawWrite() {},
  };
  await appMod.syncFromBadge({ flashConnect: true });
  assert.equal(timeline[0], "probe");
  assert.equal(timeline[1], "fx:connect:200", "connect flash must fire immediately after probe confirms hasFugu, before get_state");
  assert.equal(timeline[2], "rpc:get_state");

  // Re-running syncFromBadge on same connection must NOT flash white a second time.
  const fxCountBefore = timeline.filter((x) => x.startsWith("fx:connect")).length;
  await appMod.syncFromBadge({ flashConnect: true });
  assert.equal(timeline.filter((x) => x.startsWith("fx:connect")).length, fxCountBefore, "connect flash must fire at most once per connection");

  // Omitting flashConnect (e.g. simulator bridge / manual guestbook refresh) must NOT flash connect.
  appMod.appState.connectFlashed = false;
  await appMod.syncFromBadge();
  assert.equal(timeline.filter((x) => x.startsWith("fx:connect")).length, fxCountBefore, "syncFromBadge() without flashConnect must not flash connect");
  appMod.appState.transport = null;
});
