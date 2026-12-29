// A 3D stick lifter with known joint angles, projected to a camera at a chosen
// angle off side-on. Gives the tests a ground truth.
const R = Math.PI / 180;
export function lifter({ reps, fps = 20, yaw = 0, noise = 0, face = 1, seed = 1, lead = 0.6, vis = 0.98, height = 1280, width = 720, scale = 1 }) {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-9)) * Math.cos(2 * Math.PI * rnd());
  const keys = []; // [t, elbow, shoulder, torso, shrug]
  let t = 0;
  const key = (d, e, sh = 0, to = 0, up = 0) => { t += d; keys.push([t, e, sh, to, up]); };
  key(0, reps[0].bottom0 ?? reps[0].bottom); key(lead, reps[0].bottom0 ?? reps[0].bottom);
  for (const r of reps) {
    key(r.up ?? 1, r.top, r.drift ?? 0, r.sway ?? 0, r.shrug ?? 0); key(r.hold ?? 0.25, r.top, r.drift ?? 0, r.sway ?? 0, r.shrug ?? 0);
    key(r.down ?? 2, r.bottom, 0, 0); key(0.3, r.bottom, 0, 0);
  }
  const at = (x) => {
    let i = keys.findIndex((k) => k[0] >= x); if (i < 1) i = 1;
    const [a, b] = [keys[i - 1], keys[i]], u = Math.max(0, Math.min(1, (x - a[0]) / (b[0] - a[0] || 1)));
    const e = (1 - Math.cos(Math.PI * u)) / 2;
    return a.map((v, j) => v + (b[j] - v) * e);
  };
  const frames = [];
  const T = 260 * scale, A = 150 * scale, W = 180 * scale;
  for (let x = 0; x <= t; x += 1 / fps) {
    const [, el, sh, to, shrug] = at(x);
    // X forward, Y down, Z toward the camera. Right side is nearer when facing right.
    const hip = [0, 0], sho = [Math.sin(to * R) * T, -Math.cos(to * R) * T - shrug * scale];
    const ua = (sh - to) * R; // upper arm from straight down
    const elb = [sho[0] + Math.sin(ua) * A, sho[1] + Math.cos(ua) * A];
    const fa = ua + (180 - el) * R;
    const wri = [elb[0] + Math.sin(fa) * A, elb[1] + Math.cos(fa) * A];
    const P = (p, z) => ({ x: (width / 2 + face * (p[0] * Math.cos(yaw * R) + z * Math.sin(yaw * R)) + gauss() * noise) / width, y: (height / 2 + p[1] + gauss() * noise) / height, visibility: z > 0 ? vis : 0.4 });
    const lm = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, visibility: 0.9 }));
    const near = face > 0 ? 0 : 1; // landmark parity: even = right
    const put = (i, p) => { const r = i + 1; lm[near ? i : r] = P(p, W / 2); lm[near ? r : i] = P(p, -W / 2); };
    put(11, sho); put(13, elb); put(15, wri); put(23, hip); put(25, [0, 222 * scale]); put(27, [0, 443 * scale]);
    frames.push({ t: x, lm });
  }
  return { frames, width, height };
}
