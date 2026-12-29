// Turns pose landmarks into reps, angles, scores and tips.
// Pure functions, no DOM - see test/analysis.test.mjs.
//
// The rule everywhere: a reading is a value plus an error (±). A check only
// passes or fails when the target lies outside that error. Otherwise the
// verdict is "unclear" and the score becomes a range instead of a number.

export const IDX = {
  L: { shoulder: 11, elbow: 13, wrist: 15, hip: 23, knee: 25, ankle: 27, heel: 29, toe: 31 },
  R: { shoulder: 12, elbow: 14, wrist: 16, hip: 24, knee: 26, ankle: 28, heel: 30, toe: 32 },
};

// Assumptions behind the ± figures.
export const ERR = {
  // One published benchmark reports a mean angle error of 8.9-10.1° for this
  // tracker (mdpi.com/1424-8220/26/24/7836, read from its abstract only);
  // some elbow studies report worse. Never claim better than this.
  elbowFloor: 10,
  // Position error of one joint, as a fraction of upper-arm length. Chosen so
  // a straight arm comes out at about ±10°, matching the figure above. It is
  // then carried through the geometry for the angles nobody has published.
  joint: 0.07,
  // Shoulder width / torso length when seen square-on. Used to estimate how
  // far from side-on the camera is.
  shoulderRatio: 0.7,
  // Comparing the same joint between two reps of one video: the constant part
  // of the error cancels, so this is smaller.
  repToRep: 5,
  // Turning pixels into cm from the lifter's height and average proportions:
  // shoulder to ankle is 0.779 of height, shoulder to hip 0.288.
  scale: 0.08, scaleTorsoOnly: 0.12,
  // Hand speed: smoothing and joint wobble, on top of the scale error.
  speed: 0.12,
};
const BODY = { shoulderToAnkle: 0.779, shoulderToHip: 0.288,
  grip: 0.25, // the dumbbell sits about this far past the wrist, in forearm lengths
};

// Coaching targets for a dumbbell curl. These are rules of thumb, not physics.
export const CURL = {
  name: "Dumbbell curl",
  minRange: 40,
  minReversal: 30,
  // Times cover the middle 80% of the movement, where start and end are clear.
  // `arm` limits are a fraction of upper-arm length (0.13 is about 4 cm).
  checks: [
    { id: "stretch", label: "Full extension at the bottom", unit: "°", weight: 20, limit: 150, want: "min" },
    { id: "squeeze", label: "Full curl at the top", unit: "°", weight: 20, limit: 65, want: "max" },
    { id: "drift", label: "Elbow pinned", unit: "°", weight: 15, limit: 25, want: "max" },
    { id: "sway", label: "No torso swing", unit: "°", weight: 15, limit: 10, want: "max" },
    { id: "rise", label: "Shoulder stays down", arm: 0.13, weight: 5, want: "max" },
    { id: "lift", label: "Curl time", unit: "s", weight: 5, limit: 0.4, want: "min" },
    { id: "hold", label: "Squeeze at the top", unit: "s", weight: 5, limit: 0.5, want: "min" },
    { id: "lower", label: "Lowering time", unit: "s", weight: 15, limit: 1, want: "min" },
  ],
};

const DEG = 180 / Math.PI;
const VIS_MIN = 0.5;
const SIDE_WARN = 40;   // degrees off side-on
const SIDE_REFUSE = 55; // no form scores beyond this

// ---------- small maths ----------
export function percentile(values, p) {
  if (!values.length) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const i = (s.length - 1) * p;
  const lo = Math.floor(i);
  return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (i - lo);
}
const median = (v) => percentile(v, 0.5);
const mean = (v) => v.reduce((a, b) => a + b, 0) / v.length;
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const wrap = (d) => ((((d + 180) % 360) + 360) % 360) - 180;

// ---------- angles; each takes an array of {x, y} in pixels ----------
export const elbowAngle = ([s, e, w]) =>
  Math.abs(wrap((Math.atan2(s.y - e.y, s.x - e.x) - Math.atan2(w.y - e.y, w.x - e.x)) * DEG));
