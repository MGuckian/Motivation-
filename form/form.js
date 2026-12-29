import { analyse, summarise, callout, show, CURL, IDX } from "./analysis.js?v=1798545988";
import { FilesetResolver, PoseLandmarker } from "./lib/vision_bundle.js";

const VERSION = "1798545988";
const $ = (id) => document.getElementById(id);
const video = $("video"), overlay = $("overlay"), g = overlay.getContext("2d");
const css = getComputedStyle(document.documentElement);
const COLOR = Object.fromEntries(["good", "mark", "lower"].map((k) => [k, css.getPropertyValue("--" + k).trim()]));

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
  $("intro").after($("pickLabel"), $("heightBox"));
  $("heightBox").hidden = false;
  document.querySelector("main").classList.remove("wide");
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
  $("intro").hidden = $("pickLabel").hidden = $("heightBox").hidden = true;
  $("work").hidden = $("progress").hidden = false;
  $("panel").hidden = $("controls").hidden = true;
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
    finish("auto", true);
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

// ---------- height ----------
// Accepts 178, 1.78, 5'10, 5 10, 5ft 10in.
function readHeight(text) {
  const n = (text.match(/\d+(\.\d+)?/g) || []).map(Number);
  if (!n.length) return null;
  let cm = n[0];
  if (cm < 3 && n.length === 1) cm *= 100;
  else if (cm >= 3 && cm < 8) {
    const [ft, dot] = text.match(/\d+(\.\d+)?/)[0].split(".");
    cm = (Number(ft) * 12 + (n[1] ?? Number(dot || 0))) * 2.54;
  }
  return cm >= 120 && cm <= 230 ? cm : null;
}
try { $("height").value = localStorage.getItem("push_form_height") || ""; } catch {}
$("height").addEventListener("change", () => {
  try { localStorage.setItem("push_form_height", $("height").value); } catch {}
  if (result) finish(result.side || "auto", false);
});

// ---------- results ----------
let watched = 0;      // furthest point played; checks up to here are filled in
let current = -1;     // rep on the panel
let mode = "height";  // which chart
let base = null;      // starting posture, for "vs start" readings

const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
const range = (s) => (!s ? "–" : s.low === s.high ? `${s.low}` : `${s.low}–${s.high}`);
const pm = (err, unit) => "±" + (unit === "s" ? err.toFixed(1) : unit === "%" ? Math.ceil(err) + "%" : Math.ceil(err) + unit);
const reading = (v, e, unit) => (v == null ? "no reading" : `${show(v, unit)} ${pm(e, unit)}`);
const target = (c) => `${c.want === "min" ? "at least" : "under"} ${show(c.limit, c.unit)}`;
const VERDICT = { good: "✓ Good", fix: "✕ Fix", unclear: "≈ Too close", unseen: "– Not seen" };

function finish(side, fresh) {
  const kept = fresh ? [] : result.side === side ? result.reps.map((r) => r.counted) : [];
  $("progress").hidden = true;
  $("pickLabel").hidden = $("heightBox").hidden = false;
  $("pickLabel").classList.add("again");
  $("pickText").textContent = "Check another set";
  $("heightSlot").append($("heightBox"), $("pickLabel"));
  $("panel").hidden = $("controls").hidden = $("results").hidden = false;
  document.querySelector("main").classList.add("wide");
  result = analyse(frames, { width: video.videoWidth, height: video.videoHeight, side, heightCm: readHeight($("height").value) });
  kept.forEach((c, i) => { if (result.reps[i]) result.reps[i].counted = c; });
  if (!result.hasScale) $("speedBox").classList.add("none"); else $("speedBox").classList.remove("none");
  setBase();
  current = -1;
  render();
  if (fresh) {
    watched = shown = 0;
    video.playbackRate = 1;
    $("speed").textContent = "1×";
    seekTo(0);
    if (result.reps.length) video.play().catch(() => {});
    scrollTo(0, 0);
  }
  layout();
  onTime();
}

function setBase() {
  base = null;
  const s = result.series, rep = result.reps[0];
  if (!s || !rep) return;
  let i = nearest(rep.start);
  while (i < frames.length - 1 && (s.torso[i] == null || s.shoulderY[i] == null)) i++;
  if (s.torso[i] != null && s.shoulderY[i] != null) base = { torso: s.torso[i], y: s.shoulderY[i], lm: frames[i].lm };
}

