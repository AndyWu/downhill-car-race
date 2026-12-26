// Deterministic raycast-suspension vehicle model. Fixed step (60 Hz, 2 internal substeps).
// Forward is -Z in local space. Y up. Position == centre of mass == chassis origin (axle height).
import * as THREE from 'three';

const G = 9.81;
const RHO = 1.2;
const PADDLE_DV = 0.22; // m/s per full stroke at standstill
const PADDLE_V0 = 9;   // speed at which a stroke is worth half
// Flat closed circuits (flags.flat): no hill to coast on, so asphalt rolls freely and strokes keep their bite at speed.
const FLAT_ROLL = 0.45;
const FLAT_V0 = 12;
const MUD_ROLL = 0.045;   // extra rolling-resistance coefficient at drag = 1 (mud)
const MUD_VISC = 0.12;    // speed-proportional deceleration (1/s) per unit drag
export const STATE_FLOATS = 20;

const DEFAULT_SPEC = {
  mass: 95, dragCoef: 0.85, frontalArea: 0.6, rollingResist: 0.014, gripMul: 1,
  steerLock: 0.5, steerRate: 3.0, paddleEfficiency: 1, brakeForce: 400,
  suspension: { stiffness: 0, damping: 0, travel: 0.22 },
  wheelRadius: 0.28, wheelBase: 1.7, trackWidth: 0.95,
};

// ---- deterministic value noise (no Math.random anywhere in the sim) ----
function hash2(ix, iz) {
  let h = (ix * 374761393 + iz * 668265263) | 0;
  h = (h ^ (h >>> 13)) * 1274126177 | 0;
  h = h ^ (h >>> 16);
  return (h >>> 0) / 4294967295;
}
function noise2(x, z) {
  const ix = Math.floor(x), iz = Math.floor(z);
  let fx = x - ix, fz = z - iz;
  fx = fx * fx * (3 - 2 * fx); fz = fz * fz * (3 - 2 * fz);
  const a = hash2(ix, iz), b = hash2(ix + 1, iz), c = hash2(ix, iz + 1), d = hash2(ix + 1, iz + 1);
  return a + (b - a) * fx + (c - a) * fz + (a - b - c + d) * fx * fz;
}

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const fin = (v, d = 0) => (Number.isFinite(v) ? v : d);

// scratch
const _fwd = new THREE.Vector3(), _right = new THREE.Vector3(), _up = new THREE.Vector3();
const _anchor = new THREE.Vector3(), _cp = new THREE.Vector3(), _r = new THREE.Vector3();
const _vp = new THREE.Vector3(), _f = new THREE.Vector3(), _s = new THREE.Vector3();
const _F = new THREE.Vector3(), _T = new THREE.Vector3(), _tmp = new THREE.Vector3(), _tmp2 = new THREE.Vector3();
const _nSum = new THREE.Vector3(), _fw = new THREE.Vector3(), _fc = new THREE.Vector3();
const _q = new THREE.Quaternion(), _dq = new THREE.Quaternion(), _wl = new THREE.Vector3();
const _qi = new THREE.Quaternion(), _ws = new THREE.Vector3();
const _gn = new THREE.Vector3(), _ax = new THREE.Vector3(), _qr = new THREE.Quaternion();

