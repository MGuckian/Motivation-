import { analyse, summarise, CURL, IDX } from "./analysis.js?v=1798545156";
import { FilesetResolver, PoseLandmarker } from "./lib/vision_bundle.js";

const VERSION = "1798545156";
const $ = (id) => document.getElementById(id);
const video = $("video"), overlay = $("overlay"), g = overlay.getContext("2d");
const css = getComputedStyle(document.documentElement);
const COLOR = Object.fromEntries(["good", "mark", "dim"].map((k) => [k, css.getPropertyValue("--" + k).trim()]));

let run = 0;        // bumps on every new video or cancel, so old work stops itself
let frames = [];    // everything tracked: [{ t, lm }]
let result = null;
let url = null;
let wake = null;

// Same stale-page check as the main app: reload once if a newer version is live.
fetch("../version.json?_=" + Date.now(), { cache: "no-store" }).then((r) => r.json()).then(({ version }) => {
  const key = "push_reload_attempted_form_" + version;
  if (!version || version === VERSION || sessionStorage.getItem(key)) return;
  if (!$("work").hidden) return; // never reload under someone's results
  sessionStorage.setItem(key, "1");
  const u = new URL(location.href);
  u.searchParams.set("_", Date.now());
  location.replace(u);
}).catch(() => {});

// ---------- tracker ----------
// Runs on the CPU on purpose. MediaPipe's GPU path has open reports of failing
// silently, and a quietly wrong skeleton is worse than a slower one.
const MODEL = { url: "lib/pose_landmarker_full.task", size: 9398198 };
const WASM_SIZE = 9574032;
let assets = null;