function render() {
  const r = result, s = r.reps.length ? summarise(r) : null;
  const why = {
    nobody: "Couldn't find a person in this video. Check the light, and get your whole upper body in shot.",
    "arm-hidden": "Couldn't see your arm clearly enough. Keep the working arm nearest the phone.",
    "no-curls": "No curls found on this arm. If you used the other one, switch arms below.",
  }[r.reason];
  $("warnings").replaceChildren(...[why, ...r.warnings].filter(Boolean).map((x) => el("li", { textContent: x })));
  $("livePart").hidden = $("summary").hidden = !s;
  for (const i of document.getElementsByName("side")) i.checked = i.value === r.side;
  if (!s) return;

  $("count").textContent = s.count;
  $("countLabel").textContent = (s.count === 1 ? "rep" : "reps") + (s.unsure ? `, ${s.unsure} unsure` : "");
  $("score").textContent = range(s.score);
  $("scoreLabel").textContent = s.score ? "average score out of 100" : "no score";
  $("tipsBox").hidden = !s.score;
  $("tips").replaceChildren(...s.tips.map((x) => el("li", {}, x.text, el("small", { textContent: x.where }))));
  $("goods").textContent = (s.tips.length ? "" : s.unclear.length ? "Nothing clearly wrong, but some checks were too close to call. " : "Nothing clearly wrong. ") + s.good.join(" ");
  $("unclearBox").hidden = !s.unclear.length || !s.score;
  $("unclear").replaceChildren(...s.unclear.map((u) => el("li", {
    textContent: `${u.label}: ${u.count} of ${u.total} rep${u.total > 1 ? "s" : ""} ${u.kind === "close" ? "within the tracking error" : "couldn't be read"}.` })));

  $("tiles").replaceChildren(...r.reps.map((rep, i) => {
    const b = el("button", { className: rep.counted ? "" : "off", ariaLabel: `Play rep ${i + 1}` },
      el("small", { textContent: `rep ${i + 1}` }), el("b"), el("div", { className: "pips" }, ...rep.checks.map(() => el("i"))));
    b.onclick = () => { stopAt = rep.end; seekTo(rep.start); video.play().catch(() => {}); };
    return b;
  }));
  chart();
  drawPanel(true);
}

// Points still possible, from the checks decided by time `t`.
function scoreAt(rep, t) {
  if (!rep.score) return null;
  const sum = (v) => rep.checks.filter((c) => c.readyAt <= t && v.includes(c.verdict)).reduce((a, c) => a + c.weight, 0);
  const high = 100 - sum(["fix"]);
  return { low: high - sum(["unclear", "unseen"]), high };
}

// ---------- live panel ----------
const PHASES = [["bottom", "start"], ["curl", "curl"], ["squeeze", "squeeze"], ["lower", "lower"]];
$("phases").append(...PHASES.map(([name, key]) => {
  const b = el("button", { textContent: name });
  b.onclick = () => { const r = result?.reps[current]; if (r) { stopAt = null; video.pause(); seekTo((key === "start" ? r.start : r.phases[key]) + 0.02); } };
  return b;
}));
const ROWS = [["1", "Elbow"], ["2", "Upper arm vs torso"], ["3", "Torso lean vs start"], ["4", "Shoulder rise"], ["", "Hand vs shoulder"]];
const rowOut = ROWS.map(([n, name]) => {
  const dd = el("dd");
  $("rows").append(el("div", {}, el("i", { textContent: n, className: n ? "" : "hand" }), el("dt", { textContent: name }), dd));
  return dd;
});
let signature = "";