// Upper arm against the torso line. 0 = hanging alongside, + = elbow forward.
const upperArmAngle = (dir) => ([s, e, h]) =>
  dir * wrap((Math.atan2(e.x - s.x, e.y - s.y) - Math.atan2(h.x - s.x, h.y - s.y)) * DEG);
// Torso against vertical. + = leaning forward.
const torsoAngle = (dir) => ([s, h]) => dir * Math.atan2(s.x - h.x, h.y - s.y) * DEG;

// Error of an angle: joint position error pushed through the geometry, plus
// the distortion from not being filmed side-on.
function angleError(fn, pts, jointErr, yaw) {
  const base = fn(pts);
  let sq = 0;
  pts.forEach((p, i) => {
    let g = 0;
    for (const axis of ["x", "y"]) {
      const step = 0.5;
      const q = pts.map((r) => ({ ...r }));
      q[i][axis] += step;
      g += (wrap(fn(q) - base) / step) ** 2;
    }
    sq += g * jointErr(p) ** 2;
  });
  const c = Math.max(0.35, Math.cos(yaw / DEG));
  const unsquashed = fn(pts.map((p) => ({ ...p, x: p.x / c })));
  return Math.sqrt(sq) + Math.abs(wrap(unsquashed - base));
}

// ---------- signal ----------
// Median then mean over ±win seconds. Never bridges a tracking gap.
function smooth(t, v, win = 0.08) {
  const pass = (src, f) => src.map((x, i) => {
    if (x == null) return null;
    const near = [];
    for (let j = i; j >= 0 && src[j] != null && t[i] - t[j] <= win; j--) near.push(src[j]);
    for (let j = i + 1; j < src.length && src[j] != null && t[j] - t[i] <= win; j++) near.push(src[j]);
    return f(near);
  });
  return pass(pass(v, median), mean);
}

// Alternating high/low points separated by at least `thr`.
export function turningPoints(v, thr) {
  const out = [];
  let dir = 0, hi = -1, lo = -1;
  for (let i = 0; i < v.length; i++) {
    if (v[i] == null) continue;
    if (hi < 0) { hi = lo = i; continue; }
    if (v[i] > v[hi]) hi = i;
    if (v[i] < v[lo]) lo = i;
    if (dir >= 0 && v[hi] - v[i] >= thr) { out.push({ type: "max", i: hi }); dir = -1; lo = i; hi = i; }
    else if (dir <= 0 && v[i] - v[lo] >= thr) { out.push({ type: "min", i: lo }); dir = 1; hi = i; lo = i; }
  }
  if (dir === 1) out.push({ type: "max", i: hi });
  if (dir === -1) out.push({ type: "min", i: lo });
  return out;
}

export function judge(check, value, err) {
  if (value == null || !isFinite(value)) return "unseen";
  const margin = check.want === "min" ? value - check.limit : check.limit - value;
  if (Math.abs(margin) <= err) return "unclear";
  return margin > 0 ? "good" : "fix";
}