async function download(path, size, onBytes) {
  const res = await fetch(path);
  if (!res.ok) throw new Error("download");
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader(), parts = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    onBytes(Math.min(1, (n += value.length) / size));
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

const loaded = { a: 0, b: 0 };
function loadAssets() {
  assets ??= (async () => {
    const files = await FilesetResolver.forVisionTasks(new URL("lib/wasm", import.meta.url).href);
    const [wasm, model] = await Promise.all([
      download(files.wasmBinaryPath, WASM_SIZE, (x) => (loaded.a = x)),
      download(new URL(MODEL.url, import.meta.url).href, MODEL.size, (x) => (loaded.b = x)),
    ]);
    files.wasmBinaryPath = URL.createObjectURL(new Blob([wasm], { type: "application/wasm" }));
    return { files, model };
  })().catch((e) => { assets = null; throw e; });
  return assets;
}

const makeTracker = ({ files, model }) => PoseLandmarker.createFromOptions(files, {
  baseOptions: { modelAssetBuffer: model.slice(), delegate: "CPU" },
  runningMode: "VIDEO", numPoses: 1,
});

// ---------- picking a video ----------
$("file").addEventListener("click", () => { loadAssets().catch(() => {}); });
$("file").addEventListener("change", (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (file) start(file);
});
$("cancel").addEventListener("click", () => { reset(); });

function reset(message) {
  run++;
  video.pause();
  wake?.release().catch(() => {});
  wake = null;
  $("work").hidden = $("results").hidden = true;
  $("intro").hidden = $("pickLabel").hidden = false;
  $("pickLabel").classList.remove("again");
  $("pickText").textContent = "Choose or record a video";
  $("error").hidden = !message;
  $("error").textContent = message || "";
}

const step = (p, text) => { $("bar").style.width = Math.round(p * 100) + "%"; $("status").textContent = text; };

async function start(file) {
  reset();
  const me = run;
  const live = () => me === run;
  frames = []; result = null;
  $("intro").hidden = $("pickLabel").hidden = true;
  $("work").hidden = $("progress").hidden = false;
  $("player").hidden = true;
  g.clearRect(0, 0, overlay.width, overlay.height);
  step(0, "Opening video");

  if (url) URL.revokeObjectURL(url);
  url = URL.createObjectURL(file);
  video.src = url;
  video.load();
  let tracker = null;
  try {
    await once(video, "loadeddata", 20000).catch(() => { throw new Error("video"); });
    if (!live()) return;
    if (!video.videoWidth) throw new Error("video");
    layout();
    const tick = setInterval(() => live() && step((loaded.a + loaded.b) / 2, "Loading the tracker (19 MB, first time only)"), 150);
    let ready;
    try { ready = await loadAssets(); } finally { clearInterval(tick); }
    if (!live()) return;
    step(1, "Starting the tracker");
    tracker = await makeTracker(ready).catch(() => { throw new Error("tracker"); });
    if (!live()) return;
    navigator.wakeLock?.request("screen").then((w) => (live() ? (wake = w) : w.release())).catch(() => {});
    await track(tracker, live);
    if (!live()) return;
    finish("auto");
  } catch (err) {
    if (!live()) return;
    console.error(err);
    reset({
      video: "That video couldn't be opened. Try another, or re-save it in Photos first.",
      download: "The tracker didn't download. Check your connection and try again.",
      tracker: "The tracker couldn't start on this phone. It needs iOS 16 or later. Closing other tabs can also help.",
    }[err.message] || "Something went wrong reading that video. Try again, or trim it to just the set.");
  } finally {
    tracker?.close();
    if (live()) { wake?.release().catch(() => {}); wake = null; }
  }
}

function once(el, type, ms) {
  return new Promise((ok, no) => {
    const done = (f) => (e) => { clearTimeout(timer); el.removeEventListener(type, yes); el.removeEventListener("error", bad); f(e); };
    const yes = done(ok), bad = done(no);
    const timer = setTimeout(bad, ms);
    el.addEventListener(type, yes);
    el.addEventListener("error", bad);
  });
}

// ---------- tracking ----------
// Plays the clip silently and reads the frames as they appear, slowing playback
// if the phone can't keep up, so each reading carries the frame's true time.
async function track(tracker, live) {
  const work = document.createElement("canvas");
  const k = Math.min(1, 960 / Math.max(video.videoWidth, video.videoHeight));
  work.width = Math.round(video.videoWidth * k);
  work.height = Math.round(video.videoHeight * k);
  const wg = work.getContext("2d", { willReadFrequently: true });
  let last = -1, cost = 0;
  const total = isFinite(video.duration) ? video.duration : 0;

  const read = (t) => {
    if (t <= last || (last >= 0 && t - last < 0.03)) return;
    const began = performance.now();
    wg.drawImage(video, 0, 0, work.width, work.height);
    const out = tracker.detectForVideo(work, Math.round(t * 1000) + 1);
    const lm = out.landmarks[0]?.map(({ x, y, visibility }) => ({ x, y, visibility })) ?? null;
    frames.push({ t, lm });
    last = t;
    const ms = performance.now() - began;
    cost = cost ? cost * 0.8 + ms * 0.2 : ms;
    draw(lm);
    step(total ? t / total : 0, "Tracking your movement");
  };

  video.currentTime = 0;
  if (video.requestVideoFrameCallback) {
    const played = await new Promise((ok, no) => {
      let idle = performance.now();
      const stop = (v) => { clearInterval(watch); video.removeEventListener("ended", ended); ok(v); };
      const ended = () => stop(true);
      const onFrame = (_, meta) => {
        if (!live()) return stop(true);
        try { read(meta.mediaTime); } catch (e) { clearInterval(watch); return no(e); }
        idle = performance.now();
        if (frames.length % 5 === 0) { // aim for at least 16 readings per second of video
          const rate = Math.max(0.25, Math.min(1, Math.round(8 * 1000 / (16 * cost * 1.2)) / 8));
          if (rate !== video.playbackRate) video.playbackRate = rate;
        }
        video.requestVideoFrameCallback(onFrame);
      };
      const watch = setInterval(() => {
        if (!live()) return stop(true);
        if (document.hidden) { idle = performance.now(); return; }
        if (total && video.currentTime >= total - 0.05 && performance.now() - idle > 700) return stop(true);
        if (video.paused && !video.ended) $("resume").hidden = false; // iOS pauses it when you leave the page
        if (!video.paused && performance.now() - idle > 6000) stop(false);
      }, 400);
      $("resume").onclick = () => { $("resume").hidden = true; idle = performance.now(); video.play().catch(() => {}); };
      video.addEventListener("ended", ended);
      video.requestVideoFrameCallback(onFrame);
      video.play().then(() => { $("resume").hidden = true; }).catch(() => stop(false));
    });
    $("resume").hidden = true;
    if (played) return;
  }
  // Fallback: jump through the clip frame by frame.
  video.pause();
  for (let t = Math.max(0, last + 1 / 16); live() && t < total; t += 1 / 16) {
    const moved = once(video, "seeked", 5000);
    video.currentTime = t;
    await moved.catch(() => { throw new Error("video"); });
    read(video.currentTime);
  }
}

// ---------- results ----------
function finish(side) {
  $("progress").hidden = true;
  $("pickLabel").hidden = false;
  $("pickLabel").classList.add("again");
  $("pickText").textContent = "Check another set";
  $("results").hidden = $("player").hidden = false;
  video.pause();
  video.playbackRate = 1;
  $("speed").textContent = "1×";
  result = analyse(frames, { width: video.videoWidth, height: video.videoHeight, side });
  video.currentTime = result.reps[0]?.top ?? 0;
  render();
}

const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
const range = (s) => (!s ? "–" : s.low === s.high ? `${s.low}` : `${s.low}–${s.high}`);
const num = (v, unit) => (unit === "s" ? v.toFixed(1) + " s" : Math.round(v) + unit);
const reading = (c) => (c.value == null ? "No reading" : `${num(c.value, c.unit)} ±${c.unit === "s" ? num(c.err, "s") : Math.ceil(c.err) + "°"}`);
const target = (c) => `${c.want === "min" ? "at least" : "under"} ${num(c.limit, c.unit)}`;
const VERDICT = { good: "✓ Good", fix: "✕ Fix", unclear: "≈ Too close", unseen: "– Not seen" };

function render() {
  const r = result, s = r.reps.length ? summarise(r) : null;
  const why = {
    nobody: "Couldn't find a person in this video. Check the light, and get your whole upper body in shot.",
    "arm-hidden": "Couldn't see your arm clearly enough. Keep the working arm nearest the phone.",
    "no-curls": "No curls found on this arm. If you used the other one, switch arms below.",
  }[r.reason];
  $("count").textContent = s ? s.count : "0";
  $("countLabel").textContent = s?.count === 1 ? "rep" : "reps";
  if (s?.unsure) $("countLabel").textContent += `, ${s.unsure} unsure`;
  $("score").textContent = s ? range(s.score) : "–";
  $("scoreLabel").textContent = s?.score ? "average score out of 100" : "no score";
  const notes = [why, ...r.warnings].filter(Boolean);
  $("warnings").replaceChildren(...notes.map((x) => el("li", { textContent: x })));

  $("tipsBox").hidden = !s?.count || !s.score;
  if (s) {
    $("tips").replaceChildren(...s.tips.map((x) => el("li", {}, x.text, el("small", { textContent: x.where }))));
    const none = s.tips.length ? "" : s.unclear.length ? "Nothing clearly wrong, but some checks were too close to call. " : "Nothing clearly wrong. ";
    $("goods").textContent = none + s.good.join(" ");
  }
  $("unclearBox").hidden = !s?.unclear.length || !s.score;
  if (s) $("unclear").replaceChildren(...s.unclear.map((u) => el("li", {
    textContent: `${u.label}: ${u.count} of ${u.total} rep${u.total > 1 ? "s" : ""} ${u.kind === "close" ? "within the tracking error" : "couldn't be read"}.` })));

  $("repBox").hidden = !r.reps.length;
  $("reps").replaceChildren(...r.reps.map(repCard));
  $("chartBox").hidden = !r.series;
  chart();
  for (const i of document.getElementsByName("side")) i.checked = i.value === r.side;
  onTime();
}

function repCard(rep, i) {
  const fixes = rep.checks.filter((c) => c.verdict === "fix").map((c) => c.label);
  const open = rep.checks.filter((c) => c.verdict === "unclear").length;
  const note = !rep.counted ? rep.skipped || "Left out by you" : rep.unsure || (!rep.score ? "Not scored" : fixes.length ? "Fix: " + fixes.join(", ").toLowerCase() : open ? `${open} too close to call` : "All good");
  const watch = el("button", { textContent: "Watch this rep" });
  watch.onclick = () => {
    stopAt = rep.end; seekTo(rep.start);
    video.play().catch(() => {});
    $("stage").scrollIntoView({ block: "start", behavior: "smooth" });
  };
  const toggle = el("button", { textContent: rep.counted ? "Not a rep" : "Count it" });
  toggle.onclick = () => { rep.counted = !rep.counted; rep.skipped = null; render(); };
  return el("details", { className: "rep" + (rep.counted ? "" : " off"), open: !!rep.open, ontoggle: (e) => { rep.open = e.target.open; } },
    el("summary", {}, el("b", { textContent: `Rep ${i + 1}` }), el("span", { textContent: note }), el("strong", { textContent: rep.counted ? range(rep.score) : "–" })),
    el("div", { className: "in" },
      ...rep.checks.map((c) => el("div", { className: "check " + c.verdict },
        el("div", { textContent: c.label }), el("em", { textContent: VERDICT[c.verdict] }),
        el("small", { textContent: "Target " + target(c) }), el("small", { textContent: reading(c) }))),
      el("div", { className: "row" }, watch, toggle)));
}

for (const i of document.getElementsByName("side")) i.addEventListener("change", () => finish(i.value));
$("targets").replaceChildren(...CURL.checks.map((c) => el("tr", {}, ...[c.label, target(c), c.weight].map((x) => el("td", { textContent: x })))));

// ---------- chart ----------
const NS = "http://www.w3.org/2000/svg";
const sv = (tag, a = {}, text) => { const n = document.createElementNS(NS, tag); for (const k in a) n.setAttribute(k, a[k]); if (text != null) n.textContent = text; return n; };
let head = null, X = null;

function chart() {
  const box = $("chart"), s = result?.series;
  head = null;
  if (!s || !box.clientWidth) return;
  const W = box.clientWidth, H = 190, L = 34, R = 4, T = 22, B = 20;
  const t0 = s.t[0], t1 = s.t[s.t.length - 1] || 1;
  X = { L, w: W - L - R, t0, span: Math.max(0.1, t1 - t0) };
  const x = (t) => L + ((t - t0) / X.span) * X.w;
  const y = (v) => T + (1 - Math.max(0, Math.min(180, v)) / 180) * (H - T - B);
  const svg = sv("svg", { height: H, viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "Elbow angle over time. Each rep's figures are listed below." });
  for (const v of [0, 90, 180]) svg.append(sv("line", { class: "grid", x1: L, x2: W - R, y1: y(v), y2: y(v) }), sv("text", { x: L - 5, y: y(v) + 4, "text-anchor": "end" }, v + "°"));
  const every = [1, 2, 5, 10, 20, 30, 60, 120].find((e) => X.span / e <= 6) || 300;
  for (let t = Math.ceil(t0 / every) * every; t <= t1; t += every) svg.append(sv("text", { x: Math.min(x(t), W - 14), y: H - 4, "text-anchor": "middle" }, t + "s"));
  // Broken wherever tracking was lost, rather than drawn across.
  let run = [];
  const flush = () => {
    if (run.length > 1) {
      const up = run.map((i) => `${x(s.t[i]).toFixed(1)},${y(s.elbow[i] + s.elbowErr[i]).toFixed(1)}`);
      const dn = run.map((i) => `${x(s.t[i]).toFixed(1)},${y(s.elbow[i] - s.elbowErr[i]).toFixed(1)}`).reverse();
      svg.append(sv("path", { class: "band", d: "M" + up.concat(dn).join("L") + "Z" }));
      svg.append(sv("path", { class: "line", d: "M" + run.map((i) => `${x(s.t[i]).toFixed(1)},${y(s.elbow[i]).toFixed(1)}`).join("L") }));
    }
    run = [];
  };
  s.t.forEach((_, i) => { if (s.elbow[i] == null || s.elbowErr[i] == null) flush(); else run.push(i); });
  flush();
  let lastX = -99;
  result.reps.forEach((r, i) => { const at = x(r.top); if (r.counted && at - lastX > 16) { svg.append(sv("text", { class: "num", x: at, y: 12, "text-anchor": "middle" }, i + 1)); lastX = at; } });
  head = sv("line", { class: "head", x1: L, x2: L, y1: T - 4, y2: H - B });
  svg.append(head);
  const go = (e) => { const b = svg.getBoundingClientRect(); stopAt = null; video.pause(); seekTo(t0 + Math.max(0, Math.min(1, (e.clientX - b.left - L) / X.w)) * X.span); };
  svg.addEventListener("pointerdown", go);
  svg.addEventListener("pointermove", (e) => { if (e.buttons) go(e); });
  box.replaceChildren(svg);
  onTime();
}
let drawnWidth = 0;
const sizer = new ResizeObserver(() => { layout(); const w = $("chart").clientWidth; if (w && w !== drawnWidth) { drawnWidth = w; chart(); } });
sizer.observe(document.querySelector("main"));
sizer.observe($("chart"));

// ---------- player ----------
let stopAt = null;
let shown = 0; // time of the picture on screen
const seekTo = (t) => { video.currentTime = Math.max(0, t); };
$("play").addEventListener("click", () => { stopAt = null; if (video.paused) video.play().catch(() => {}); else video.pause(); });
$("speed").addEventListener("click", () => {
  const next = { 1: 0.5, 0.5: 0.25, 0.25: 1 }[video.playbackRate] || 1;
  video.playbackRate = next;
  $("speed").textContent = { 1: "1×", 0.5: "½×", 0.25: "¼×" }[next];
});
$("seek").addEventListener("input", (e) => { stopAt = null; video.pause(); seekTo((e.target.value / 1000) * (video.duration || 0)); });
for (const ev of ["play", "pause", "ended"]) video.addEventListener(ev, () => { $("play").textContent = video.paused ? "Play" : "Pause"; });
video.addEventListener("seeked", () => { shown = video.currentTime; onTime(); });
if (video.requestVideoFrameCallback) {
  const loop = (_, m) => { shown = m.mediaTime; onTime(); video.requestVideoFrameCallback(loop); };
  video.requestVideoFrameCallback(loop);
} else video.addEventListener("timeupdate", () => { shown = video.currentTime; onTime(); });

function nearest(t) {
  let lo = 0, hi = frames.length - 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (frames[m].t < t) lo = m + 1; else hi = m; }
  return lo && t - frames[lo - 1].t < frames[lo].t - t ? lo - 1 : lo;
}

