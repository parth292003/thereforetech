#!/usr/bin/env node
// Review recordings: drives headless Chrome through a list of steps and writes an MP4 (needs ffmpeg).
// usage: node scripts/render/record.mjs <w> <h> <mobile 0|1> <out.mp4> <steps.json>
// steps: [{"wait":ms} | {"scrollTo":y|"#selector", "offset":px, "over":ms} | {"click":"selector"} | {"hover":"selector"} | {"eval":"js"}]
// Needs: npm run build && node scripts/serve.mjs 8765
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const [W, H, MOB, OUT, STEPS] = process.argv.slice(2);
const steps = JSON.parse(fs.readFileSync(STEPS, "utf8"));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rec-")), FPS = 30;
const port = 9200 + Math.floor(Math.random() * 600);
const chrome = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", ["--headless=new", "--use-angle=metal", "--enable-gpu-rasterization", "--ignore-gpu-blocklist", `--remote-debugging-port=${port}`, `--user-data-dir=${tmp}/p`, "--hide-scrollbars", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); let target;
for (let i = 0; i < 50 && !target; i++) { await sleep(200); try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page"); } catch {} }
const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((r) => ws.addEventListener("open", r));
let id = 0; const pend = new Map(), errors = [], frames = [];
ws.addEventListener("message", (m) => { const d = JSON.parse(m.data);
  if (d.method === "Page.screencastFrame") { frames.push({ t: d.params.metadata.timestamp, data: d.params.data }); send("Page.screencastFrameAck", { sessionId: d.params.sessionId }); }
  if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails.exception?.description);
  if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } });
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (e) => (await send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value;
const mob = MOB === "1";
await send("Runtime.enable"); await send("Page.enable");
await send("Emulation.setDeviceMetricsOverride", { width: +W, height: +H, deviceScaleFactor: mob ? 2 : 1, mobile: mob });
if (mob) await send("Emulation.setTouchEmulationEnabled", { enabled: true });
await send("Page.startScreencast", { format: "jpeg", quality: 85, maxWidth: +W * (mob ? 2 : 1), maxHeight: +H * (mob ? 2 : 1), everyNthFrame: 1 });
await send("Page.navigate", { url: "http://localhost:8765/" });
const center = async (sel) => ev(`(()=>{const r=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]})()`);
for (const s of steps) {
  if (s.wait) await sleep(s.wait);
  if (s.scrollTo !== undefined) {
    const to = typeof s.scrollTo === "number" ? s.scrollTo : await ev(`document.querySelector(${JSON.stringify(s.scrollTo)}).getBoundingClientRect().top+scrollY`);
    const y = to + (s.offset || 0), from = await ev("scrollY"), n = Math.max(1, Math.round((s.over || 0) / 33));
    for (let i = 1; i <= n; i++) { const k = i / n, e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2; await ev(`scrollTo(0, ${from + (y - from) * e})`); await sleep(33); }
  }
  if (s.hover) { const [x, y] = await center(s.hover); await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }); }
  if (s.click) { const [x, y] = await center(s.click);
    if (mob) { await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }); await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); }
    else { for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }); } }
  if (s.eval) await ev(s.eval);
}
await sleep(300); await send("Page.stopScreencast");
// write frames at a fixed rate, repeating each until the next one arrives
const t0 = frames[0].t, total = frames[frames.length - 1].t - t0; let k = 0, n = 0;
for (let t = 0; t <= total; t += 1 / FPS) { while (k + 1 < frames.length && frames[k + 1].t - t0 <= t) k++; fs.writeFileSync(`${tmp}/f${String(n++).padStart(5, "0")}.jpg`, Buffer.from(frames[k].data, "base64")); }
execFileSync("ffmpeg", ["-v", "error", "-y", "-framerate", String(FPS), "-i", `${tmp}/f%05d.jpg`, "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "22", OUT]);
console.log(JSON.stringify({ out: OUT, seconds: +total.toFixed(1), frames: n, errors }));
ws.close(); chrome.kill(); fs.rmSync(tmp, { recursive: true, force: true });
