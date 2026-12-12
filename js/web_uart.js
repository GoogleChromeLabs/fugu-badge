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
 * First-party Web Bluetooth (Nordic UART GATT) and Web Serial transport driver
 * for Espruino ePaper Badge connections.
 */

export const NORDIC_UART_SERVICE = "6e400001-b5a3-f393-e0a9-e50e24dcca9e";
export const NORDIC_UART_TX = "6e400002-b5a3-f393-e0a9-e50e24dcca9e";
export const NORDIC_UART_RX = "6e400003-b5a3-f393-e0a9-e50e24dcca9e";

export const DEFAULT_SERIAL_BAUD = 115200;
export const SERIAL_FALLBACK_THRESHOLD = 120;
export const SERIAL_FALLBACK_CHUNK_SIZE = 48;
export const BLE_INITIAL_CHUNK_SIZE = 20;
export const BLE_MAX_CHUNK_SIZE = 512;

const DEFAULT_BLE_FILTERS = [
  { namePrefix: "Badge" },
  { namePrefix: "Espruino" },
  { namePrefix: "Puck.js" },
  { services: [NORDIC_UART_SERVICE] },
];

function createAbortError(message = "Operation aborted") {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function strToLatin1Bytes(str) {
  const s = String(str);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    out[i] = s.charCodeAt(i) & 0xff;
  }
  return out;
}

function uint8ToStr(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (arr.length === 0) return "";
  const parts = [];
  const step = 4096;
  for (let i = 0; i < arr.length; i += step) {
    const end = Math.min(arr.length, i + step);
    let chunk = "";
    for (let j = i; j < end; j++) {
      chunk += String.fromCharCode(arr[j]);
    }
    parts.push(chunk);
  }
  return parts.length === 1 ? parts[0] : parts.join("");
}

function isLocalhostHost(hostname) {
  return /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(String(hostname || ""));
}

/**
 * Creates a stateless Web Bluetooth & Web Serial Nordic UART driver with
 * injectable browser globals for Node testing.
 */
