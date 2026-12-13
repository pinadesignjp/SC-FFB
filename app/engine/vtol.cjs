"use strict";
// VTOL: the nacelles swinging under load, and the stress of flying in VTOL mode. Port of vtol.py (see there).
//
//   VTOL starts moving    -> a smooth held push that swells and eases off over the travel (sine 0 -> max -> 0;
//                            deploying pulls the stick back, retracting pushes it forward) plus a low ~12 Hz groan
//   VTOL reaches position -> a soft settle, not a thump
//   reversed mid-travel   -> one small bump, the swing restarts the other way over the distance already travelled
//   VTOL mode, low hover  -> a ~20 Hz engine/duct thrum, stronger the closer to the ground (ground effect)
//   VTOL mode, fast in air -> an airflow buffet that grows with dynamic pressure (density x speed^2)
// Strengths are fractions of --vtol (0 = all VTOL feel off). Only for ships whose VTOL has really moved (this session,
// or measured before in ship-timings.json); the swing length is the ship's learned VTOL travel time.
const moza = require("./moza.cjs");
const { clamp, log } = require("./common.cjs");
const { S } = require("./telemetry.cjs");
const { random, fixed, pct } = require("./py.cjs");

const STATES = { 1: "RETRACTED", 2: "DEPLOYING", 3: "DEPLOYED", 4: "RETRACTING" };
const VTOL_FX = {
  swing: 0.233,                   // peak held push (1400 / 6000)
  swing_ms: 200,                  // each send lasts this long: the push dies by itself if the bridge stops
  swing_every: 0.08,              // re-sent this often while it swings
  groan: [0.075, 85],             // ~12 Hz (450 / 6000), ramped (0.8 -> 1.1) over the travel
  ramp: [0.8, 1.1],
  settle: [0.2, 70],              // soft settle at either end (1200 / 6000)
  reverse: [0.167, 60],           // reversed mid-travel (1000 / 6000)
  guess_s: 1.6,                   // travel time until this ship has been measured
};
const STRESS = {
  // airflow buffet from dynamic pressure q = 0.5 x density x speed^2 (Pa): 50 m/s ~ 1,500, 180 m/s ~ 19,500
  q_start: 1500.0, q_full: 20000.0,
  air: [0.05, 0.267],             // strength range (300 / 1600 of 6000)
  air_period: [110, 70],          // ~9 Hz light -> ~14 Hz strong
  // ground-effect thrum from radar altitude (m), faded out by speed (m/s); stronger than gear_ffb's (see vtol.py)
  alt_full: 3.0, alt_zero: 40.0, curve: 1.0, speed_fade: [30.0, 120.0],
  hover: 0.3, hover_period: 50,   // ~20 Hz
  jitter: 0.25,                   // random +/-25% wobble, for a turbulent feel
  moving: 0.5,                    // while the VTOL is moving
  every: 0.2,                     // strength update
  rearm: 5.0,                     // restart the effect this often (its lifetime is longer than that)
};
const MOVING = new Set(["DEPLOYING", "RETRACTING"]);

/** Python f"{x:,.0f}". */
const thousands = (x) => fixed(x, 0).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

class Vtol {
  constructor(args, out, timings) {
    this.args = args; this.out = out; this.timings = timings;
    this.ship = null; this.state = null;
    this.real = new Set();                       // ships whose VTOL has really moved this session
    this.move = null;                            // [start time, length s, direction -1 back / +1 forward, clean?]
    this.swing_on = false; this.swing_last = 0.0;
    this.groan_on = false; this.groan_upd = 0.0;
    this.stress_on = false; this.stress_upd = 0.0; this.stress_start = 0.0; this.stress_src = null;
  }

  tick(now, live) {
    const st = this.args.vtol != null ? this.args.vtol : 0.6;
    if (!live || st <= 0) {
      this.move = null;
      this._swing(now, st);
      this._groan(now, st);
      this._stress(now, st, null);
      if (!live) this.ship = null;
      return;
    }
    if (S.ship !== this.ship) {                  // new ship / back in the seat: take its state as it is
      this.ship = S.ship; this.state = STATES[S.vtol] || null; this.move = null;
    }
    const state = STATES[S.vtol] || null;
    if (state !== this.state && state && this.state) this._change(now, st, this.state, state);
    this.state = state;
    this._swing(now, st);
    this._groan(now, st);
    const real = this.real.has(S.ship) || this.timings.get(S.ship, "vtol") !== null;
    this._stress(now, st, real ? state : null);
  }

