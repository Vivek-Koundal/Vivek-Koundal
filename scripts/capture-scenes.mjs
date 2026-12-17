#!/usr/bin/env node
/**
 * Deterministic WebGL / HTML5 Canvas -> High-FPS Animated WebP exporter.
 *
 * Uses built-in Node.js CDP over WebSocket + native Chromium WebP frame
 * encoding + a zero-dependency RIFF/WEBP animated muxer (VP8X + ANIM + ANMF).
 *
 * Usage:
 *   node scripts/capture-scenes.mjs
 *   node scripts/capture-scenes.mjs --fps 30
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SCENES_DIR = path.join(ROOT, "scenes");
const ASSETS_DIR = path.join(ROOT, "assets");

const args = process.argv.slice(2);
const fpsArgIdx = args.indexOf("--fps");
const FPS = fpsArgIdx !== -1 ? Number(args[fpsArgIdx + 1]) || 24 : 24;

function findBrowserExecutable() {
  const candidates = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);

  const localAppData = process.env.LOCALAPPDATA || "";
  const msPlaywrightDir = path.join(localAppData, "ms-playwright");
  if (fs.existsSync(msPlaywrightDir)) {
    for (const entry of fs.readdirSync(msPlaywrightDir)) {
      if (entry.startsWith("chromium-")) {
        candidates.push(path.join(msPlaywrightDir, entry, "chrome-win64", "chrome.exe"));
        candidates.push(path.join(msPlaywrightDir, entry, "chrome-win", "chrome.exe"));
        candidates.push(path.join(msPlaywrightDir, entry, "chrome-linux", "chrome"));
      }
    }
  }

  const homeCache = path.join(os.homedir(), ".cache", "ms-playwright");
  if (fs.existsSync(homeCache)) {
    for (const entry of fs.readdirSync(homeCache)) {
      if (entry.startsWith("chromium-")) {
        candidates.push(path.join(homeCache, entry, "chrome-linux", "chrome"));
        candidates.push(path.join(homeCache, entry, "chrome-linux64", "chrome"));
      }
    }
  }

  candidates.push(
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser"
  );

  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  throw new Error("Could not locate Chrome/Chromium executable. Set CHROME_PATH env var.");
}

/**
 * Extract bitstream chunks (ALPH, VP8 , VP8L) from a single-frame RIFF WEBP buffer.
 */
function extractWebPBitstreamChunks(buf) {
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WEBP") {
    throw new Error("Invalid single-frame WebP buffer");
  }
  const chunks = [];
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const fourcc = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const paddedSize = size + (size % 2);
    const fullChunk = buf.subarray(offset, offset + 8 + paddedSize);
    if (fourcc === "ALPH" || fourcc === "VP8 " || fourcc === "VP8L") {
      chunks.push({ fourcc, data: fullChunk });
    }
    offset += 8 + paddedSize;
  }
  return chunks;
}

function writeUInt24LE(buf, value, offset) {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >> 8) & 0xff;
  buf[offset + 2] = (value >> 16) & 0xff;
}

function makeChunk(fourcc, payload) {
  const pad = payload.length % 2;
  const out = Buffer.alloc(8 + payload.length + pad);
  out.write(fourcc, 0, 4, "ascii");
  out.writeUInt32LE(payload.length, 4);
  payload.copy(out, 8);
  return out;
}

/**
 * Muxes single-frame WebP buffers into a standard animated RIFF/WEBP file.
 */