function onTime() {
  if (!result || $("player").hidden || !frames.length) return;
  if (stopAt != null && shown >= stopAt) { stopAt = null; video.pause(); }
  const i = nearest(shown), s = result.series;
  const near = Math.abs(frames[i].t - shown) < 0.25;
  if (document.activeElement !== $("seek") || !video.paused) $("seek").value = (shown / (video.duration || 1)) * 1000;
  // Slide between the two readings either side so the skeleton moves smoothly.
  let lm = near ? frames[i].lm : null;
  const j = frames[i].t < shown ? i + 1 : i - 1;
  if (lm && frames[j]?.lm && Math.abs(frames[j].t - frames[i].t) < 0.25) {
    const u = (shown - frames[i].t) / (frames[j].t - frames[i].t), b = frames[j].lm;
    if (u > 0 && u <= 1) lm = lm.map((p, k) => ({ x: p.x + (b[k].x - p.x) * u, y: p.y + (b[k].y - p.y) * u, visibility: Math.min(p.visibility, b[k].visibility) }));
  }
  const at = (v, e) => (near && s && s[v][i] != null && s[e][i] != null ? [Math.round(s[v][i]), Math.ceil(s[e][i])] : null);
  const now = [["Elbow", at("elbow", "elbowErr")], ["Upper arm", at("shoulder", "shoulderErr")], ["Torso lean", at("torso", "torsoErr")]];
  $("angles").replaceChildren(...now.map(([k, v]) => el("div", {}, el("dt", { textContent: k }), v ? el("dd", {}, `${v[0]}° `, el("small", { textContent: `±${v[1]}` })) : el("dd", { textContent: "–" }))));
  draw(lm, now[0][1], now[2][1]);
  if (head && X) { const x = X.L + Math.max(0, Math.min(1, (shown - X.t0) / X.span)) * X.w; head.setAttribute("x1", x); head.setAttribute("x2", x); }
  $("readout").textContent = `At ${shown.toFixed(1)} s: ` + (now[0][1] ? `elbow ${now[0][1][0]}° ±${now[0][1][1]}` : "no reading");
}