export function createWebUartDriver(env = {}) {
  const baudRate =
    typeof env.baudRate === "number" && env.baudRate > 0 ? env.baudRate : DEFAULT_SERIAL_BAUD;
  const serialYieldMs =
    typeof env.serialYieldMs === "number" && env.serialYieldMs >= 0 ? env.serialYieldMs : 2;
  const abortTeardownGraceMs =
    typeof env.abortTeardownGraceMs === "number" && env.abortTeardownGraceMs >= 0
      ? env.abortTeardownGraceMs
      : 50;

  const getGlobal = () => (typeof globalThis !== "undefined" ? globalThis : {});
  const getNav = () => ("navigator" in env ? env.navigator : getGlobal().navigator);
  const getDoc = () => ("document" in env ? env.document : getGlobal().document);
  const getWin = () => ("window" in env ? env.window : getGlobal().window);
  const getLoc = () => {
    if ("location" in env) return env.location;
    const win = getWin();
    if (win && win.location) return win.location;
    return getGlobal().location;
  };
  const getSetTimeout = () => ("setTimeout" in env ? env.setTimeout : getGlobal().setTimeout);
  const getClearTimeout = () => ("clearTimeout" in env ? env.clearTimeout : getGlobal().clearTimeout);
  const getMessageChannel = () =>
    "MessageChannel" in env ? env.MessageChannel : getGlobal().MessageChannel;

  function assertSecureContext(apiLabel) {
    const win = getWin();
    if (win && typeof win.isSecureContext === "boolean") {
      if (!win.isSecureContext) {
        throw new Error(`${apiLabel} requires HTTPS or localhost.`);
      }
      return;
    }
    const loc = getLoc();
    if (loc && typeof loc.protocol === "string" && loc.protocol) {
      if (loc.protocol !== "https:" && !isLocalhostHost(loc.hostname)) {
        throw new Error(`${apiLabel} requires HTTPS or localhost.`);
      }
    }
  }

  function resolveMode(opts, driverPorts) {
    if (opts && (opts.mode === "ble" || opts.mode === "serial")) {
      return opts.mode;
    }
    if (opts && opts.serialPort) return "serial";
    if (Array.isArray(driverPorts) && driverPorts.length > 0) {
      const first = String(driverPorts[0] || "").toLowerCase();
      if (first.includes("serial")) return "serial";
      if (first.includes("bluetooth") || first.includes("ble")) return "ble";
    }
    return "ble";
  }

  async function connectBle(opts = {}) {
    const { beforeOpen, signal } = opts;
    if (signal && signal.aborted) {
      throw createAbortError("Bluetooth connection cancelled");
    }
    assertSecureContext("Web Bluetooth");
    const nav = getNav();
    if (!nav || !nav.bluetooth || typeof nav.bluetooth.requestDevice !== "function") {
      throw new Error(
        "Web Bluetooth is not available in this browser. Use Chrome on desktop or Android, or Bluefy on iOS."
      );
    }

    const device = await nav.bluetooth.requestDevice({
      filters: DEFAULT_BLE_FILTERS,
      optionalServices: [NORDIC_UART_SERVICE],
    });
    if (signal && signal.aborted) {
      throw createAbortError("Bluetooth connection cancelled");
    }
    if (typeof beforeOpen === "function") {
      await beforeOpen(device);
    }
    if (signal && signal.aborted) {
      throw createAbortError("Bluetooth connection cancelled");
    }

    const listeners = { data: new Set(), close: new Set() };
    let closed = false;
    let closeEmitted = false;
    let activeServer = null;
    let rxChar = null;
    let txChar = null;
    let onGattDisconnected = null;
    let onRxValue = null;
    let chunkSize = BLE_INITIAL_CHUNK_SIZE;
    let txChain = Promise.resolve();

    function emit(ev, payload) {
      const set = listeners[ev];
      if (!set) return;
      for (const fn of Array.from(set)) {
        fn(payload);
      }
    }

    function detachBleResources() {
      const rx = rxChar;
      const rxFn = onRxValue;
      rxChar = null;
      onRxValue = null;
      if (rx && rxFn && typeof rx.removeEventListener === "function") {
        try {
          rx.removeEventListener("characteristicvaluechanged", rxFn);
        } catch {
          // Ignore listener cleanup errors.
        }
      }
      const gattFn = onGattDisconnected;
      onGattDisconnected = null;
      if (device && gattFn && typeof device.removeEventListener === "function") {
        try {
          device.removeEventListener("gattserverdisconnected", gattFn);
        } catch {
          // Ignore listener cleanup errors.
        }
      }
      txChar = null;
      const srv = activeServer;
      activeServer = null;
      if (srv && typeof srv.disconnect === "function") {
        try {
          srv.disconnect();
        } catch {
          // Ignore GATT disconnect errors.
        }
      }
    }

    async function close() {
      closed = true;
      detachBleResources();
      if (!closeEmitted) {
        closeEmitted = true;
        emit("close");
      }
    }

    const onHandshakeAbort = () => {
      closed = true;
      detachBleResources();
    };
    if (signal) {
      signal.addEventListener("abort", onHandshakeAbort, { once: true });
    }

    try {
      const server = await device.gatt.connect();
      activeServer = server;
      if (closed || (signal && signal.aborted)) {
        detachBleResources();
        throw createAbortError("Bluetooth connection cancelled");
      }

      onGattDisconnected = () => {
        if (activeServer === server) {
          close();
        }
      };
      if (typeof device.addEventListener === "function") {
        device.addEventListener("gattserverdisconnected", onGattDisconnected);
      }

      const service = await server.getPrimaryService(NORDIC_UART_SERVICE);
      if (closed || (signal && signal.aborted)) {
        detachBleResources();
        throw createAbortError("Bluetooth connection cancelled");
      }

      rxChar = await service.getCharacteristic(NORDIC_UART_RX);
      if (closed || (signal && signal.aborted)) {
        detachBleResources();
        throw createAbortError("Bluetooth connection cancelled");
      }

      onRxValue = (ev) => {
        if (closed) return;
        const dv = ev && ev.target ? ev.target.value : null;
        if (!dv || typeof dv.byteLength !== "number" || dv.byteLength <= 0) return;
        const view = new Uint8Array(dv.buffer, dv.byteOffset || 0, dv.byteLength);
        if (view.byteLength > chunkSize) {
          chunkSize = Math.min(BLE_MAX_CHUNK_SIZE, view.byteLength);
        }
        emit("data", uint8ToStr(view));
      };
      if (typeof rxChar.addEventListener === "function") {
        rxChar.addEventListener("characteristicvaluechanged", onRxValue);
      }
      await rxChar.startNotifications();
      if (closed || (signal && signal.aborted)) {
        detachBleResources();
        throw createAbortError("Bluetooth connection cancelled");
      }

      txChar = await service.getCharacteristic(NORDIC_UART_TX);
      if (closed || (signal && signal.aborted)) {
        detachBleResources();
        throw createAbortError("Bluetooth connection cancelled");
      }
    } catch (err) {
      closed = true;
      detachBleResources();
      throw err;
    } finally {
      if (signal) {
        signal.removeEventListener("abort", onHandshakeAbort);
      }
    }

    function sendBleChunk(bytes, writeSignal) {
      if (closed || !txChar) {
        return {
          promise: Promise.reject(new Error("Connection closed")),
          hwDone: Promise.resolve(),
        };
      }
      if (writeSignal && writeSignal.aborted) {
        return {
          promise: Promise.reject(createAbortError("Write aborted")),
          hwDone: Promise.resolve(),
        };
      }
      const rawPromise = Promise.resolve().then(() => {
        if (closed || !txChar) throw new Error("Connection closed");
        if (typeof txChar.writeValueWithResponse === "function") {
          return txChar.writeValueWithResponse(bytes);
        }
        return txChar.writeValue(bytes);
      });
      if (!writeSignal) {
        return {
          promise: rawPromise,
          hwDone: rawPromise.then(() => {}, () => {}),
        };
      }

      const setTimeoutFn = getSetTimeout();
      const clearTimeoutFn = getClearTimeout();
      let resolveHw;
      const hwDone = new Promise((r) => {
        resolveHw = r;
      });
      let hwSettled = false;
      const finishHw = () => {
        if (hwSettled) return;
        hwSettled = true;
        resolveHw();
      };
      const promise = new Promise((resolve, reject) => {
        let settled = false;
        let graceTimer = null;
        const cleanup = () => {
          writeSignal.removeEventListener("abort", onAbort);
          if (graceTimer !== null) {
            clearTimeoutFn(graceTimer);
            graceTimer = null;
          }
        };
        const onAbort = () => {
          if (settled) return;
          settled = true;
          reject(createAbortError("Write aborted"));
          // If the underlying GATT write does not settle promptly, tear down the wedged link.
          graceTimer = setTimeoutFn(() => {
            graceTimer = null;
            if (!closed) close();
            finishHw();
          }, abortTeardownGraceMs);
          if (graceTimer && typeof graceTimer.unref === "function") graceTimer.unref();
        };
        rawPromise.then(
          (val) => {
            cleanup();
            if (!settled) {
              settled = true;
              resolve(val);
            }
            finishHw();
          },
          (err) => {
            cleanup();
            if (!settled) {
              settled = true;
              reject(err);
            }
            finishHw();
          }
        );
        if (writeSignal.aborted) {
          onAbort();
          return;
        }
        writeSignal.addEventListener("abort", onAbort, { once: true });
      });
      return { promise, hwDone };
    }

    function write(str, { signal: writeSignal } = {}) {
      if (closed) return Promise.reject(new Error("Connection closed"));
      if (writeSignal && writeSignal.aborted) {
        return Promise.reject(createAbortError("Write aborted"));
      }
      const payload = strToLatin1Bytes(str);
      let resolveCaller;
      let rejectCaller;
      let callerSettled = false;
      const callerPromise = new Promise((resolve, reject) => {
        resolveCaller = resolve;
        rejectCaller = reject;
      });
      const finishCallerOk = () => {
        if (callerSettled) return;
        callerSettled = true;
        if (writeSignal) writeSignal.removeEventListener("abort", onQueueAbort);
        resolveCaller();
      };
      const finishCallerErr = (err) => {
        if (callerSettled) return;
        callerSettled = true;
        if (writeSignal) writeSignal.removeEventListener("abort", onQueueAbort);
        rejectCaller(err);
      };
      const onQueueAbort = () => {
        finishCallerErr(createAbortError("Write aborted"));
      };
      if (writeSignal) {
        writeSignal.addEventListener("abort", onQueueAbort, { once: true });
      }
      const run = async () => {
        try {
          if (closed) throw new Error("Connection closed");
          if (writeSignal && writeSignal.aborted) {
            throw createAbortError("Write aborted");
          }
          for (let off = 0; off < payload.length; ) {
            if (closed) throw new Error("Connection closed");
            if (writeSignal && writeSignal.aborted) {
              if (off > 0 && !closed) close();
              throw createAbortError("Write aborted");
            }
            const step = Math.max(1, Math.min(BLE_MAX_CHUNK_SIZE, chunkSize));
            const sub = payload.subarray(off, Math.min(off + step, payload.length));
            const { promise, hwDone } = sendBleChunk(sub, writeSignal);
            try {
              await promise;
            } catch (err) {
              finishCallerErr(err);
              await hwDone;
              if ((off > 0 || off + sub.length < payload.length) && !closed) {
                close();
              }
              return;
            }
            await hwDone;
            off += sub.length;
          }
          finishCallerOk();
        } catch (err) {
          finishCallerErr(err);
        }
      };
      txChain = txChain.then(run, run);
      return callerPromise;
    }

    return {
      supportsAbort: true,
      get chunkSize() {
        return chunkSize;
      },
      on(ev, fn) {
        if (listeners[ev] && typeof fn === "function") listeners[ev].add(fn);
      },
      off(ev, fn) {
        if (listeners[ev]) listeners[ev].delete(fn);
      },
      write,
      close,
    };
  }

  async function connectSerial(opts = {}) {
    const { beforeOpen, serialPort, signal } = opts;
    if (signal && signal.aborted) {
      throw createAbortError("Serial connection cancelled");
    }
    const nav = getNav();
    if (!serialPort) {
      assertSecureContext("Web Serial");
      if (!nav || !nav.serial || typeof nav.serial.requestPort !== "function") {
        throw new Error(
          "Web Serial is not available in this browser. Use desktop Chrome or Edge over HTTPS or localhost."
        );
      }
    }

    const port = serialPort || (await nav.serial.requestPort());
    if (signal && signal.aborted) {
      throw createAbortError("Serial connection cancelled");
    }
    if (typeof beforeOpen === "function") {
      await beforeOpen(port);
    }
    if (signal && signal.aborted) {
      throw createAbortError("Serial connection cancelled");
    }

    const listeners = { data: new Set(), close: new Set() };
    let closed = false;
    let closeEmitted = false;
    let closePromise = null;
    let openedPort = null;
    let reader = null;
    let activeWriter = null;
    let readLoopPromise = null;
    let yieldTimer = null;
    let yieldCancel = null;
    let yieldChannel = null;
    let txChain = Promise.resolve();

    function emit(ev, payload) {
      const set = listeners[ev];
      if (!set) return;
      for (const fn of Array.from(set)) {
        fn(payload);
      }
    }

    function cleanupYieldResources() {
      const clearTimeoutFn = getClearTimeout();
      if (yieldTimer !== null) {
        clearTimeoutFn(yieldTimer);
        yieldTimer = null;
      }
      if (yieldCancel) {
        const cancel = yieldCancel;
        yieldCancel = null;
        try {
          cancel();
        } catch {
          // Ignore yield cancellation errors.
        }
      }
      if (yieldChannel) {
        const ch = yieldChannel;
        yieldChannel = null;
        try {
          if (ch.port1) {
            ch.port1.onmessage = null;
            if (typeof ch.port1.close === "function") ch.port1.close();
          }
          if (ch.port2 && typeof ch.port2.close === "function") ch.port2.close();
        } catch {
          // Ignore MessageChannel cleanup errors.
        }
      }
    }

    function close() {
      if (closePromise) return closePromise;
      closed = true;
      closePromise = (async () => {
        cleanupYieldResources();
        if (activeWriter) {
          const w = activeWriter;
          activeWriter = null;
          try {
            if (typeof w.abort === "function") await w.abort();
          } catch {
            // Ignore writer abort errors.
          }
          try {
            if (typeof w.releaseLock === "function") w.releaseLock();
          } catch {
            // Ignore lock release errors.
          }
        }
        if (reader) {
          const r = reader;
          try {
            if (typeof r.cancel === "function") await r.cancel();
          } catch {
            // Ignore reader cancel errors.
          }
        }
        if (readLoopPromise) {
          const loop = readLoopPromise;
          readLoopPromise = null;
          try {
            await loop;
          } catch {
            // Ignore readLoop termination errors.
          }
        }
        if (openedPort) {
          const p = openedPort;
          openedPort = null;
          try {
            await p.close();
          } catch {
            // Ignore port.close() errors.
          }
        }
        if (!closeEmitted) {
          closeEmitted = true;
          emit("close");
        }
      })();
      return closePromise;
    }

    const onHandshakeAbort = () => {
      closed = true;
    };
    if (signal) {
      signal.addEventListener("abort", onHandshakeAbort, { once: true });
    }

    try {
      await port.open({ baudRate });
      if (closed || (signal && signal.aborted)) {
        try {
          await port.close();
        } catch {
          // Ignore delayed-open close errors.
        }
        closed = true;
        throw createAbortError("Serial connection cancelled");
      }
      openedPort = port;
    } finally {
      if (signal) {
        signal.removeEventListener("abort", onHandshakeAbort);
      }
    }

    readLoopPromise = (async () => {
      if (!openedPort || !openedPort.readable) return;
      try {
        const r = openedPort.readable.getReader();
        reader = r;
        try {
          while (!closed) {
            const { value, done } = await r.read();
            if (value && value.byteLength > 0) {
              const view = value instanceof Uint8Array ? value : new Uint8Array(value);
              emit("data", uint8ToStr(view));
            }
            if (done) break;
          }
        } finally {
          if (reader === r) reader = null;
          try {
            r.releaseLock();
          } catch {
            // Ignore reader unlock errors.
          }
        }
      } catch {
        // Stream error (e.g. cable unplugged).
      } finally {
        if (!closed) {
          close();
        }
      }
    })();

    function yieldBetweenSerialChunks(writeSignal) {
      if (closed) return Promise.reject(new Error("Connection closed"));
      if (writeSignal && writeSignal.aborted) {
        return Promise.reject(createAbortError("Write aborted"));
      }
      const doc = getDoc();
      const MessageChannelCtor = getMessageChannel();
      const setTimeoutFn = getSetTimeout();
      const clearTimeoutFn = getClearTimeout();
      const hidden = Boolean(doc && doc.hidden);

      return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (err) => {
          if (settled) return;
          settled = true;
          yieldCancel = null;
          if (writeSignal) writeSignal.removeEventListener("abort", onAbort);
          if (err) reject(err);
          else resolve();
        };
        const onAbort = () => {
          if (yieldTimer !== null) {
            clearTimeoutFn(yieldTimer);
            yieldTimer = null;
          }
          if (yieldChannel && yieldChannel.port1) {
            yieldChannel.port1.onmessage = null;
          }
          finish(createAbortError("Write aborted"));
        };
        yieldCancel = () => {
          if (yieldChannel && yieldChannel.port1) {
            yieldChannel.port1.onmessage = null;
          }
          finish(new Error("Connection closed"));
        };
        if (writeSignal) {
          writeSignal.addEventListener("abort", onAbort, { once: true });
        }

        if (hidden && typeof MessageChannelCtor === "function") {
          if (!yieldChannel) {
            yieldChannel = new MessageChannelCtor();
          }
          yieldChannel.port1.onmessage = () => {
            if (yieldChannel && yieldChannel.port1) {
              yieldChannel.port1.onmessage = null;
            }
            finish(closed ? new Error("Connection closed") : null);
          };
          yieldChannel.port2.postMessage(0);
        } else {
          yieldTimer = setTimeoutFn(() => {
            yieldTimer = null;
            finish(closed ? new Error("Connection closed") : null);
          }, serialYieldMs);
        }
      });
    }

    function sendSerialSubChunk(bytes, writeSignal) {
      if (closed || !openedPort || !openedPort.writable) {
        return {
          promise: Promise.reject(new Error("Connection closed")),
          hwDone: Promise.resolve(),
        };
      }
      if (writeSignal && writeSignal.aborted) {
        return {
          promise: Promise.reject(createAbortError("Write aborted")),
          hwDone: Promise.resolve(),
        };
      }
      let w;
      try {
        w = openedPort.writable.getWriter();
      } catch (err) {
        return {
          promise: Promise.reject(err),
          hwDone: Promise.resolve(),
        };
      }
      activeWriter = w;
      let writerReleased = false;
      const releaseWriter = () => {
        if (writerReleased) return;
        writerReleased = true;
        if (activeWriter === w) activeWriter = null;
        try {
          if (typeof w.releaseLock === "function") w.releaseLock();
        } catch {
          // Ignore lock release errors.
        }
      };
      let rawWriteP;
      try {
        rawWriteP = Promise.resolve(w.write(bytes));
      } catch (err) {
        releaseWriter();
        return {
          promise: Promise.reject(err),
          hwDone: Promise.resolve(),
        };
      }

      const setTimeoutFn = getSetTimeout();
      const clearTimeoutFn = getClearTimeout();
      let resolveHw;
      const hwDone = new Promise((r) => {
        resolveHw = r;
      });
      let hwSettled = false;
      const finishHw = () => {
        if (hwSettled) return;
        hwSettled = true;
        resolveHw();
      };

      const promise = new Promise((resolve, reject) => {
        let settled = false;
        let aborted = false;
        let graceTimer = null;
        let abortP = Promise.resolve();
        const cleanup = () => {
          if (writeSignal) writeSignal.removeEventListener("abort", onAbort);
          if (graceTimer !== null) {
            clearTimeoutFn(graceTimer);
            graceTimer = null;
          }
        };
        const finalizeAfterAbort = () => {
          cleanup();
          releaseWriter();
          if (!closed) close();
          finishHw();
        };
        const onAbort = () => {
          if (settled) return;
          settled = true;
          aborted = true;
          reject(createAbortError("Write aborted"));
          try {
            if (typeof w.abort === "function") {
              abortP = Promise.resolve(w.abort()).catch(() => {});
            }
          } catch {
            // Ignore abort errors.
          }
          graceTimer = setTimeoutFn(() => {
            graceTimer = null;
            finalizeAfterAbort();
          }, abortTeardownGraceMs);
          if (graceTimer && typeof graceTimer.unref === "function") graceTimer.unref();
          Promise.allSettled([rawWriteP, abortP]).then(() => {
            if (aborted) finalizeAfterAbort();
          });
        };
        if (writeSignal) {
          writeSignal.addEventListener("abort", onAbort, { once: true });
        }
        rawWriteP.then(
          () => {
            if (aborted) return;
            cleanup();
            releaseWriter();
            if (!settled) {
              settled = true;
              if (closed) reject(new Error("Connection closed"));
              else resolve();
            }
            finishHw();
          },
          (err) => {
            if (aborted) return;
            cleanup();
            releaseWriter();
            if (!settled) {
              settled = true;
              reject(err);
            }
            finishHw();
          }
        );
      });
      return { promise, hwDone };
    }

    function write(str, { signal: writeSignal } = {}) {
      if (closed) return Promise.reject(new Error("Connection closed"));
      if (writeSignal && writeSignal.aborted) {
        return Promise.reject(createAbortError("Write aborted"));
      }
      const payload = strToLatin1Bytes(str);
      let resolveCaller;
      let rejectCaller;
      let callerSettled = false;
      const callerPromise = new Promise((resolve, reject) => {
        resolveCaller = resolve;
        rejectCaller = reject;
      });
      const finishCallerOk = () => {
        if (callerSettled) return;
        callerSettled = true;
        if (writeSignal) writeSignal.removeEventListener("abort", onQueueAbort);
        resolveCaller();
      };
      const finishCallerErr = (err) => {
        if (callerSettled) return;
        callerSettled = true;
        if (writeSignal) writeSignal.removeEventListener("abort", onQueueAbort);
        rejectCaller(err);
      };
      const onQueueAbort = () => {
        finishCallerErr(createAbortError("Write aborted"));
      };
      if (writeSignal) {
        writeSignal.addEventListener("abort", onQueueAbort, { once: true });
      }
      const run = async () => {
        try {
          if (closed) throw new Error("Connection closed");
          if (writeSignal && writeSignal.aborted) {
            throw createAbortError("Write aborted");
          }
          if (payload.length <= SERIAL_FALLBACK_THRESHOLD) {
            const { promise, hwDone } = sendSerialSubChunk(payload, writeSignal);
            try {
              await promise;
            } catch (err) {
              finishCallerErr(err);
              await hwDone;
              return;
            }
            await hwDone;
            finishCallerOk();
            return;
          }
          for (let off = 0; off < payload.length; off += SERIAL_FALLBACK_CHUNK_SIZE) {
            if (closed) throw new Error("Connection closed");
            if (writeSignal && writeSignal.aborted) {
              if (off > 0 && !closed) close();
              throw createAbortError("Write aborted");
            }
            const end = Math.min(off + SERIAL_FALLBACK_CHUNK_SIZE, payload.length);
            const { promise, hwDone } = sendSerialSubChunk(payload.subarray(off, end), writeSignal);
            try {
              await promise;
            } catch (err) {
              finishCallerErr(err);
              await hwDone;
              if (off > 0 && !closed) close();
              return;
            }
            await hwDone;
            if (end < payload.length) {
              try {
                await yieldBetweenSerialChunks(writeSignal);
              } catch (err) {
                if (!closed) close();
                throw err;
              }
            }
          }
          finishCallerOk();
        } catch (err) {
          finishCallerErr(err);
        }
      };
      txChain = txChain.then(run, run);
      return callerPromise;
    }

    return {
      supportsAbort: true,
      chunkSize: SERIAL_FALLBACK_CHUNK_SIZE,
      on(ev, fn) {
        if (listeners[ev] && typeof fn === "function") listeners[ev].add(fn);
      },
      off(ev, fn) {
        if (listeners[ev]) listeners[ev].delete(fn);
      },
      write,
      close,
    };
  }

  const driver = {
    ports: ["Web Bluetooth", "Web Serial"],
    connectAsync(opts = {}) {
      const mode = resolveMode(opts, driver.ports);
      return mode === "serial" ? connectSerial(opts) : connectBle(opts);
    },
  };
  return driver;
}