function muxAnimatedWebP(frameBuffers, width, height, frameDurationMs) {
  let hasAlpha = false;
  const parsedFrames = frameBuffers.map((buf) => {
    const chunks = extractWebPBitstreamChunks(buf);
    if (chunks.some((c) => c.fourcc === "ALPH")) hasAlpha = true;
    return chunks;
  });

  // VP8X chunk: Animation flag (bit 1 = 0x02) + optional Alpha flag (bit 4 = 0x10)
  const vp8xPayload = Buffer.alloc(10);
  vp8xPayload[0] = 0x02 | (hasAlpha ? 0x10 : 0x00);
  writeUInt24LE(vp8xPayload, width - 1, 4);
  writeUInt24LE(vp8xPayload, height - 1, 7);
  const vp8xChunk = makeChunk("VP8X", vp8xPayload);

  // ANIM chunk: 4-byte BGRA background (0) + 2-byte loopCount (0 = infinite)
  const animPayload = Buffer.alloc(6);
  animPayload.writeUInt32LE(0x00000000, 0);
  animPayload.writeUInt16LE(0, 4);
  const animChunk = makeChunk("ANIM", animPayload);

  const anmfChunks = parsedFrames.map((chunks) => {
    const header = Buffer.alloc(16);
    writeUInt24LE(header, 0, 0); // X / 2
    writeUInt24LE(header, 0, 3); // Y / 2
    writeUInt24LE(header, width - 1, 6);
    writeUInt24LE(header, height - 1, 9);
    writeUInt24LE(header, frameDurationMs, 12);
    header[15] = 0x02; // Do not blend, dispose to background
    const payload = Buffer.concat([header, ...chunks.map((c) => c.data)]);
    return makeChunk("ANMF", payload);
  });

  const body = Buffer.concat([Buffer.from("WEBP", "ascii"), vp8xChunk, animChunk, ...anmfChunks]);
  const riffHeader = Buffer.alloc(8);
  riffHeader.write("RIFF", 0, 4, "ascii");
  riffHeader.writeUInt32LE(body.length, 4);
  return Buffer.concat([riffHeader, body]);
}

class CDPClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve);
      this.ws.addEventListener("error", reject);
    });
    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    });
  }

  async send(method, params = {}) {
    await this.ready;
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    this.ws.close();
  }
}

async function waitForDevTools(port, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const targets = await res.json();
        const page = targets.find((t) => t.type === "page");
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch {
      // Retry until browser binds debugging port
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("Timed out waiting for headless Chromium DevTools endpoint.");
}

async function captureScene({ htmlFile, outputBase, width, height, fps }) {
  const browserPath = findBrowserExecutable();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cdp-scene-"));
  const port = 9333 + Math.floor(Math.random() * 500);

  console.log(`Launching headless Chromium: ${browserPath}`);
  const browser = spawn(
    browserPath,
    [
      "--headless=new",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      `--window-size=${width},${height}`,
      "--enable-webgl",
      "--ignore-gpu-blocklist",
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--hide-scrollbars",
      "--disable-background-timer-throttling",
      "--no-sandbox",
      "about:blank"
    ],
    { stdio: "ignore" }
  );

  try {
    const wsUrl = await waitForDevTools(port);
    const cdp = new CDPClient(wsUrl);

    await cdp.send("Page.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false
    });

    const sceneUrl = pathToFileURL(htmlFile).href;
    await cdp.send("Page.navigate", { url: sceneUrl });
    await new Promise((r) => setTimeout(r, 600));

    const loopEval = await cdp.send("Runtime.evaluate", {
      expression: "window.__LOOP_SECONDS || 4.0",
      returnByValue: true
    });
    const loopSeconds = Number(loopEval.result.value) || 4.0;
    const totalFrames = Math.round(loopSeconds * fps);
    const frameDurationMs = Math.round(1000 / fps);

    console.log(
      `Capturing ${totalFrames} deterministic WebP frames (${loopSeconds}s @ ${fps}fps) for ${path.basename(htmlFile)}...`
    );

    const frameBuffers = [];
    for (let i = 0; i < totalFrames; i++) {
      const tNorm = i / totalFrames;
      const res = await cdp.send("Runtime.evaluate", {
        expression: `window.__captureFrameWebPBase64(${tNorm}, 0.74)`,
        returnByValue: true
      });
      frameBuffers.push(Buffer.from(res.result.value, "base64"));
      if (i === 0 || (i + 1) % 20 === 0 || i + 1 === totalFrames) {
        console.log(`  Captured ${i + 1}/${totalFrames} frames`);
      }
    }

    cdp.close();

    fs.mkdirSync(ASSETS_DIR, { recursive: true });
    const webpOut = path.join(ASSETS_DIR, `${outputBase}.webp`);
    const animatedWebP = muxAnimatedWebP(frameBuffers, width, height, frameDurationMs);
    fs.writeFileSync(webpOut, animatedWebP);

    const webpSizeKb = (animatedWebP.length / 1024).toFixed(1);
    console.log(`Created ${webpOut} (${webpSizeKb} KB, ${totalFrames} frames @ ${fps}fps)`);
  } finally {
    browser.kill();
    await new Promise((r) => setTimeout(r, 400));
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Ignore locked Chromium profile artifacts on Windows
    }
  }
}

await captureScene({
  htmlFile: path.join(SCENES_DIR, "hero.html"),
  outputBase: "hero-3d",
  width: 1280,
  height: 420,
  fps: FPS
});