function drawPanel(force) {
  const reps = result?.reps;
  if (!reps?.length) return;
  let k = 0;
  reps.forEach((r, i) => { if (r.start <= shown + 0.001) k = i; });
  current = k;
  const rep = reps[k], p = rep.phases;
  const phase = shown < p.curl || shown >= p.done ? 0 : shown < p.squeeze ? 1 : shown < p.lower ? 2 : 3;
  // Rebuild only when something visible has changed; this runs every frame.
  const ready = reps.map((r) => r.checks.filter((c) => c.readyAt <= watched).length).join();
  const sig = [k, phase, ready].join("|");
  if (!force && sig === signature) return;
  signature = sig;
  [...$("phases").children].forEach((b, i) => { b.className = i === phase ? "on" : ""; });

  reps.forEach((r, i) => {
    const tile = $("tiles").children[i], done = watched >= r.end - 0.05, out = tile.children[1];
    out.textContent = r.counted && done ? range(r.score) : "–";
    out.className = out.textContent.includes("–") && out.textContent.length > 1 ? "range" : "";
    tile.className = (i === k ? "on " : "") + (r.counted ? "" : "off");
    [...tile.children[2].children].forEach((pip, j) => { const c = r.checks[j]; pip.className = c.readyAt <= watched ? c.verdict : ""; });
  });

  const finished = watched >= rep.end - 0.05;
  const counted = rep.counted;
  $("which").textContent = `side view, rep ${k + 1} of ${reps.length}` + (!counted ? ", not counted" : rep.score && !finished ? ", so far" : "");
  $("repScore").textContent = counted ? range(finished ? rep.score : scoreAt(rep, watched)) : "–";
  const decided = rep.checks.filter((c) => c.readyAt <= watched);
  const say = callout(decided);
  $("call").className = "call " + (!counted ? "" : say ? "fix" : finished && rep.score?.low === 100 ? "good" : "");
  $("call").textContent = !counted ? rep.skipped || "Left out of the count" : say || rep.unsure && finished && rep.unsure || (!rep.score ? "Counted, not scored" : finished ? (rep.score.low === 100 ? "Clean rep" : "Nothing clearly wrong") : "Watching this rep");

  $("checksTitle").textContent = `Rep ${k + 1} checks`;
  $("checks").replaceChildren(...rep.checks.map((c) => {
    const on = c.readyAt <= watched;
    return el("li", { className: on ? c.verdict : "wait" }, el("i"), el("span", { textContent: c.label }), el("em", { textContent: on ? VERDICT[c.verdict] : "waiting" }),
      ...(on ? [el("small", { textContent: "Target " + target(c) }), el("small", { textContent: reading(c.value, c.err, c.unit) })] : []));
  }));

  const by = Object.fromEntries(rep.checks.map((c) => [c.id, c]));
  const val = (c) => (c.readyAt > watched ? "…" : reading(c.value, c.err, c.unit));
  const first = reps[0].peak, seenTop = watched >= rep.top;
  const change = rep.peak != null && first ? (rep.peak / first - 1) * 100 : null;
  const nums = [["Curl time", val(by.lift)], ["Lowering time", val(by.lower)], ["Elbow at the top", val(by.squeeze)], ["Squeeze at the top", val(by.hold)],
    ["Peak speed", !result.hasScale ? "add height" : !seenTop ? "…" : rep.peak == null ? "no reading" : `${rep.peak.toFixed(1)} m/s ±${rep.peakErr.toFixed(1)}`],
    ["Peak speed vs rep 1", k === 0 ? "–" : !result.hasScale ? "add height" : !seenTop ? "…" : change == null ? "no reading" : Math.abs(change) <= 15 ? "about the same" : `${change > 0 ? "+" : ""}${Math.round(change / 5) * 5}% ±15`]];
  $("numsTitle").textContent = `Rep ${k + 1} numbers`;
  $("nums").replaceChildren(...nums.map(([a, b]) => el("div", {}, el("dt", { textContent: a }), el("dd", { textContent: b }))));
  $("toggleRep").textContent = counted ? `Rep ${k + 1} wasn't a rep` : `Count rep ${k + 1}`;
}
$("toggleRep").addEventListener("click", () => { const r = result.reps[current]; r.counted = !r.counted; r.skipped = null; render(); });
$("chartSwap").addEventListener("click", () => { mode = mode === "height" ? "elbow" : "height"; chart(); });
for (const i of document.getElementsByName("side")) i.addEventListener("change", () => finish(i.value, false));
$("targets").replaceChildren(...CURL.checks.map((c) => el("tr", {}, ...[c.label, c.arm ? "under about 4 cm" : target(c), c.weight].map((x) => el("td", { textContent: x })))));

// ---------- chart ----------
const NS = "http://www.w3.org/2000/svg";
const sv = (tag, a = {}, text) => { const n = document.createElementNS(NS, tag); for (const k in a) n.setAttribute(k, a[k]); if (text != null) n.textContent = text; return n; };
let cursor = null;