const _yAxis = new THREE.Vector3(0, 1, 0);
export function createVehicleBody(specIn, world, opts = {}) {
  const spec = { ...DEFAULT_SPEC, ...(specIn || {}) };
  spec.suspension = { ...DEFAULT_SPEC.suspension, ...((specIn && specIn.suspension) || {}) };
  const m = clamp(fin(spec.mass, 95), 20, 2000);
  const r = clamp(fin(spec.wheelRadius, 0.28), 0.1, 1);
  const rf = clamp(fin(spec.wheelRadiusFront, r), 0.1, 1);
  const travel = clamp(Math.max(fin(spec.suspension.travel, 0.22), 0.1), 0.1, 0.6); // contact reach is never below 10 cm, so tiny-travel trucks don't leave the ground on every bump
  const hx = spec.trackWidth / 2, hz = spec.wheelBase / 2, ay = travel * 0.5;
  const anchors = [
    new THREE.Vector3(-hx, ay, -hz), new THREE.Vector3(hx, ay, -hz),
    new THREE.Vector3(-hx, ay, hz), new THREE.Vector3(hx, ay, hz),
  ];
  // spring: static compression = half travel
  const kAuto = (m * G / 4) / (travel * 0.5);
  const kS = spec.suspension.stiffness >= 1500 && spec.suspension.stiffness < 2e6 ? spec.suspension.stiffness : kAuto;
  const cAuto = 2 * 0.45 * Math.sqrt(kS * m / 4);
  const cS = spec.suspension.damping >= 20 && spec.suspension.damping < 2e5 ? spec.suspension.damping : cAuto;
  const bw = spec.trackWidth + 0.3, bl = spec.wheelBase + 1.0, bh = 0.9;
  const I = new THREE.Vector3(m / 12 * (bh * bh + bl * bl), m / 12 * (bw * bw + bl * bl), m / 12 * (bw * bw + bh * bh)); // x,y,z
  const Iinv = new THREE.Vector3(1 / I.x, 1 / I.y, 1 / I.z);
  const grip = clamp(fin(spec.gripMul, 1), 0.3, 2);
  const crr = clamp(fin(spec.rollingResist, 0.014), 0.001, 0.2);
  const cdA = 0.5 * RHO * clamp(fin(spec.dragCoef, 0.85), 0.05, 3) * clamp(fin(spec.frontalArea, 0.6), 0.05, 5);
  const lock = clamp(fin(spec.steerLock, 0.5), 0.1, 1.0);
  const sRate = clamp(fin(spec.steerRate, 3), 0.5, 12);
  const brakeMax = clamp(fin(spec.brakeForce, 400), 50, 5000);
  const paddleEff = clamp(fin(spec.paddleEfficiency, 1), 0.1, 3);

  const state = {
    position: new THREE.Vector3(), quaternion: new THREE.Quaternion(), velocity: new THREE.Vector3(),
    angularVelocity: new THREE.Vector3(), speed: 0, forwardSpeed: 0, s: 0, lateral: 0,
    steerAngle: 0, steerNorm: 0, paddleL: 0, paddleR: 0, handbrake: 0, reverse: false,
    bump: 0, slip: 0, draft: 0, jt: 0, judder: 0, maxS: 0, mudCoat: 0, wetHit: 0, mudHit: 0, airborne: false, upsideDown: 0, surface: 'dirt',
    wheelContacts: [0, 1, 2, 3].map(() => ({ contact: false, compression: 0, load: 0, surface: 'dirt', slip: 0, steer: 0 })),
  };
  state.quaternion.identity();
  const lastLen = [travel * 0.5, travel * 0.5, travel * 0.5, travel * 0.5];
  const lastHad = [false, false, false, false];
  const good = { p: new THREE.Vector3(), q: new THREE.Quaternion() };
  let paddleCooldownL = 0, paddleCooldownR = 0;
  const hasWorld = !!world;
  const flatTrack = !!(world && world.flags && world.flags.flat);
  const cornTrack = !!(world && world.trackId === 'corn'), CORN_ALIGN = 3.0, CORN_AWAY = 0.4;
  const wallStop = !!(world && world.flags && world.flags.wallSurface);   // circuit: 'wall' surfaces are barriers, not ramps
  const crrEff = flatTrack ? crr * FLAT_ROLL : crr;
  const padV0 = flatTrack ? FLAT_V0 : PADDLE_V0;

  function ground(x, z) {
    const surf = world.surfaceAt(x, z) || {};
    const bump = clamp(fin(surf.bump), 0, 1);
    let h = world.heightAt(x, z);
    if (bump > 0) {
      const a = noise2(x * 2.3, z * 2.3) * 2 - 1, b = noise2(x * 6.1 + 17, z * 6.1) * 2 - 1;
      h += bump * 0.075 * (a * Math.abs(a) + 0.5 * b);
    }
    return { h: fin(h), surf, bump };
  }

  function applyForce(F, point) {
    _F.add(F);
    _tmp2.copy(point).sub(state.position).cross(F);
    _T.add(_tmp2);
  }

  function substep(h, inp) {
    const p = state.position, v = state.velocity, w = state.angularVelocity, q = state.quaternion;
    _fwd.set(0, 0, -1).applyQuaternion(q); _right.set(1, 0, 0).applyQuaternion(q); _up.set(0, 1, 0).applyQuaternion(q);
    _F.set(0, -m * G, 0); _T.set(0, 0, 0);
    const speed = v.length();
    const hb = state.handbrake;
    let contacts = 0; _nSum.set(0, 0, 0);
    let slipMax = 0, bumpMax = 0, wallN = 0, cornN = 0;

    for (let i = 0; i < 4; i++) {
      const wc = state.wheelContacts[i];
      _anchor.copy(anchors[i]).applyQuaternion(q).add(p);
      const g = hasWorld ? ground(_anchor.x, _anchor.z) : { h: -1e4, surf: {}, bump: 0 };
      const n = hasWorld ? world.normalAt(_anchor.x, _anchor.z) : _tmp.set(0, 1, 0);
      const nx = fin(n.x), ny = fin(n.y, 1), nz = fin(n.z);
      const nl = Math.hypot(nx, ny, nz) || 1;
      _ws.set(nx / nl, ny / nl, nz / nl); // ground normal
      const d = _anchor.y - g.h;
      const un = Math.max(_up.dot(_ws), 0.3);
      const t = (d * _ws.y) / un;
      const rw = i < 2 ? rf : r;
      const len = t - rw;
      wc.contact = false; wc.load = 0; wc.slip = 0;
      if (len > travel || d < -2) { wc.compression = 0; lastHad[i] = false; lastLen[i] = travel; continue; }
      const comp = travel - len;
      let rate = 0;
      if (lastHad[i]) rate = clamp((lastLen[i] - len) / h, -12, 12);
      lastLen[i] = len; lastHad[i] = true;
      let N = kS * comp + cS * rate;
      if (comp > travel) N += kS * 3 * (comp - travel);
      N = clamp(N, 0, 8 * m * G);
      if (N <= 0) { wc.compression = clamp(comp / travel, 0, 1.5); continue; }
      wc.contact = true; wc.compression = clamp(comp / travel, 0, 1.5); wc.load = N; wc.surface = g.surf.type || 'dirt';
      contacts++; _nSum.add(_ws); if (wallStop && wc.surface === 'wall') wallN++; else if (wallStop && wc.surface === 'corn') cornN++;
      bumpMax = Math.max(bumpMax, Math.abs(rate) * (0.3 + g.bump));
      // contact point & velocity
      _cp.copy(_anchor).addScaledVector(_up, -t);
      _r.copy(_cp).sub(p);
      _vp.copy(w).cross(_r).add(v);
      // tangent basis
      _f.copy(_fwd).addScaledVector(_ws, -_fwd.dot(_ws));
      if (_f.lengthSq() < 1e-6) _f.copy(_up).cross(_ws).cross(_ws).negate();
      _f.normalize();
      if (i < 2) {
        const a = state.steerAngle, ca = Math.cos(a), sa = Math.sin(a);
        _tmp.copy(_ws).cross(_f); // left
        _f.multiplyScalar(ca).addScaledVector(_tmp, -sa).normalize();
      }
      _s.copy(_f).cross(_ws).normalize(); // right
      const vf = _vp.dot(_f), vs = _vp.dot(_s);
      const surf = g.surf;
      const mu = clamp(fin(surf.friction, 0.8), 0.05, 1.3) * grip;
      const rear = i >= 2;
      const muLat = rear ? mu * (1 - 0.45 * hb) : mu;
      const maxF = mu * N, maxFlat = muLat * N;
      const mEff = m / 4;
      // longitudinal
      let Fx = -crrEff * N * Math.tanh(vf * 4);
      if (rear && hb > 0.01) {
        const lockF = clamp(-vf * mEff / h * 0.5, -brakeMax * 0.75 * hb, brakeMax * 0.75 * hb);
        const lockCap = 0.97 - clamp((speed - 7) / 22, 0, 0.4); // locking the rears flat-out at speed spins you; slow down first
        Fx += clamp(lockF, -maxF * lockCap * hb, maxF * lockCap * hb);
      }
      // lateral
      let Fs = clamp(-vs * mEff / h * 0.5, -maxFlat, maxFlat);
      // friction circle
      const tot = Math.hypot(Fx, Fs), lim = Math.max(maxF, 1e-3);
      if (tot > lim) { Fx *= lim / tot; Fs *= lim / tot; }
      wc.slip = Math.abs(vs);
      slipMax = Math.max(slipMax, Math.abs(vs));
      _tmp.copy(_f).multiplyScalar(Fx).addScaledVector(_s, Fs);
      // surface drag (mud etc.): world drag is dimensionless 0..1 (mud = 1)
      const sd = Math.pow(clamp(fin(surf.drag), 0, 1.5), 1.6);
      if (sd > 0) {
        // applied at the centre of mass (not the tyre) so a half-in/half-out patch slows the car without yawing it
        _tmp2.copy(_f).multiplyScalar(-sd * MUD_ROLL * N * Math.tanh(vf * 3) - sd * mEff * MUD_VISC * vf).addScaledVector(_s, -sd * mEff * MUD_VISC * 0.5 * vs);
        _F.add(_tmp2);
      }
      _tmp.addScaledVector(_ws, N);
      applyForce(_tmp, _cp);
    }

    // barrier / tyre wall: a sideways stop, never a ramp (kill the outward velocity with a little bounce, no upward launch)
    if (wallN > 0 && world.track && world.track.sampleAt) {
      const rt = world.track.sampleAt(Math.max(0, state.s)).right;
      if (rt) {
        const sg = state.lateral >= 0 ? 1 : -1, vo = (v.x * rt.x + v.z * rt.z) * sg;
        if (vo > 0) { v.x -= rt.x * sg * vo * 1.2; v.z -= rt.z * sg * vo * 1.2; }
        if (vo > -0.5) { v.x -= rt.x * sg * 0.6 * h * 6; v.z -= rt.z * sg * 0.6 * h * 6; }   // gentle push back toward the lane
        if (v.y > 0) v.y = 0;
        if (world.flags.noStuckRescue) { const sc = 1 - 1.1 * h; v.x *= sc; v.z *= sc; }   // speedway only: scraping a barrier scrubs speed (about 60 %/s) so a flat-out hairpin costs time; corn/village keep theirs
        // swing the nose along the wall (a wall hit must not spin the cart round or bleed its speed)
        const tg = world.track.sampleAt(Math.max(0, state.s)).tangent;
        _fwd.set(0, 0, -1).applyQuaternion(q);
        const tl = Math.hypot(tg.x, tg.z), fl = Math.hypot(_fwd.x, _fwd.z);
        if (tl > 0.01 && fl > 0.01) {
          let da = Math.atan2(-tg.z, tg.x) - Math.atan2(-_fwd.z, _fwd.x);
          da = Math.atan2(Math.sin(da), Math.cos(da));
          _dq.setFromAxisAngle(_yAxis, da * Math.min(1, h * 5));
          q.premultiply(_dq).normalize();
          w.y *= 0.9;
        }
      }
    }
    // rubbing the corn: swing the nose back along the lane (about 3 deg/s away from the wall, plus a gentle align) so a paddling cart re-centres itself
    state._cornN = cornN; state._cornAge = cornN > 0 ? 0 : (state._cornAge == null ? 99 : state._cornAge) + h;
    if (cornN > 0 && world.track && world.track.sampleAt && state.s > 3) {
      const tgc = world.track.sampleAt(Math.max(0, state.s)).tangent;
      _fwd.set(0, 0, -1).applyQuaternion(q);
      const tl = Math.hypot(tgc.x, tgc.z), fl = Math.hypot(_fwd.x, _fwd.z);
      if (tl > 0.01 && fl > 0.01 && v.x * _fwd.x + v.z * _fwd.z > -0.5) {
        let da = Math.atan2(-tgc.z, tgc.x) - Math.atan2(-_fwd.z, _fwd.x);
        da = Math.atan2(Math.sin(da), Math.cos(da));
        const sg = state.lateral >= 0 ? 1 : -1;
        const deep = cornTrack && !state.aiCart && Math.abs(state.lateral) - ((world.track.sampleAt(Math.max(0, state.s)).width || 3.5) / 2) > 0.35;   // corn: a wheel well into the corn swings the nose back much harder (held lock must not pin the cart there)
        _dq.setFromAxisAngle(_yAxis, clamp(da, -0.5, 0.5) * Math.min(1, h * (deep ? CORN_ALIGN : 1.2)) + sg * (deep ? CORN_AWAY : 0.07) * h);   // ~4 deg/s away from the wall (round 6's ~11 deg/s fought the player's steering)
        q.premultiply(_dq).normalize();
      }
    }
    // corn only, human-driven carts only (AI carts set state.aiCart in think(): in a dense pack the push only makes them bump each other more): the lane is one cart wide, so a wheel that is more than ~0.35 m into the corn is eased back toward the lane (a push that grows with depth, capped at ~2.5 m/s of inward drift):
    // a cart held against the wall slides back out instead of crawling along it, and a nose-in cart is shoved sideways off the corn rather than pinned there
    if (cornTrack && !state.aiCart && (cornN > 0 || wallN > 0) && world.track && world.track.sampleAt && state.s > 3) {
      const sc = world.track.sampleAt(Math.max(0, state.s)), rc = sc.right;
      if (rc) {
        const sg = state.lateral >= 0 ? 1 : -1, depth = Math.abs(state.lateral) - (sc.width || 3.5) / 2;
        if (depth > 0.35) {
          const vin = -(v.x * rc.x + v.z * rc.z) * sg;   // inward speed (toward the lane centre)
          const dl = Math.min(1, Math.max(0, ((state._deepT || 0) - 1.5) / 1.0));   // held in the corn for > 1.5 s: ramp the push firmly (a wheel held hard over must not sit 0.5 m in the leaves, bleeding speed)
          if (vin < 2.5 + 0.4 * dl) { const a = Math.min(9 + 3 * dl, 3.5 + 6 * (depth - 0.35) + 3 * dl) * h; v.x -= rc.x * sg * a; v.z -= rc.z * sg * a; }
        }
      }
    }
    // aero drag
    if (speed > 1e-3) _F.addScaledVector(v, -cdA * speed * (1 - 0.3 * state.draft));

    // paddles: impulse along ground heading
    const pL = clamp(fin(inp.paddleL), 0, 1), pR = clamp(fin(inp.paddleR), 0, 1);
    if ((pL > 0 || pR > 0)) {
      if (contacts >= 2 && hb < 0.5) {
        _fc.copy(_fwd).addScaledVector(_nSum, -_fwd.dot(_nSum) / Math.max(_nSum.lengthSq(), 1e-6)).normalize();
        const dir = state.reverse ? -1 : 1;
        const vf0 = v.dot(_fc) * dir;
        const dv = PADDLE_DV * paddleEff * (pL + pR) * (1 + 0.5 * clamp(1 - vf0 / 12, 0, 1)) / (1 + Math.pow(Math.max(vf0, 0) / padV0, 2));
        v.addScaledVector(_fc, dv * dir);
      }
    }
    if (cornTrack && state._pushT > 0) {   // post-rescue shove: ~3 m/s2 along the heading while slower than ~7 m/s, for 3 s
      state._pushT -= h;
      if (contacts >= 2 && hb < 0.5) { const vf = v.dot(_fwd); if (vf < 7) v.addScaledVector(_fwd, Math.min(3 * h, 7 - vf)); }
    }
    state.paddleL = Math.max(pL, state.paddleL - h * 4.5);
    state.paddleR = Math.max(pR, state.paddleR - h * 4.5);

    // integrate linear
    v.addScaledVector(_F, h / m);
    if (v.length() > 70) v.setLength(70);
    p.addScaledVector(v, h);
    // angular (local-frame inertia)
    _qi.copy(q).invert();
    _wl.copy(_T).applyQuaternion(_qi);
    _wl.set(_wl.x * Iinv.x, _wl.y * Iinv.y, _wl.z * Iinv.z).applyQuaternion(q);
    w.addScaledVector(_wl, h);
    w.multiplyScalar(1 - Math.min(0.25 * h, 0.5));
    if (w.length() > 14) w.setLength(14);
    if (hasWorld) selfRight(h, contacts);
    _dq.set(w.x, w.y, w.z, 0).multiply(q);
    q.set(q.x + 0.5 * h * _dq.x, q.y + 0.5 * h * _dq.y, q.z + 0.5 * h * _dq.z, q.w + 0.5 * h * _dq.w).normalize();
    if (hasWorld) noUpsideDown(h, contacts);

    // hard floor safety
    if (hasWorld) {
      const gh = fin(world.heightAt(p.x, p.z), p.y);
      if (p.y < gh + 0.08) { p.y = gh + 0.08; if (v.y < 0) v.y *= -0.1; }
    }
    state.airborne = contacts === 0;
    state.bump = Math.max(state.bump * (1 - 6 * h), clamp(bumpMax * 0.12, 0, 1));
    state.slip = slipMax;
  }

  // Anti-flip. High in the air the cart spins freely (jumps and air rotation are part of the fun);
  // on the ground, and while dropping back towards it, a gyro-like assist pulls the chassis upright
  // against the ground normal so it always lands on its wheels and never ends up on its roof.
  function groundInfo() {
    const p = state.position;
    const gh = fin(world.heightAt(p.x, p.z), p.y);
    const n = world.normalAt(p.x, p.z);
    _gn.set(fin(n.x), fin(n.y, 1), fin(n.z)).normalize();
    return p.y - gh;
  }
  function selfRight(h, contacts) {
    const w = state.angularVelocity, v = state.velocity;
    const above = groundInfo();
    _up.set(0, 1, 0).applyQuaternion(state.quaternion);
    const c = clamp(_up.dot(_gn), -1, 1), ang = Math.acos(c);
    let k, damp;
    if (contacts > 0) {
      // on the ground: free up to ~20 deg of body roll/pitch, then an increasingly stiff restoring spring
      const e = clamp((ang - 0.3) / 0.5, 0, 1);
      k = 110 * e; damp = 14 * e;
    } else {
      // in the air: nothing while high; ramps up as the cart falls back within ~3 m so it lands wheels-down
      const near = 1 - clamp((above - 1.0) / 2.5, 0, 1);
      const falling = v.y < 0.5 ? 1 : 0.25;
      const e = near * falling;
      k = 45 * e; damp = 6 * e;
    }
    if (k <= 0 && damp <= 0) return;
    _ax.copy(_up).cross(_gn);
    const sl = _ax.length();
    if (sl > 1e-5) w.addScaledVector(_ax.multiplyScalar(1 / sl), k * ang * h);
    else if (c < 0) { _ax.set(0, 0, -1).applyQuaternion(state.quaternion); w.addScaledVector(_ax, k * Math.PI * h); }
    // damp only the tumbling components (keep yaw about the ground normal free for spins and drifts)
    const wn = w.dot(_gn);
    _tmp2.copy(w).addScaledVector(_gn, -wn);
    w.addScaledVector(_tmp2, -Math.min(1, damp * h));
  }
  function noUpsideDown(h, contacts) {
    // hard guarantee: touching or about to touch the ground past ~80 deg of tilt -> rotate back towards upright
    const above = groundInfo();
    if (contacts === 0 && above > 1.4) return;
    const q = state.quaternion;
    _up.set(0, 1, 0).applyQuaternion(q);
    const c = _up.dot(_gn);
    if (c > 0.45) return;
    _qr.setFromUnitVectors(_up, _gn);
    const t = clamp(h * 8 + (c < -0.2 ? 0.08 : 0), 0, 1);
    _q.identity().slerp(_qr, t);
    q.premultiply(_q).normalize();
    const w = state.angularVelocity, wn = w.dot(_gn);
    _tmp2.copy(_gn).multiplyScalar(wn);
    w.lerp(_tmp2, clamp(h * 10, 0, 1));
    if (above < 0.35) state.position.y += 0.02;
  }

  function sanitize() {
    const p = state.position, v = state.velocity, w = state.angularVelocity, q = state.quaternion;
    if (![p.x, p.y, p.z, v.x, v.y, v.z, w.x, w.y, w.z, q.x, q.y, q.z, q.w].every(Number.isFinite) || Math.abs(p.y) > 1e5) {
      p.copy(good.p); q.copy(good.q); v.set(0, 0, 0); w.set(0, 0, 0);
      return false;
    }
    good.p.copy(p); good.q.copy(q);
    return true;
  }

  const body = {
    spec, state,
    reset(position, quaternion, velocity) {
      state.position.copy(position);
      state.quaternion.copy(quaternion || _q.identity());
      state.velocity.copy(velocity || _tmp.set(0, 0, 0));
      state.angularVelocity.set(0, 0, 0);
      state.steerAngle = 0; state.paddleL = state.paddleR = 0;
      state.stuck = state.pin = state.wrongWay = state._wc = state.upsideDown = 0; state.maxS = 0; state.wetHit = state.mudHit = 0; state.wetSteps = state.wetPeak = 0;
      lastHad.fill(false);
      if (cornTrack) {   // rescue / teleport: no stale progress buffer, pin / rub timers, wall contact or latch state (the cart was rescued twice in 0.2 s, and a chained test started dead)
        state._pwN = 0; state._pwA = 0; if (state._pwB) state._pwB.fill(0);
        state._rub = 0; state._cornN = 0; state._cornAge = 99; state._wAge = 99; state._edge = false; state._deepT = 0; state._prevLat = null; state._latV = 0; state._hN = 0;
        for (const c of state.wheelContacts) { c.contact = false; c.compression = 0; c.load = 0; c.slip = 0; }
        state.sinceRec = 0;
        const ls = state._lastSt || 0;   // a wheel still held hard over after a rescue: ignore that direction briefly so the cart is not driven straight back into the corn
        state._cLatch = Math.abs(ls) > 0.5 ? Math.sign(ls) : 0; state._cLatchT = 0; state._cLatchPost = true;
      }
      good.p.copy(state.position); good.q.copy(state.quaternion);
      this.updateTrack();
    },
    // teleports: the caller knows the intended unwrapped progress (project() uses it as hintS on closed circuits)
    setProgress(sv) { state.s = sv; state.maxS = sv; this.updateTrack(); },
    updateTrack() {
      if (world && world.track && world.track.project) {
        const pr = world.track.project(state.position, state.s);   // hintS: unwrapped progress (laps keep growing on closed circuits)
        if (pr) { state.s = fin(pr.s, state.s); state.lateral = fin(pr.lateral, state.lateral); if (state.s > state.maxS && state.s - state.maxS < 30) state.maxS = state.s; }
      }
    },
    step(dt, input = {}) {
      dt = clamp(fin(dt, 1 / 60), 0, 0.05);
      if (dt <= 0) return;
      const inp = input || {};
      state.draft = clamp(fin(inp.draft), 0, 1);
      state.reverse = !!inp.reverse;
      const hbT = clamp(fin(inp.handbrake), 0, 1);
      state.handbrake += (hbT - state.handbrake) * Math.min(1, dt * 14);
      // steering
      const sp = state.velocity.length();
      const steerScale = 1 / (1 + Math.pow(sp / 16, 2) * 0.7);
      let stIn = clamp(fin(inp.steer), -1, 1); const stRaw = stIn;
      if (cornTrack && !state.aiCart && state.s > 3 && (Math.abs(state.lateral) > 1.2 || state._cLatch || state._deepT > 0) && world.track && world.track.sampleAt) {   // corn latch: a wheel held hard into the corn is ignored (toward that side) while the cart is held there for > 1.5 s, or for ~2 s after a rescue, until it is released
        const sgL = state.lateral >= 0 ? 1 : -1, hwC = (world.track.sampleAt(Math.max(0, state.s)).width || 3.5) / 2, dpL = Math.abs(state.lateral) - hwC;
        state._deepT = dpL > 0.3 ? (state._deepT || 0) + dt : Math.max(0, (state._deepT || 0) - dt * 0.5);
        const dLat = state._prevLat == null ? 0 : (state.lateral - state._prevLat) / dt;
        if (!state._cLatch && state._deepT > 0.5 && stIn * sgL > 0.5) { state._cLatch = sgL; state._cLatchT = 0; state._cLatchPost = false; }
        if (state._cLatch) {
          state._cLatchT += dt;
          const held = stIn * state._cLatch;
          if (held < 0.25 || (state._cLatchPost && state._cLatchT > 3.2)) state._cLatch = 0;
          else {
            // the held direction is replaced by a gentle nudge (PD on the lateral offset) that brings the cart back to the lane EDGE on the held side and lets it ride there — it does not centre the cart (that read as the game taking the wheel)
            const edgeT = state._cLatch * Math.max(0, hwC - 0.65);
            const pd = clamp(-(0.45 * (state.lateral - edgeT) + 0.9 * dLat), -0.6, 0.6);
            const r = state._cLatchPost ? clamp((state._cLatchT - 1.0) / 2.0, 0, 1) : 0;
            stIn = stIn * r + pd * (1 - r);
          }
        }
      }
      if (cornTrack && !state.aiCart && !state._cLatch && Math.abs(stRaw) < 0.12 && state.s > 3 && world.track && world.track.sampleAt) {   // corn: a centred wheel (hands off / just escaped a nose-in) must not let the cart run on straight through a bay bend into the far wall: a light PD nudge keeps it ~1.7 m inside the edge of a bay (1 m in the lane)
        const hwH = (world.track.sampleAt(Math.max(0, state.s)).width || 3.5) / 2, dLatH = state._prevLat == null ? 0 : (state.lateral - state._prevLat) / dt, latP = state.lateral + 0.5 * dLatH, offH = Math.abs(latP) - Math.max(1.0, hwH - 1.7);
        if (offH > 0) { stIn = clamp(-Math.sign(latP) * 1.3 * offH - 0.4 * dLatH, -0.8, 0.8); state._hN = Math.sign(state.lateral); }
        else if (state._hN) {   // back inside the band: only straighten the cart (kill the inward drift) so it settles on the side it came from — never carry it through the middle to the far side
          if (Math.abs(dLatH) < 0.15 || dLatH * state._hN > 0 || state.lateral * state._hN < 0) state._hN = 0;
          else stIn = clamp(-0.9 * dLatH, -0.5, 0.5);
        }
      } else if (cornTrack) state._hN = 0;
      if (cornTrack && !state.aiCart) { state._latV = state._prevLat == null ? 0 : clamp((state.lateral - state._prevLat) / dt, -8, 8); state._prevLat = state.lateral; state._lastSt = stRaw; }   // (after the latch has run: _lastSt is the wheel as held, _prevLat feeds its lane-keeping nudge)
      if (cornTrack && !state.aiCart && state.s > 3 && Math.abs(state.lateral) > 0.8 && world.track && world.track.sampleAt) {   // corn: steering further into the corn gives way once a wheel is well in (a held full lock cannot dig the cart into the wall)
        const hwD = (world.track.sampleAt(Math.max(0, state.s)).width || 3.5) / 2, dLatD = state._latV * Math.sign(state.lateral);
        const dpt = Math.abs(state.lateral) + 0.3 * Math.max(0, dLatD) - hwD;   // 0.3 s look-ahead: a held wheel eases off just before the wall, so the first hit is a glancing one
        if (dpt > 0.15 && stIn * state.lateral > 0) stIn *= clamp(1 - 4 * (dpt - 0.15), 0, 1);
      }
      const tgt = stIn * lock * (0.35 + 0.65 * steerScale);
      const dA = sRate * dt;
      state.steerAngle += clamp(tgt - state.steerAngle, -dA, dA);
      state.steerNorm = state.steerAngle / lock;
      state.jt = (state.jt + dt * 2 * Math.PI * 12) % (2 * Math.PI * 1000);
      state.judder = state.handbrake * clamp(state.speed / 3, 0, 1);
      const sub = 2, h = dt / sub;
      for (let k = 0; k < sub; k++) {
        substep(h, k === 0 ? inp : { paddleL: 0, paddleR: 0 });
      }
      if (!sanitize()) { lastHad.fill(false); }
      const fw = _fwd.set(0, 0, -1).applyQuaternion(state.quaternion);
      state.forwardSpeed = state.velocity.dot(fw);
      state.speed = state.velocity.length();
      // upside-down detection / auto-recover
      _up.set(0, 1, 0).applyQuaternion(state.quaternion);
      state.upsideDown = _up.y < 0.25 && state.speed < 3 ? state.upsideDown + dt : 0;
      if (state.upsideDown > 2.0 && !this.noRecover) this.recover();
      // stuck (wedged on a rock / facing uphill with no momentum) for 5 s: lift back onto the road, a few metres on
      state.stuck = state.speed < 0.4 && state.handbrake < 0.2 && state.s > 3 ? (state.stuck || 0) + dt : 0;
      // spun round and rolling backwards down the hill: put the car back on the road after 4 s
      if (!this.noRecover && world && world.track && world.track.sampleAt && state.s > 3 && state.speed > 0.5 && !state.reverse) {
        state._wc = (state._wc || 0) + 1;
        if (state._wc >= 10) {
          state._wc = 0;
          const tg = world.track.sampleAt(Math.min(world.track.length - 2, Math.max(0, state.s))).tangent;
          const along = tg.x * _fwd.x + tg.y * _fwd.y + tg.z * _fwd.z;
          state.wrongWay = along < -0.35 ? (state.wrongWay || 0) + 10 * dt : 0;
          if (state.wrongWay > 4) { state.wrongWay = 0; this.recover(2); }
        }
      }
      if (!this.noRecover && world && world.flags && world.flags.noStuckRescue) {
        // speedway: a cart that is simply not paddling on the asphalt is left alone; one parked on the run-off / against the wall is lifted back after ~4 s (never backwards)
        // hysteresis: a cart pinned nose-in bounces between 0.1 and 1.2 m/s, so the timer drains slowly instead of resetting
        if ((state._pc = (state._pc || 0) + 1) % 8 === 1) { const sm = world.track && world.track.sampleAt ? world.track.sampleAt(Math.max(0, state.s)) : null; state._edge = sm ? Math.abs(state.lateral) > (sm.width || 6) / 2 - 0.6 : false; }
        const offAsph = state._edge || state.wheelContacts.some((c) => c.contact && (c.surface === 'grass' || c.surface === 'wall' || c.surface === 'gravel'));
        // slow crawl on grass/gravel (not just dead stop) also counts: speed < 1.5 anywhere, < 4 when truly off the asphalt
        const offSoft = state.wheelContacts.some((c) => c.contact && (c.surface === 'grass' || c.surface === 'gravel'));
        // a no-input crawl (0..2.5 m/s) between asphalt and grass counts too: it used to flicker around 1.5 m/s and never filled the timer
        const slow = state.speed < 2.5 || (offSoft && state.speed < 4 && state.forwardSpeed < 4);
        state.pin = offAsph && slow && state.handbrake < 0.2 && state.s > 3 ? (state.pin || 0) + dt : Math.max(0, (state.pin || 0) - dt * 0.25);
        // paddling across the infield / run-off at speed (no wheel on the asphalt, 3 m+ beyond the edge) for 7 s: that is a shortcut or a lost child, lift it back
        const onGrassOnly = state.wheelContacts.some((c) => c.contact) && state.wheelContacts.every((c) => !c.contact || c.surface === 'grass' || c.surface === 'gravel');
        state._inf = onGrassOnly && state.s > 3 ? (state._inf || 0) + dt : Math.max(0, (state._inf || 0) - dt * 2);
        if (state.pin > 4 || state._inf > 7) { state.pin = 0; state._inf = 0; state.stuck = 0; this.recover(9); }
      } else if (wallStop && !this.noRecover) {
        // village / corn: same slow-draining pinned-cart timer as the speedway, but also for a cart nose-in at the lane edge (any surface)
        const edgeIn = world.trackId === 'corn' ? 1.1 : 0.6; // corn lane is ~3.4 m wide: a cart 1 m from the corn is already against it
        if ((state._pc = (state._pc || 0) + 1) % 8 === 1) { const sm = world.track && world.track.sampleAt ? world.track.sampleAt(Math.max(0, state.s)) : null; state._edge = sm ? Math.abs(state.lateral) > (sm.width || 6) / 2 - edgeIn : false; }
        const offRd = state._edge || state.wheelContacts.some((c) => c.contact && (c.surface === 'grass' || c.surface === 'wall' || c.surface === 'corn'));
        const inCorn = state._cornAge < 1.5; // corn touched in the last 1.5 s
        // wedged in the corn: only a cart that has really stopped (< 1 m/s) counts; one still scraping along the corn is left to drive out
        state.pin = (offRd || inCorn) && state.speed < (inCorn ? 1.0 : 1.5) && state.handbrake < 0.2 && state.s > 3 ? (state.pin || 0) + dt * (inCorn ? 1.2 : 1) : Math.max(0, (state.pin || 0) - dt * 0.4);
        // a cart crawling along the corn wall (wheel in the corn, under 3 m/s) for 6 s is not finding its own way back: lift it onto the lane
        state._rub = state._cornAge < 0.6 && state.speed < 3 && state.handbrake < 0.2 && state.s > 3 ? (state._rub || 0) + dt : Math.max(0, (state._rub || 0) - dt * 0.5);
        state.sinceRec = (state.sinceRec == null ? 99 : state.sinceRec) + dt;
        // corn: judge a wedged cart by progress, not speed. A wedged cart bounces and creeps (any m/s) but its s barely moves; a cart scraping along the corn keeps advancing.
        // Rolling window of s (one sample per 0.25 s, 3 s deep), only while the corn was touched (or the lane edge within ~1 m) in the last 1.5 s and the player is neither braking nor reversing.
        let wedged = false;
        if (world.trackId === 'corn') {
          state._wAge = inCorn || state._edge ? 0 : (state._wAge == null ? 99 : state._wAge) + dt;   // time since the cart was in the corn or within ~1 m of it (grace 3.5 s: a wedged cart wobbles across the lane)
          const live = state._wAge < 3.5 && state.handbrake < 0.2 && !state.reverse && state.s > 3 && state.sinceRec > 0.5;
          if (!live) { state._pwN = 0; state._pwA = 0; }
          else {
            const buf = state._pwB || (state._pwB = new Float32Array(13));
            state._pwA = (state._pwA || 0) + dt;
            if (state._pwA >= 0.25) {
              state._pwA -= 0.25;
              for (let i = 0; i < 12; i++) buf[i] = buf[i + 1];
              buf[12] = state.s; state._pwN = Math.min(13, (state._pwN || 0) + 1);
              if (state._pwN >= 13 && buf[12] - buf[0] < 1 && !state.aiCart) wedged = true;   // (AI carts: the driver's own stall timer lifts them, and waits longer when they are pinned against the human)
            }
          }
        }
        if (wedged || ((state.pin > (state.aiCart ? 5 : 3) || state.stuck > (state.aiCart ? 5 : 3)) && state.sinceRec > 3 && state.speed < 1.0) || (state._rub > 6 && state.sinceRec > 3)) { state.pin = 0; state.stuck = 0; state._rub = 0; state._pwN = 0; this.recover(8); }
      } else if (state.stuck > (state.surface === 'wall' || state.surface === 'corn' ? 3.5 : 5) && !this.noRecover) { state.stuck = 0; this.recover(3); }
      this.updateTrack();
      const wc0 = state.wheelContacts.find((c) => c.contact);
      if (wc0) state.surface = wc0.surface;
      // wet/mud latches (consumed by the renderer, so dropped frames / advance() never lose a splash) + truck mud coat
      if (state.speed > 3) {
        if (state.surface === 'mud') { state.mudHit += dt * state.speed; state.mudCoat = Math.min(1, state.mudCoat + dt * 0.6); }
      }
      // water drops on the lens only on real wheel contact with a water surface (never on dry road)
      if (state.speed > 3 && state.surface !== 'mud' && state.wheelContacts.some((c) => c.contact && c.surface === 'water')) {
        state.wetHit += dt * state.speed; state.mudCoat = Math.max(0, state.mudCoat - dt * 0.25);
        state.wetSteps = (state.wetSteps || 0) + 1; state.wetPeak = Math.max(state.wetPeak || 0, state.wetSteps);
      } else state.wetSteps = 0;
      state.mudCoat = Math.max(0, state.mudCoat - dt * 0.02);
    },
    recover(ahead = 0, speed = 0, planChoice = null) {
      const tr = world && world.track;
      state.upsideDown = 0; state.respawns = (state.respawns || 0) + 1; state.sinceRec = 0;
      if (!tr) { state.quaternion.identity(); state.position.y += 1; return; }
      // remember the street (village branches) before the position is moved
      let choice;
      if (tr.project) { const pr = tr.project(state.position, state.s); if (pr && pr.splitId != null) choice = { [pr.splitId]: pr.pathIndex }; }
      if (planChoice) choice = planChoice;   // AI carts: stay on the street they planned, not the one they stalled on
      this.updateTrack();
      // never move backwards along the track: resets go to the furthest point reached (or the current s if that is further) + ahead
      let tS = Math.max(state.s, state.maxS) + ahead;
      if (world.flags && world.flags.noStuckRescue) {
        // speedway: do not drop a cart mid-corner (the hairpin); advance until the road heading has settled
        for (let i = 0; i < 12; i++) {
          const a = tr.sampleAt(Math.min(tr.length - 2, Math.max(0, tS)), choice).tangent, b = tr.sampleAt(Math.min(tr.length - 2, Math.max(0, tS + 14)), choice).tangent;
          if (a.x * b.x + a.z * b.z > 0.985) break;
          tS += 6;
        }
      }
      const smp = tr.sampleAt(Math.min(tr.length - 2, Math.max(0, tS)), choice);
      const x = smp.position.x, z = smp.position.z;
      placeOnGround(this, world, x, z, smp.tangent, speed > 0 ? smp.tangent.clone().multiplyScalar(speed) : new THREE.Vector3(0, 0, 0));
      if (cornTrack) state._pushT = 3;   // corn: a short shove after a rescue so an idle (or still stuck-in-the-leaves) cart gets away at once instead of creeping
    },
    applyImpulseAt(J, point) {
      state.velocity.addScaledVector(J, 1 / m);
      _tmp.copy(point).sub(state.position).cross(J);
      _qi.copy(state.quaternion).invert();
      _tmp.applyQuaternion(_qi).set(_tmp.x * Iinv.x, _tmp.y * Iinv.y, _tmp.z * Iinv.z).applyQuaternion(state.quaternion);
      state.angularVelocity.add(_tmp);
    },
    mass: m,
    serialize(arr, o = 0) {
      const p = state.position, q = state.quaternion, v = state.velocity, w = state.angularVelocity;
      arr[o] = p.x; arr[o + 1] = p.y; arr[o + 2] = p.z;
      arr[o + 3] = q.x; arr[o + 4] = q.y; arr[o + 5] = q.z; arr[o + 6] = q.w;
      arr[o + 7] = v.x; arr[o + 8] = v.y; arr[o + 9] = v.z;
      arr[o + 10] = w.x; arr[o + 11] = w.y; arr[o + 12] = w.z;
      arr[o + 13] = state.s; arr[o + 14] = state.lateral; arr[o + 15] = state.steerNorm;
      arr[o + 16] = state.paddleL; arr[o + 17] = state.paddleR; arr[o + 18] = state.handbrake;
      arr[o + 19] = state.reverse ? 1 : 0;
      return o + STATE_FLOATS;
    },
    deserialize(arr, o = 0) {
      state.position.set(arr[o], arr[o + 1], arr[o + 2]);
      state.quaternion.set(arr[o + 3], arr[o + 4], arr[o + 5], arr[o + 6]).normalize();
      state.velocity.set(arr[o + 7], arr[o + 8], arr[o + 9]);
      state.angularVelocity.set(arr[o + 10], arr[o + 11], arr[o + 12]);
      state.s = arr[o + 13]; state.lateral = arr[o + 14]; state.steerNorm = arr[o + 15];
      state.steerAngle = state.steerNorm * lock;
      state.paddleL = arr[o + 16]; state.paddleR = arr[o + 17]; state.handbrake = arr[o + 18];
      state.reverse = arr[o + 19] > 0.5;
      state.speed = state.velocity.length();
      sanitize();
      return o + STATE_FLOATS;
    },
  };
  void paddleCooldownL; void paddleCooldownR;
  return body;
}

