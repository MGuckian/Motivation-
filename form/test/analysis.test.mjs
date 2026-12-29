// Run: node --test form/test/*.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { analyse, summarise, judge, CURL } from "../analysis.js";
import { lifter } from "./synthetic.mjs";

const run = (o, extra) => { const v = lifter(o); return analyse(v.frames, { ...v, ...extra }); };
const times = (n, r) => Array.from({ length: n }, () => ({ ...r }));
const GOOD = { bottom: 168, top: 45, drift: 5, sway: 0, up: 1, down: 2.2 };
const verdict = (rep, id) => rep.checks.find((c) => c.id === id).verdict;
const value = (rep, id) => rep.checks.find((c) => c.id === id).value;

test("clean set: right count, full marks, angles close to truth", () => {
  for (const face of [1, -1]) {
    const r = run({ reps: times(8, GOOD), noise: 2, face });
    assert.equal(r.reps.length, 8);
    assert.equal(r.side, face > 0 ? "R" : "L");
    for (const rep of r.reps) {
      assert.deepEqual(rep.score, { low: 100, high: 100 }, JSON.stringify(rep.checks));
      assert.ok(Math.abs(value(rep, "squeeze") - 45) < 5);
      assert.ok(Math.abs(value(rep, "stretch") - 168) < 6);
    }
    assert.equal(summarise(r).tips.length, 0);
  }
});

test("each fault is caught by its own check only", () => {
  const cases = { stretch: { bottom: 125, bottom0: 125 }, squeeze: { top: 88 }, drift: { drift: 45 }, sway: { sway: -22 }, lower: { down: 0.6, hold: 0.7 }, rise: { shrug: 45 }, lift: { up: 0.25, hold: 0.7 }, hold: { top: 45, hold: 0, up: 0.45, down: 1.0 } };
  for (const [id, fault] of Object.entries(cases)) {
    const r = run({ reps: times(5, { ...GOOD, ...fault }), noise: 1, fps: 30 });
    assert.equal(r.reps.length, 5, id);
    for (const rep of r.reps) for (const c of rep.checks) {
      if (c.id === id) assert.equal(c.verdict, "fix", `${id} ${c.value}±${c.err}`);
      // Bouncing off the top means coming down fast too, so that pair may both fire.
      else if (!(id === "hold" && c.id === "lower")) assert.notEqual(c.verdict, "fix", `${id} also failed ${c.id} ${c.value}±${c.err}`);
    }
    assert.ok(summarise(r).tips.some((x) => x.id === id), id);
  }
});

test("a reading inside the error is unclear and turns the score into a range", () => {
  const r = run({ reps: times(4, { ...GOOD, bottom: 153, bottom0: 153 }), noise: 1 });
  for (const rep of r.reps) {
    assert.equal(verdict(rep, "stretch"), "unclear");
    assert.deepEqual(rep.score, { low: 80, high: 100 });
  }
  const s = summarise(r);
  assert.equal(s.tips.length, 0);
  assert.equal(s.unclear[0].count, 4);
});

test("elbow error is never claimed to be better than the published figure", () => {
  const r = run({ reps: times(3, GOOD) });
  for (const e of r.series.elbowErr) if (e != null) assert.ok(e >= 10);
});

test("error grows off side-on, with a hidden joint, and when small in frame", () => {
  const e = (o) => run({ reps: times(3, GOOD), ...o }).quality.elbowErr;
  assert.ok(e({ yaw: 35 }) > e({}) + 1);
  assert.ok(e({ vis: 0.6 }) > e({}) + 1);
  assert.ok(e({ scale: 0.2 }) > e({}) + 1);
});

test("filmed from the front: counts nothing as scored", () => {
  const r = run({ reps: times(5, GOOD), yaw: 70, noise: 1 });
  assert.equal(r.quality.sideOn, false);
  for (const rep of r.reps) assert.equal(rep.score, null);
  assert.equal(summarise(r).score, null);
});

test("partial reps still count; standing still and empty clips don't", () => {
  const r = run({ reps: [...times(4, GOOD), { ...GOOD, top: 95 }, GOOD], noise: 2 });
  assert.equal(r.reps.length, 6);
  assert.equal(verdict(r.reps[4], "squeeze"), "fix");
  assert.equal(run({ reps: times(3, { ...GOOD, top: 160 }), noise: 2 }).reason, "no-curls");
  assert.equal(analyse(Array.from({ length: 50 }, (_, i) => ({ t: i / 20, lm: null })), { width: 720, height: 1280 }).reason, "nobody");
});

test("tracking dropout marks the rep unsure instead of hiding it", () => {
  const v = lifter({ reps: times(4, GOOD), noise: 1 });
  for (const f of v.frames) if (f.t > 5.0 && f.t < 5.7) f.lm = null;
  const r = analyse(v.frames, v);
  assert.equal(r.reps.length, 4);
  assert.equal(r.reps.filter((x) => x.unsure).length, 1);
});

test("clip that ends at the top: last rep counted, lowering not judged", () => {
  const v = lifter({ reps: times(3, GOOD), noise: 1 });
  const cut = v.frames.filter((f) => f.t < 0.6 + 2 * 3.75 + 1.2);
  const r = analyse(cut, v);
  assert.equal(r.reps.length, 3);
  assert.equal(verdict(r.reps[2], "lower"), "unseen");
  assert.equal(verdict(r.reps[2], "stretch"), "good");
});

test("bending to put the weight down is not counted by default", () => {
  const r = run({ reps: [...times(4, GOOD), { ...GOOD, sway: 60, top: 80 }], noise: 1 });
  assert.equal(summarise(r).count, 4);
});

test("fading range is reported, steady range isn't", () => {
  const fade = Array.from({ length: 9 }, (_, i) => ({ ...GOOD, top: 40 + i * 5 }));
  assert.ok(summarise(run({ reps: fade, noise: 1 })).tips.some((x) => x.id === "fade"));
  assert.ok(!summarise(run({ reps: times(9, GOOD), noise: 2 })).tips.some((x) => x.id === "fade"));
});

test("judge: boundaries", () => {
  const c = CURL.checks[0];
  assert.equal(judge(c, 161, 10), "good");
  assert.equal(judge(c, 160, 10), "unclear");
  assert.equal(judge(c, 139, 10), "fix");
  assert.equal(judge(c, null, null), "unseen");
});

test("height gives cm and hand speed close to truth; without it there is no speed", () => {
  // The stick lifter is 260px shoulder to hip = 0.288 of height, so 175 cm = 903px.
  const r = run({ reps: times(4, GOOD), noise: 0.5, fps: 30 }, { heightCm: 175 });
  const truth = ((123 * Math.PI) / 180) * (Math.PI / 2) * (150 * 1.25) * (175 / 903) / 100; // peak of a 1 s eased curl
  for (const rep of r.reps) assert.ok(Math.abs(rep.peak - truth) < rep.peakErr, `${rep.peak} vs ${truth} ±${rep.peakErr}`);
  const none = run({ reps: times(4, GOOD) });
  assert.equal(none.reps[0].peak, null);
  assert.equal(none.unit, "%");
});

test("phases are in order and each check is ready inside its rep", () => {
  for (const rep of run({ reps: times(4, GOOD), noise: 1 }).reps) {
    const { curl, squeeze, lower, done } = rep.phases;
    assert.ok(rep.start <= curl && curl < squeeze && squeeze <= lower && lower < done && done <= rep.end);
    for (const c of rep.checks) assert.ok(c.readyAt >= rep.start && c.readyAt <= rep.end);
  }
});
