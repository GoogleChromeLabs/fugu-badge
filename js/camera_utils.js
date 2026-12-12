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
 * Pure camera classification, multi-camera preference, fallback constraint building,
 * black-frame detection, and MediaDevices error formatting helpers.
 */

export const CAMERA_STORAGE_KEY = "fugu_preferred_camera_id";

const EXTERNAL_CAM_RE = /\b(usb|external|uvc)\b|logitech|brio|c9[23]0|streamcam|elgato|cam\s*link|insta360|obsbot|anker|razer|opal|capture/i;
const INTEGRATED_CAM_RE = /integrated|built-in|builtin|facetime|internal|mipi|isp\s*camera|front\s*camera|chicony|sunplus|realtek|bison|\bov\d{4}\b/i;

export function classifyCameraDevice(label = "") {
  const s = String(label || "");
  const isExternal = EXTERNAL_CAM_RE.test(s);
  const isIntegrated = !isExternal && INTEGRATED_CAM_RE.test(s);
  return { isExternal, isIntegrated };
}

export function pickPreferredCameraDevice(devices = [], savedDeviceId = "") {
  const list = Array.isArray(devices) ? devices.filter((d) => d && d.deviceId) : [];
  if (!list.length) return null;
  if (savedDeviceId) {
    const saved = list.find((d) => d.deviceId === savedDeviceId);
    if (saved) return saved;
  }
  if (list.length >= 2) {
    const ext = list.find((d) => classifyCameraDevice(d.label).isExternal);
    if (ext) return ext;
    const hasIntegrated = list.some((d) => classifyCameraDevice(d.label).isIntegrated);
    if (hasIntegrated) {
      const nonInt = list.find((d) => !classifyCameraDevice(d.label).isIntegrated);
      if (nonInt) return nonInt;
    }
  }
  return list[0];
}

export function isFrameBlack(rgba, step = 4) {
  if (!rgba || !rgba.length) return false;
  let sumLuma = 0;
  let maxChan = 0;
  let count = 0;
  const stride = Math.max(1, step | 0) * 4;
  for (let i = 0; i + 2 < rgba.length; i += stride) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    if (r > maxChan) maxChan = r;
    if (g > maxChan) maxChan = g;
    if (b > maxChan) maxChan = b;
    sumLuma += 0.299 * r + 0.587 * g + 0.114 * b;
    count += 1;
  }
  if (!count) return false;
  return (sumLuma / count) < 3 && maxChan < 10;
}

export function buildCameraConstraintCandidates({ requestedId = "", savedDeviceId = "", userAgent = "" } = {}) {
  const explicitId = requestedId || savedDeviceId || "";
  const isMobile = /Android|iPhone|iPad|iPod/i.test(String(userAgent || ""));
  const candidates = [];
  if (explicitId) {
    candidates.push({ video: { deviceId: { exact: explicitId }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
    candidates.push({ video: { deviceId: { exact: explicitId } }, audio: false });
  }
  if (!requestedId) {
    candidates.push({
      video: isMobile
        ? { facingMode: { ideal: "user" }, width: { ideal: 720 }, height: { ideal: 720 } }
        : { width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    candidates.push({ video: true, audio: false });
  }
  return { explicitId, isMobile, candidates };
}

export function formatCameraError(err) {
  const name = err && err.name ? String(err.name) : "";
  const msg = err && err.message ? String(err.message) : String(err || "");
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return "Camera permission blocked (NotAllowedError). Allow camera access in Chrome or use Upload Photo.";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "Camera unavailable or lid/shutter closed (NotReadableError). Pick another camera below or close other apps.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "No camera detected (NotFoundError). Plug in a webcam or use Upload Photo.";
  }
  if (name === "SecurityError") {
    return "Camera blocked by page origin policy (SecurityError). Open via HTTPS or localhost.";
  }
  return `Camera unavailable${name ? ` (${name})` : ""}: ${msg || "unknown error"}. Try selecting another camera or Upload Photo.`;
}