// ---------- overlay ----------
function layout() {
  const w = video.videoWidth, h = video.videoHeight;
  if (!w || $("work").hidden) return;
  const max = $("work").clientWidth, tall = Math.max(280, innerHeight * 0.58);
  const k = Math.min(max / w, tall / h);
  const cw = Math.round(w * k), ch = Math.round(h * k), d = Math.min(3, devicePixelRatio || 1);
  if (overlay.width === Math.round(cw * d) && overlay.height === Math.round(ch * d)) return;
  $("stage").style.width = cw + "px";
  $("stage").style.height = ch + "px";
  overlay.width = Math.round(cw * d);
  overlay.height = Math.round(ch * d);
  onTime();
}

const BONES = [[11, 12], [23, 24], [11, 23], [12, 24], [11, 13], [13, 15], [12, 14], [14, 16], [23, 25], [25, 27], [24, 26], [26, 28]];
function draw(lm, elbow, torso) {
  const W = overlay.width, H = overlay.height, d = Math.min(3, devicePixelRatio || 1);
  g.clearRect(0, 0, W, H);
  if (!lm) return;
  const S = result && IDX[result.side];
  const chain = S ? [[S.shoulder, S.elbow], [S.elbow, S.wrist]] : [];
  const line = (a, b, color, width) => {
    const p = lm[a], q = lm[b], sure = p.visibility >= 0.5 && q.visibility >= 0.5;
    g.setLineDash(sure ? [] : [4 * d, 5 * d]); // dashed = the tracker is guessing
    g.globalAlpha = sure ? 1 : 0.55;
    g.lineCap = "round";
    for (const [c, w] of [["rgba(0,0,0,.55)", width + 2], [color, width]]) {
      g.strokeStyle = c; g.lineWidth = w * d;
      g.beginPath(); g.moveTo(p.x * W, p.y * H); g.lineTo(q.x * W, q.y * H); g.stroke();
    }
    g.setLineDash([]); g.globalAlpha = 1;
  };
  for (const [a, b] of BONES) if (!chain.some(([c, e]) => c === a && e === b)) line(a, b, "#ffffff", 2);
  for (const [a, b] of chain) line(a, b, COLOR.good, 5);
  for (const i of new Set(BONES.flat())) {
    if (lm[i].visibility < 0.5) continue;
    g.fillStyle = S && [S.shoulder, S.elbow, S.wrist].includes(i) ? COLOR.good : "#fff";
    g.beginPath(); g.arc(lm[i].x * W, lm[i].y * H, 4 * d, 0, 7); g.fill();
    g.lineWidth = 1.5 * d; g.strokeStyle = "#000"; g.stroke();
  }
  if (!S) return;
  // Labels sit behind the lifter, clear of the forearm.
  const back = result.dir > 0 ? -1 : 1;
  const tag = (p, text) => {
    g.font = `700 ${15 * d}px -apple-system, sans-serif`;
    const w = g.measureText(text).width + 14 * d, h = 25 * d;
    const x = Math.max(2, Math.min(W - w - 2, p.x * W + back * 16 * d - (back < 0 ? w : 0)));
    const y = Math.max(2, Math.min(H - h - 2, p.y * H - h / 2));
    g.fillStyle = "rgba(15,15,20,.85)";
    g.beginPath(); g.roundRect ? g.roundRect(x, y, w, h, 7 * d) : g.rect(x, y, w, h); g.fill();
    g.fillStyle = "#fff"; g.textBaseline = "middle"; g.fillText(text, x + 7 * d, y + h / 2 + d);
  };
  if (elbow) tag(lm[S.elbow], `${elbow[0]}° ±${elbow[1]}`);
  if (torso) tag({ x: (lm[S.hip].x), y: lm[S.hip].y }, `lean ${torso[0]}° ±${torso[1]}`);
}