// ---------- main ----------
// frames: [{ t: seconds, lm: [{x, y, visibility}] | null }], x/y normalised 0-1.
export function analyse(frames, { width, height, side = "auto", heightCm = null, exercise = CURL }) {
  const t = frames.map((f) => f.t);
  const px = frames.map((f) => f.lm && f.lm.map((p) => ({ x: p.x * width, y: p.y * height, v: p.visibility ?? 0 })));
  const seen = px.filter(Boolean);
  const warnings = [];
  const empty = (reason) => ({ ok: false, reason, warnings, reps: [], series: null, side: null, tips: [] });
  if (seen.length < 8) return empty("nobody");

  const armRange = (S) => {
    const v = [];
    for (const p of seen) {
      const pts = [p[S.shoulder], p[S.elbow], p[S.wrist]];
      if (pts.every((q) => q.v >= VIS_MIN)) v.push(elbowAngle(pts));
    }
    return v.length < 8 ? 0 : percentile(v, 0.95) - percentile(v, 0.05);
  };
  const armVis = (S) => mean(seen.map((p) => (p[S.shoulder].v + p[S.elbow].v + p[S.wrist].v) / 3));

  const autoSide = side === "auto";
  if (autoSide) {
    side = armVis(IDX.L) >= armVis(IDX.R) ? "L" : "R";
    const other = side === "L" ? "R" : "L";
    if (armRange(IDX[side]) < exercise.minRange && armRange(IDX[other]) >= exercise.minRange) {
      side = other;
      warnings.push("The arm nearest the camera wasn't curling, so this reads the far arm. Film from the working side for a better reading.");
    }
  }
  const S = IDX[side];

  // Off-side-on angle per frame, from how wide the shoulders look.
  const torsoLen = median(seen.map((p) => dist(p[S.shoulder], p[S.hip])));
  const yaw = smooth(t, px.map((p) => p &&
    Math.asin(Math.min(1, Math.abs(p[11].x - p[12].x) / Math.max(1, torsoLen) / ERR.shoulderRatio)) * DEG), 0.3);
  const setYaw = median(yaw.filter((y) => y != null));
  const sideOn = setYaw <= SIDE_REFUSE;

  // Drop frames where the tracker leapt to someone else, or where the lifter
  // turned to the camera (walking up to stop the recording).
  let jumps = 0, lastC = null, lastT = 0;
  const use = px.map((p, i) => {
    if (!p) return null;
    const c = { x: (p[S.shoulder].x + p[S.hip].x) / 2, y: (p[S.shoulder].y + p[S.hip].y) / 2 };
    if (lastC && t[i] - lastT < 0.2 && dist(c, lastC) > torsoLen * 0.6) jumps++;
    lastC = c; lastT = t[i];
    if (setYaw <= SIDE_WARN && yaw[i] > SIDE_REFUSE) return null;
    return p;
  });
  if (jumps) warnings.push("The tracking jumped at least once, maybe to someone else in shot. Check the skeleton stays on you.");

  const pick = (p, names) => {
    if (!p) return null;
    const pts = names.map((n) => p[S[n]]);
    return pts.every((q) => q.v >= VIS_MIN) ? pts : null;
  };
  const arm = use.map((p) => pick(p, ["shoulder", "elbow", "wrist"]));
  const upper = use.map((p) => pick(p, ["shoulder", "elbow", "hip"]));
  const trunk = use.map((p) => pick(p, ["shoulder", "hip"]));

  const rawElbow = arm.map((a) => a && elbowAngle(a));
  const good = rawElbow.filter((v) => v != null);
  if (good.length < 8) return empty("arm-hidden");
  const elbow = smooth(t, rawElbow);

  // A curl brings the hand up in front, which tells us which way they face.
  const fwd = [];
  const bent = percentile(good, 0.3);
  arm.forEach((a, i) => { if (a && rawElbow[i] <= bent) fwd.push(a[2].x - a[1].x); });
  const dir = median(fwd) >= 0 ? 1 : -1;
  const fUpper = upperArmAngle(dir), fTorso = torsoAngle(dir);
  const shoulder = smooth(t, upper.map((a) => a && fUpper(a)));
  const torso = smooth(t, trunk.map((a) => a && fTorso(a)));

  // Error inputs: arm size, how clearly each joint is seen, person size, shake.
  const armLen = median(arm.filter(Boolean).map((a) => dist(a[0], a[1])));
  const small = Math.max(1, 90 / torsoLen); // under ~90px of torso the tracker has too little to go on
  const jointErr = (p) => ERR.joint * armLen * small * (1 + 2 * Math.max(0, 0.9 - p.v));
  const jitter = 1.48 * median(rawElbow.map((v, i) => (v == null ? null : Math.abs(v - elbow[i]))).filter((v) => v != null));
  const errAt = (fn, pts, i) => Math.hypot(angleError(fn, pts, jointErr, yaw[i] ?? setYaw), jitter);
  const elbowErr = arm.map((a, i) => a && Math.max(ERR.elbowFloor, errAt(elbowAngle, a, i)));
  const shoulderErr = upper.map((a, i) => a && errAt(fUpper, a, i));
  const torsoErr = trunk.map((a, i) => a && errAt(fTorso, a, i));

  const gaps = t.slice(1).map((x, i) => x - t[i]);
  const dt = median(gaps);

  // Lengths: cm if we know the lifter's height, otherwise % of the upper arm.
  const legs = use.map((p) => pick(p, ["shoulder", "hip", "knee", "ankle"])).filter(Boolean);
  const wholeBody = legs.length > good.length / 2;
  const scaleErr = wholeBody ? ERR.scale : ERR.scaleTorsoOnly;
  const cm = !heightCm ? null : wholeBody
    ? (heightCm * BODY.shoulderToAnkle) / median(legs.map((p) => dist(p[0], p[1]) + dist(p[1], p[2]) + dist(p[2], p[3])))
    : (heightCm * BODY.shoulderToHip) / torsoLen;
  const len = cm ?? 100 / armLen, unit = cm ? " cm" : "%";
  const jointLen = ERR.joint * armLen * small * len;

  const axis = (list, f) => smooth(t, list.map((a) => a && f(a)));
  const handX = axis(arm, ([, e, w]) => w.x + (w.x - e.x) * BODY.grip);
  const handY = axis(arm, ([, e, w]) => w.y + (w.y - e.y) * BODY.grip);
  const shoulderY = axis(arm, ([s]) => s.y);
  const handHeight = handY.map((v, i) => (v == null ? null : (shoulderY[i] - v) * len)); // + = above the shoulder
  const handHeightErr = handHeight.map((v) => (v == null ? null : Math.hypot(jointLen * Math.SQRT2, cm ? v * scaleErr : 0)));
  // Hand speed in m/s, signed: + rising, - lowering. Needs a real scale.
  const speed = t.map((x, i) => {
    if (!cm || handY[i] == null) return null;
    let a = i, b = i;
    while (a > 0 && handY[a - 1] != null && x - t[a - 1] <= 0.11) a--;
    while (b < t.length - 1 && handY[b + 1] != null && t[b + 1] - x <= 0.11) b++;
    if (t[b] - t[a] < 0.05) return null;
    const v = (Math.hypot(handX[b] - handX[a], handY[b] - handY[a]) * cm) / 100 / (t[b] - t[a]);
    return handY[b] <= handY[a] ? v : -v;
  });
  const speedErr = speed.map((v) => (v == null ? null : Math.max(0.05, Math.abs(v) * (scaleErr + ERR.speed))));
  const series = { t, elbow, elbowErr, shoulder, shoulderErr, torso, torsoErr, height: handHeight, heightErr: handHeightErr, speed, speedErr, shoulderY, handX, handY };
  const quality = { fps: 1 / dt, yaw: setYaw, sideOn, jitter, tracked: good.length / frames.length, elbowErr: median(elbowErr.filter((v) => v != null)) };

  if (!sideOn) warnings.push("This wasn't filmed from the side, so joint angles can't be trusted. Reps are counted but not scored.");
  else if (setYaw > SIDE_WARN) warnings.push("The camera was well off side-on, so the error margins are wider than they need to be.");
  if (quality.tracked < 0.8) warnings.push(`Your arm was only clearly visible in ${Math.round(quality.tracked * 100)}% of the video.`);
  if (torsoLen < 90) warnings.push("You're small in the frame, which widens the error margins. Move the phone closer.");
  if (quality.fps < 10) warnings.push("Only a few frames a second could be read, so quick movements may be missed.");

  const base = { ok: true, len, unit, hasScale: !!cm, jointLen, side, dir, series, quality, warnings, exercise };
  const range = percentile(good, 0.95) - percentile(good, 0.05);
  if (range < exercise.minRange) return { ...base, ok: false, reason: "no-curls", reps: [], tips: [] };

  // ---------- reps ----------
  const turns = turningPoints(elbow, Math.max(exercise.minReversal, range * 0.35));
  if (turns[0]?.type === "min") warnings.push("The video starts part-way through a rep. That one isn't counted.");
  const reps = [];
  turns.forEach((turn, k) => {
    if (turn.type !== "min" || turns[k - 1]?.type !== "max") return;
    const from = turns[k - 1].i, top = turn.i;
    const next = turns[k + 1];
    const to = next ? next.i : elbow.reduce((last, v, i) => (v != null && i > top ? i : last), top);
    const inRep = (arr) => arr.slice(from, to + 1).filter((v) => v != null);
    const swing = (arr) => { const v = inRep(arr); return v.length < 4 ? null : percentile(v, 0.95) - percentile(v, 0.05); };
    const worstErr = (arr) => percentile(inRep(arr), 0.5);

    let gap = 0, last = t[from];
    for (let i = from; i <= to; i++) if (elbow[i] != null) { gap = Math.max(gap, t[i] - last); last = t[i]; }

    // If the clip stops mid-lowering, that part can't be timed.
    const cutShort = !next || (k + 1 === turns.length - 1 && to >= lastIndex(elbow) - 1 && elbow[from] - elbow[to] > 20);
    const rom = elbow[from] - elbow[top];

    // Phase boundaries, at 10% and 90% of the movement each way.
    const down = elbow[to] - elbow[top];
    let i1 = from, i2 = top, i3 = top, i4 = to;
    for (let i = from; i <= top; i++) if (elbow[i] != null && elbow[i] >= elbow[from] - rom * 0.1) i1 = i;
    for (let i = top; i > i1; i--) if (elbow[i] != null) { if (elbow[i] <= elbow[top] + rom * 0.1) i2 = i; else break; }
    for (let i = top; i <= to; i++) if (elbow[i] != null) { if (elbow[i] <= elbow[top] + rom * 0.1) i3 = i; else break; }
    for (let i = to; i > i3; i--) if (elbow[i] != null && elbow[i] >= elbow[to] - down * 0.1) i4 = i;
    const timed = quality.fps >= 8 && gap <= 0.4;
    const timeErr = 2 * dt + 0.05;
    const lift = timed ? t[i2] - t[i1] : null;
    const hold = timed && !cutShort ? t[i3] - t[i2] : null;
    const lower = timed && !cutShort ? t[i4] - t[i3] : null;

    const startY = shoulderY[from];
    const lifted = inRep(shoulderY).map((y) => (startY - y) * len);
    const rise = startY == null || lifted.length < 4 ? null : Math.max(0, percentile(lifted, 0.95));
    const up = speed.slice(from, top + 1).filter((v) => v != null);
    const peak = up.length > 3 ? percentile(up, 0.98) : null;

    const sway = swing(torso), drift = swing(shoulder);
    const read = {
      stretch: [elbow[from], elbowErr[from]],
      squeeze: [elbow[top], elbowErr[top]],
      drift: [drift, drift == null ? null : worstErr(shoulderErr)],
      sway: [sway, sway == null ? null : worstErr(torsoErr)],
      rise: [rise, jointLen],
      lift: [lift, timeErr],
      hold: [hold, timeErr],
      lower: [lower, timeErr],
    };
    // When in the video each check can be decided, so the page can fill it in live.
    const readyAt = { stretch: t[i1], squeeze: t[i3], lift: t[i2], hold: t[i3], lower: t[i4] };
    const checks = exercise.checks.map((base) => {
      const c = base.arm ? { ...base, unit, limit: base.arm * armLen * len } : base;
      const [value, err] = read[c.id];
      return { ...c, value, err, readyAt: readyAt[c.id] ?? t[to], verdict: sideOn || c.unit === "s" ? judge(c, value, err) : "unseen" };
    });
    const sum = (...vs) => checks.filter((c) => vs.includes(c.verdict)).reduce((a, c) => a + c.weight, 0);
    const low = sum("good"), open = sum("unclear", "unseen");
    const bending = sway != null && sway > 35;
    reps.push({
      start: t[from], top: t[top], end: t[to], rom, checks,
      phases: { curl: t[i1], squeeze: t[i2], lower: t[i3], done: t[i4] },
      peak, peakErr: peak == null ? null : Math.max(0.05, peak * (scaleErr + ERR.speed)),
      score: !sideOn || sum("unseen") > 50 ? null : { low, high: low + open },
      unsure: gap > 0.4 ? "Tracking dropped out during this rep." : rom < exercise.minReversal + ERR.elbowFloor + 5 ? "Small movement, may not be a full rep." : null,
      counted: !bending,
      skipped: bending ? "Looks like picking up or putting down the weight." : null,
    });
  });
  if (!reps.length) return { ...base, ok: false, reason: "no-curls", reps, tips: [] };
  return { ...base, reps };
}