  // ---------------------------------------------------------------- travel
  _change(now, st, old, nw) {
    const out = this.out;
    if (!this.real.has(S.ship)) {
      this.real.add(S.ship);
      log(`vtol: ${S.ship} has a real VTOL, VTOL feel on`);
    }
    if (MOVING.has(nw)) {
      const direction = nw === "DEPLOYING" ? -1 : 1;
      if (MOVING.has(old)) {                     // reversed: swing back over what was travelled
        const start = this.move ? this.move[0] : now;
        this.move = [now, Math.max(0.3, now - start), direction, false];
        const [s, ms] = VTOL_FX.reverse;
        out.queue.push([now, st * s, ms, "y", 1]);
        out.queue.sort((a, b) => a[0] - b[0]);
        log(`vtol ${nw.toLowerCase()} (reversed)`);
      } else {
        const expected = this.timings.get(S.ship, "vtol");
        this.move = [now, expected || VTOL_FX.guess_s, direction, true];
        log(`vtol ${nw.toLowerCase()}: swing ${direction < 0 ? "back" : "forward"} over ${fixed(this.move[1], 2)} s`
          + (expected ? " (learned)" : " (guess, will be measured)"));
      }
    } else {                                     // in position: soft settle
      if (this.move && this.move[3] && MOVING.has(old)) this.timings.learn(S.ship, "vtol", now - this.move[0]);
      this.move = null;
      const [s, ms] = VTOL_FX.settle;
      out.queue.push([now, st * s, ms, "y", 1]);
      out.queue.sort((a, b) => a[0] - b[0]);
      log(`vtol ${nw.toLowerCase()}`);
    }
  }

  /** A held push shaped 0 -> max -> 0 over the travel, re-sent with a short lifetime. */
  _swing(now, st) {
    const out = this.out;
    if (this.move === null || st <= 0) {
      if (this.swing_on) {
        if (out.fb) out.fb.effect_op(out.fx.vtol_swing, moza.OP_STOP);
        this.swing_on = false;
      }
      return;
    }
    if (now - this.swing_last < VTOL_FX.swing_every) return;
    const [start, length, direction] = this.move;
    const progress = clamp((now - start) / length);
    const force = st * VTOL_FX.swing * Math.sin(Math.PI * progress) * direction;
    if (out.fb) {
      out.fb.constant(out.fx.vtol_swing, Math.trunc(clamp(force, -1, 1) * 10000), { duration: VTOL_FX.swing_ms, axis: "y" });
      out.fb.effect_op(out.fx.vtol_swing, moza.OP_START);
    }
    this.swing_on = true; this.swing_last = now;
  }

  /** ~12 Hz groan while the VTOL moves: started once, then reshaped (not restarted). */
  _groan(now, st) {
    const out = this.out;
    if (this.move === null || st <= 0) {
      if (this.groan_on) {
        if (out.fb) out.fb.effect_op(out.fx.vtol_groan, moza.OP_STOP);
        this.groan_on = false;
      }
      return;
    }
    const [start, length] = this.move;
    const [lo, hi] = VTOL_FX.ramp;
    const [s, period] = VTOL_FX.groan;
    const mag = st * s * (lo + (hi - lo) * clamp((now - start) / length));
    const life = Math.trunc(Math.min(15.0, length * 1.5 + 1.0) * 1000);
    if (!this.groan_on) {
      out.periodic("vtol_groan", mag, period, { duration: life });
      this.groan_on = true; this.groan_upd = now;
    } else if (now - this.groan_upd >= 0.1) {
      out.periodic("vtol_groan", mag, period, { duration: life, start: false });
      this.groan_upd = now;
    }
  }

  // ---------------------------------------------------------------- VTOL-mode stress
  _stress(now, st, state) {
    const out = this.out, b = STRESS;
    const factor = st > 0 ? ({ DEPLOYED: 1.0, DEPLOYING: b.moving, RETRACTING: b.moving }[state] || 0.0) : 0.0;
    const q = 0.5 * S.density * S.speed ** 2;
    const f_air = clamp((q - b.q_start) / (b.q_full - b.q_start));
    const air = f_air > 0 ? b.air[0] + f_air * (b.air[1] - b.air[0]) : 0.0;
    const air_period = b.air_period[0] + f_air * (b.air_period[1] - b.air_period[0]);
    let hover = 0.0;
    if (!S.landed && S.radar > 0.0 && S.radar < b.alt_zero) {
      const close = clamp((b.alt_zero - S.radar) / (b.alt_zero - b.alt_full));
      const [lo, hi] = b.speed_fade;
      hover = b.hover * close ** b.curve * clamp((hi - S.speed) / (hi - lo));
    }
    if (factor === 0.0 || Math.max(air, hover) <= 0.0) {
      if (this.stress_on) {
        if (out.fb) out.fb.effect_op(out.fx.vtol_stress, moza.OP_STOP);
        this.stress_on = false; this.stress_src = null;
        log("vtol stress off");
      }
      return;
    }
    if (now - this.stress_upd < b.every) return;
    this.stress_upd = now;
    const lead = Math.max(air, hover), other = Math.min(air, hover);
    const source = air >= hover ? "airflow" : "ground effect";
    const period = Math.trunc(air >= hover ? air_period : b.hover_period);
    const mag = st * (lead + 0.3 * other) * factor * (1.0 + random.uniform(-b.jitter, b.jitter));
    const restart = !this.stress_on || now - this.stress_start >= b.rearm;
    out.periodic("vtol_stress", mag, period, { duration: Math.trunc((b.rearm + 1.0) * 1000), start: restart });
    if (restart) this.stress_start = now;
    if (source !== this.stress_src) {
      const detail = source === "ground effect" ? `${fixed(S.radar, 1)} m, ${fixed(S.speed, 0)} m/s` : `q ${thousands(q)} Pa`;
      log(`vtol stress: ${source} (${detail}) -> ${pct(mag)} at ${Math.floor(1000 / period)} Hz`);
    }
    this.stress_on = true; this.stress_src = source;
  }
}

module.exports = { Vtol, VTOL_FX, STRESS };