// Align body to ground at (x,z) facing `forwardHint` (world dir), with initial velocity.
export function placeOnGround(body, world, x, z, forwardHint, velocity) {
  const y = world.heightAt(x, z);
  const up = world.normalAt(x, z).clone().normalize();
  const f = forwardHint.clone().addScaledVector(up, -forwardHint.dot(up)).normalize();
  const right = new THREE.Vector3().crossVectors(f, up).normalize();
  const m4 = new THREE.Matrix4().makeBasis(right, up, f.clone().negate());
  const q = new THREE.Quaternion().setFromRotationMatrix(m4);
  const hh = (body.spec.wheelRadius || 0.28) + 0.02;
  body.reset(new THREE.Vector3(x, y + hh, z).addScaledVector(up, 0.0), q, velocity || new THREE.Vector3());
}

// Car-car collisions: two spheres per car.
const _pa = new THREE.Vector3(), _pb = new THREE.Vector3(), _nn = new THREE.Vector3(), _rv = new THREE.Vector3();
const _va = new THREE.Vector3(), _vb = new THREE.Vector3(), _J = new THREE.Vector3(), _cpt = new THREE.Vector3();
function spherePos(b, k, out) {
  const off = (k === 0 ? -1 : 1) * (b.spec.wheelBase * 0.5 + 0.05);
  return out.set(0, 0.05, off).applyQuaternion(b.state.quaternion).add(b.state.position);
}
export function collideBodies(a, b) {
  const R = 0.62;
  let hit = false;
  if (a.state.position.distanceToSquared(b.state.position) > 16) return false;
  for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) {
    spherePos(a, i, _pa); spherePos(b, j, _pb);
    _nn.copy(_pb).sub(_pa);
    const d = _nn.length();
    if (d >= 2 * R || d < 1e-5) continue;
    _nn.multiplyScalar(1 / d);
    const pen = 2 * R - d;
    const ma = a.mass, mb = b.mass, tm = ma + mb;
    a.state.position.addScaledVector(_nn, -pen * mb / tm);
    b.state.position.addScaledVector(_nn, pen * ma / tm);
    _cpt.copy(_pa).addScaledVector(_nn, R);
    _va.copy(a.state.angularVelocity).cross(_tmp.copy(_cpt).sub(a.state.position)).add(a.state.velocity);
    _vb.copy(b.state.angularVelocity).cross(_tmp.copy(_cpt).sub(b.state.position)).add(b.state.velocity);
    _rv.copy(_vb).sub(_va);
    const vn = _rv.dot(_nn);
    if (vn < 0 && !(a.state.aiCart && b.state.aiCart)) {   // corn: two AI carts never exchange momentum (aiCart is only set on corn): the pile-ups of 3-4 carts that stalled the lane came from AI carts dragging each other down
      const jn = -(1 + 0.25) * vn / (1 / ma + 1 / mb);
      _J.copy(_nn).multiplyScalar(jn);
      // bumps shove rather than spin: most of the impulse acts through the centres (a rear-ender must not swap ends)
      const LEV = 0.3;
      _tmp.copy(_cpt).sub(b.state.position).multiplyScalar(LEV).add(b.state.position);
      b.applyImpulseAt(_J, _tmp);
      _tmp.copy(_cpt).sub(a.state.position).multiplyScalar(LEV).add(a.state.position);
      a.applyImpulseAt(_J.negate(), _tmp);
    }
    hit = true;
  }
  return hit;
}

// Slipstream: 0..1 strength when directly behind another car (cone-shaped, within 8 m).
const _dd = new THREE.Vector3(), _df = new THREE.Vector3();
export function draftFactor(self, others) {
  const sp = self.state;
  if (sp.speed < 2) return 0;
  _df.set(0, 0, -1).applyQuaternion(sp.quaternion);
  let best = 0;
  for (const o of others) {
    if (o === self) continue;
    _dd.copy(o.state.position).sub(sp.position);
    const along = _dd.dot(_df);
    if (along < 1.2 || along > 8) continue;
    const lat = Math.sqrt(Math.max(0, _dd.lengthSq() - along * along));
    const cone = 0.5 + along * 0.2;
    if (lat > cone) continue;
    const f = (1 - (along - 1.2) / 6.8) * (1 - lat / cone * 0.6);
    if (f > best) best = f;
  }
  return Math.min(1, best * 1.15);
}