function lastIndex(v) { for (let i = v.length - 1; i >= 0; i--) if (v[i] != null) return i; return -1; }

// ---------- set summary ----------
const HELP = {
  stretch: { fix: "Lower until your arm is nearly straight before the next rep. You're stopping short.", good: "Good stretch at the bottom." },
  squeeze: { fix: "Bring the weight higher. You're stopping before the top.", good: "Full curl at the top." },
  drift: { fix: "Keep your elbow pinned by your side. It's swinging forward and your shoulder is helping.", good: "Upper arm stays still." },
  sway: { fix: "Stop rocking your body to lift the weight. Brace, or go lighter.", good: "No body swing." },
  rise: { fix: "Keep your shoulder down. You're shrugging the weight up.", good: "Shoulder stays down." },
  lift: { fix: "Curl it up slower. You're throwing the weight.", good: "Smooth on the way up." },
  hold: { fix: "Pause and squeeze for a moment at the top.", good: "Good squeeze at the top." },
  lower: { fix: "Lower it slower. Count two seconds on the way down.", good: "Lowering is under control." },
};
const list = (n) => (n.length < 2 ? `${n[0]}` : `${n.slice(0, -1).join(", ")} and ${n[n.length - 1]}`);

export function summarise(result) {
  const reps = result.reps.map((r, i) => ({ ...r, n: i + 1 })).filter((r) => r.counted);
  const scored = reps.filter((r) => r.score);
  // Averages are widened to the nearest 5: finer steps would mean nothing.
  const score = scored.length
    ? { low: Math.floor(mean(scored.map((r) => r.score.low)) / 5) * 5, high: Math.ceil(mean(scored.map((r) => r.score.high)) / 5) * 5 }
    : null;
  const tips = [], good = [], unclear = [];
  if (reps.length) {
    for (const c of result.exercise.checks) {
      const by = (v) => reps.filter((r) => r.checks.find((x) => x.id === c.id).verdict === v).map((r) => r.n);
      const bad = by("fix"), fine = by("good"), open = by("unclear"), unseen = by("unseen");
      if (bad.length) tips.push({ id: c.id, text: HELP[c.id].fix, where: bad.length === reps.length ? (reps.length > 1 ? "Every rep" : "This rep") : `Rep${bad.length > 1 ? "s" : ""} ${list(bad)}`, rank: c.weight * bad.length });
      else if (fine.length > reps.length / 2) good.push(HELP[c.id].good);
      if (open.length) unclear.push({ label: c.label, count: open.length, total: reps.length, kind: "close" });
      if (unseen.length && result.quality.sideOn) unclear.push({ label: c.label, count: unseen.length, total: reps.length, kind: "unseen" });
    }
    tips.sort((a, b) => b.rank - a.rank);
    if (result.quality.sideOn && reps.length >= 6) {
      const k = Math.floor(reps.length / 3);
      const change = mean(reps.slice(0, k).map((r) => r.rom)) - mean(reps.slice(-k).map((r) => r.rom));
      if (change > ERR.repToRep * 2) tips.push({ id: "fade", text: `Your reps got shorter by roughly ${Math.round(change / 5) * 5}° by the end. End the set there, or drop the weight.`, where: "Late reps" });
    }
  }
  return { count: reps.length, unsure: reps.filter((r) => r.unsure).length, score, tips, good, unclear };
}

// One line about the rep on screen, from the checks decided so far.
const CALL = {
  stretch: (v) => `Started at ${v}, straighten your arm first`,
  squeeze: (v) => `Stopped at ${v}, bring it higher`,
  drift: (v) => `Upper arm swings ${v}, pin your elbow`,
  sway: (v) => `Torso swings ${v}, keep your body still`,
  rise: (v) => `Shoulder lifts ${v}, keep it down`,
  lift: (v) => `Up in ${v}, slow it down`,
  hold: (v) => `Only ${v} at the top, pause and squeeze`,
  lower: (v) => `Down in ${v}, take two seconds`,
};
export const show = (v, unit) => (unit === "s" ? v.toFixed(1) + " s" : Math.round(v) + unit);
export function callout(checks) {
  const worst = checks.filter((c) => c.verdict === "fix").sort((a, b) => b.weight - a.weight)[0];
  return worst ? CALL[worst.id](show(worst.value, worst.unit)) : null;
}