function chart() {
  const box = $("chart"), s = result?.series;
  cursor = null;
  if (!s || !box.clientWidth) return;
  const tall = mode === "height", v = tall ? s.height : s.elbow, e = tall ? s.heightErr : s.elbowErr;
  const unit = tall ? result.unit : "°";
  $("chartTitle").textContent = tall ? "Dumbbell height vs shoulder" : "Elbow angle";
  $("chartSwap").textContent = tall ? "Show elbow angle" : "Show height";
  const vals = v.filter((x) => x != null);
  if (!vals.length) { box.replaceChildren(); return; }
  const top = tall ? Math.max(5, ...vals) : 180, low = tall ? Math.min(-5, ...vals) : 0;
  const strip = tall && result.hasScale ? 44 : 0;
  const W = box.clientWidth, L = 40, R = 6, T = 20, H = 150, base = T + H, total = base + strip + 22;
  const t0 = s.t[0], span = Math.max(0.1, s.t[s.t.length - 1] - t0), w = W - L - R;
  const x = (t) => L + ((t - t0) / span) * w, y = (n) => T + ((top - Math.max(low, Math.min(top, n))) / (top - low)) * H;
  const f = (n) => n.toFixed(1);
  const svg = sv("svg", { height: total, viewBox: `0 0 ${W} ${total}`, role: "img", "aria-label": $("chartTitle").textContent + " over time. Figures for each rep are listed below." });
  const clip = sv("rect", { x: 0, y: 0, width: 0, height: total }), cp = sv("clipPath", { id: "played" });
  cp.append(clip);
  svg.append(cp);
  result.reps.forEach((r, i) => {
    const a = x(r.phases.curl), b = x(r.phases.done);
    svg.append(sv("rect", { class: "rep-band", x: a, y: T, width: Math.max(1, b - a), height: H }));
    if (b - a > 12) svg.append(sv("text", { x: a + 4, y: T - 5 }, i + 1));
  });
  for (const n of tall ? [0, Math.round(low / 10) * 10] : [0, 90, 180]) svg.append(sv("line", { class: "grid", x1: L, x2: W - R, y1: y(n), y2: y(n) }), sv("text", { x: L - 5, y: y(n) + 5, "text-anchor": "end" }, tall ? n : n + "°"));
  // Broken wherever tracking was lost, rather than drawn across.
  let line = "", band = "", run = [];
  const flush = () => {
    if (run.length > 1) {
      line += "M" + run.map((i) => `${f(x(s.t[i]))},${f(y(v[i]))}`).join("L");
      band += "M" + run.map((i) => `${f(x(s.t[i]))},${f(y(v[i] + e[i]))}`).concat(run.map((i) => `${f(x(s.t[i]))},${f(y(v[i] - e[i]))}`).reverse()).join("L") + "Z";
    }
    run = [];
  };
  s.t.forEach((_, i) => { if (v[i] == null || e[i] == null) flush(); else run.push(i); });
  flush();
  const played = sv("g", { "clip-path": "url(#played)" });
  svg.append(sv("path", { class: "line ahead", d: line }), played);
  played.append(sv("path", { class: "err", d: band }), sv("path", { class: "line", d: line }));
  if (strip) {
    const most = Math.max(0.3, ...s.speed.filter((q) => q != null).map(Math.abs)), floor = base + strip;
    for (const [cls, sign] of [["up", 1], ["down", -1]]) {
      let d = `M${L},${floor}`;
      s.t.forEach((t, i) => { d += `L${f(x(t))},${f(floor - Math.max(0, (s.speed[i] ?? 0) * sign) / most * (strip - 8))}`; });
      played.append(sv("path", { class: cls, d: d + `L${W - R},${floor}Z` }));
    }
    svg.append(sv("line", { class: "grid", x1: L, x2: W - R, y1: floor, y2: floor }), sv("text", { x: L - 5, y: floor, "text-anchor": "end" }, "m/s"));
  }
  const every = [1, 2, 5, 10, 20, 30, 60, 120].find((q) => span / q <= 6) || 300;
  for (let t = Math.ceil(t0 / every) * every; t <= t0 + span; t += every) svg.append(sv("text", { x: Math.min(x(t), W - 10), y: total - 4, "text-anchor": "middle" }, t + "s"));
  const head = sv("line", { class: "head", y1: T, y2: base + strip }), dot = sv("circle", { class: "dot", r: 6 });
  svg.append(head, dot);
  const go = (ev) => { const b = svg.getBoundingClientRect(); stopAt = null; video.pause(); seekTo(t0 + Math.max(0, Math.min(1, (ev.clientX - b.left - L) / w)) * span); };
  svg.addEventListener("pointerdown", go);
  svg.addEventListener("pointermove", (ev) => { if (ev.buttons) go(ev); });
  box.replaceChildren(svg);
  cursor = (t, i) => {
    const at = Math.max(L, Math.min(W - R, x(t)));
    head.setAttribute("x1", at); head.setAttribute("x2", at); clip.setAttribute("width", at);
    dot.setAttribute("visibility", v[i] == null ? "hidden" : "visible");
    if (v[i] != null) { dot.setAttribute("cx", at); dot.setAttribute("cy", y(v[i])); }
  };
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
// The last picture can land just short of the end, so finish the panel off.
video.addEventListener("ended", () => { if (result) { watched = Infinity; onTime(); } });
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
  if (!result || $("panel").hidden || !frames.length) return;
  if (stopAt != null && shown >= stopAt) { stopAt = null; video.pause(); }
  watched = Math.max(watched, shown);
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
  draw(lm, i);
  if (!s || !result.reps.length) return;
  const out = (k, v, e, unit, signed) => {
    const n = near && v != null && e != null ? Math.round(v) || 0 : null;
    rowOut[k].replaceChildren(...(n == null ? ["–"] : [(signed && n > 0 ? "+" : "") + n + unit + " ", el("small", { textContent: "±" + Math.ceil(e) })]));
  };
  out(0, s.elbow[i], s.elbowErr[i], "°");
  out(1, s.shoulder[i], s.shoulderErr[i], "°", true);
  out(2, base && s.torso[i] != null ? s.torso[i] - base.torso : null, s.torsoErr[i], "°", true);
  out(3, base && s.shoulderY[i] != null ? (base.y - s.shoulderY[i]) * result.len : null, result.jointLen, result.unit, true);
  out(4, s.height[i], s.heightErr[i], result.unit, true);
  const v = near ? s.speed[i] : null;
  $("now").textContent = v == null ? "–" : Math.abs(v).toFixed(1);
  $("nowUnit").textContent = !result.hasScale ? "Add your height below to see dumbbell speed" : "m/s" + (v == null ? "" : ` ±${s.speedErr[i].toFixed(1)}`);
  $("nowDir").textContent = v == null || Math.abs(v) <= s.speedErr[i] + 0.05 ? (result.hasScale ? "dumbbell still" : "") : v > 0 ? "▲ dumbbell rising" : "▼ dumbbell lowering";
  $("clock").textContent = `${shown.toFixed(1)} of ${(video.duration || 0).toFixed(1)} s`;
  cursor?.(shown, i);
  drawPanel();
}

// ---------- overlay ----------
function layout() {
  const w = video.videoWidth, h = video.videoHeight;
  if (!w || $("work").hidden) return;
  const wide = innerWidth >= 700, max = document.querySelector(".view").clientWidth;
  const tall = wide ? innerHeight - 90 : Math.max(240, innerHeight * 0.5);
  const k = Math.min(max / w, tall / h);
  const cw = Math.round(w * k), ch = Math.round(h * k), d = Math.min(3, devicePixelRatio || 1);
  if (overlay.width === Math.round(cw * d) && overlay.height === Math.round(ch * d)) return;
  $("stage").style.width = cw + "px";
  $("stage").style.height = ch + "px";
  overlay.width = Math.round(cw * d);
  overlay.height = Math.round(ch * d);
  onTime();
}

const ALL = [[11, 12], [23, 24], [11, 23], [12, 24], [11, 13], [13, 15], [12, 14], [14, 16], [23, 25], [25, 27], [24, 26], [26, 28]];
function draw(lm, i) {
  const W = overlay.width, H = overlay.height, d = Math.min(3, devicePixelRatio || 1);
  g.clearRect(0, 0, W, H);
  if (!lm) return;
  const pt = (p) => [p.x * W, p.y * H];
  const stroke = (a, b, color, width, dash = []) => {
    g.setLineDash(dash); g.strokeStyle = color; g.lineWidth = width; g.lineCap = "round";
    g.beginPath(); g.moveTo(...a); g.lineTo(...b); g.stroke(); g.setLineDash([]);
  };
  const bone = (a, b, color, width) => {
    const sure = lm[a].visibility >= 0.5 && lm[b].visibility >= 0.5;
    g.globalAlpha = sure ? 1 : 0.5; // faint and dashed = the tracker is guessing
    stroke(pt(lm[a]), pt(lm[b]), "rgba(0,0,0,.5)", (width + 2) * d, sure ? [] : [4 * d, 5 * d]);
    stroke(pt(lm[a]), pt(lm[b]), color, width * d, sure ? [] : [4 * d, 5 * d]);
    g.globalAlpha = 1;
  };
  const joint = (k) => {
    if (lm[k].visibility < 0.5) return;
    g.fillStyle = "#fff"; g.strokeStyle = "#000"; g.lineWidth = 1.5 * d;
    g.beginPath(); g.arc(...pt(lm[k]), 3.5 * d, 0, 7); g.fill(); g.stroke();
  };
  const S = result && IDX[result.side], s = result?.series;
  if (!S || !s) { ALL.forEach(([a, b]) => bone(a, b, "#fff", 2)); new Set(ALL.flat()).forEach(joint); return; }

  // Where you started: a plumb line and a ghost of the torso and upper arm.
  if (base) {
    const from = (k) => pt(base.lm[k]);
    const plumb = from(S.hip)[0];
    stroke([plumb, 0], [plumb, H], "rgba(255,255,255,.75)", 1.5 * d, [0.1, 6 * d]);
    stroke(from(S.shoulder), from(S.hip), "rgba(255,255,255,.28)", 7 * d);
    stroke(from(S.shoulder), from(S.elbow), "rgba(255,255,255,.28)", 7 * d);
  }
  for (const [a, b] of [["shoulder", "hip"], ["hip", "knee"], ["knee", "ankle"], ["ankle", "heel"], ["heel", "toe"], ["shoulder", "elbow"], ["elbow", "wrist"]]) bone(S[a], S[b], COLOR.good, 3);
  for (const k of ["shoulder", "elbow", "wrist", "hip", "knee", "ankle"]) joint(S[k]);

  // Path of the hand over the last second, blue going up and pink coming down.
  const vw = W / video.videoWidth, vh = H / video.videoHeight;
  for (let k = i; k > 0 && s.t[i] - s.t[k] < 1; k--) {
    if (s.handY[k] == null || s.handY[k - 1] == null) continue;
    g.globalAlpha = 1 - (s.t[i] - s.t[k]);
    stroke([s.handX[k] * vw, s.handY[k] * vh], [s.handX[k - 1] * vw, s.handY[k - 1] * vh], s.handY[k] <= s.handY[k - 1] ? COLOR.mark : COLOR.lower, 3 * d);
  }
  g.globalAlpha = 1;
  if (s.handY[i] != null) {
    g.strokeStyle = COLOR.mark; g.lineWidth = 3 * d;
    g.beginPath(); g.arc(s.handX[i] * vw, s.handY[i] * vh, 9 * d, 0, 7); g.stroke();
  }

  // Numbered tags matching the Live list, on the lifter's back so the arm stays clear.
  const back = result.dir > 0 ? -1 : 1;
  const [sho, elb, hip] = [S.shoulder, S.elbow, S.hip].map((k) => pt(lm[k]));
  const mix = (a, b, u) => [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
  const out = Math.max(34 * d, Math.hypot(sho[0] - hip[0], sho[1] - hip[1]) * 0.36);
  const tags = [["4", sho, -0.18], ["2", mix(sho, elb, 0.45), 0.42], ["3", mix(sho, hip, 0.85), 0.7], ["1", elb, 0.98]];
  const torsoH = hip[1] - sho[1];
  const seen = (n) => ({ 1: s.elbow, 2: s.shoulder, 3: s.torso, 4: s.shoulderY })[n][i] != null;
  const r = 10 * d;
  let floor = r + 2; // keeps each tag clear of the one above
  for (const [n, at, row] of tags) {
    if (!seen(n)) continue;
    const c = [Math.max(r + 2, Math.min(W - r - 2, at[0] + back * out)), Math.max(floor, sho[1] + torsoH * row)];
    floor = c[1] + r * 2.4;
    stroke(at, c, COLOR.good, 1.5 * d);
    g.fillStyle = COLOR.good; g.strokeStyle = "#141c03"; g.lineWidth = 2 * d;
    g.beginPath(); g.arc(...c, r, 0, 7); g.fill(); g.stroke();
    g.fillStyle = "#141c03"; g.font = `700 ${14 * d}px Barlow, sans-serif`; g.textAlign = "center"; g.textBaseline = "middle";
    g.fillText(n, c[0], c[1] + d);
  }
}
