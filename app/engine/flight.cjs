"use strict";
// Flying: engine spool-up/down and hum, centring spring, air resistance, G load, accel/boost push, thruster
// rumble, boost rumble and atmosphere buffet. Port of flight.py.
//
// - Flight ready = power plant AND engines on. Before that the bridge sends no spring at all: with Cockpit Spring at 0
//   (Sub's setting) the stick is limp until you power up. Spool-up/down plays on the transition.
// - Thrusters: the feed has no thrust or throttle, but hydrogen_fuel drains faster whenever thrusters fire,
//   including rotation in place (measured 2026-12-02 on the Avenger Stalker: idle ~0.00004/s, spinning ~0.0001/s,
//   full accel ~0.0003/s). Rumble = burn above the idle floor, scaled to the highest burn seen on this ship.
// - g_meter is TOTAL G from any direction (10 G on a straight-line launch), and the feed has no roll angle, so a
//   banked pull looks like a flat yaw turn. Turning G = how hard the flight path bends (heading rate x speed sideways,
//   change of vertical speed up/down, or g_meter minus straight-line accel, whichever is bigger), put on the axis the
//   pilot is deflecting the stick on, as extra spring. Sub rolls into turns and pulls, so that lands on pitch.
// - Positive = FORWARD on the AB6. Speeding up (pilot thrown back) pushes the stick BACK.
const moza = require("./moza.cjs");
const { clamp, log, Deque } = require("./common.cjs");
const { S, inQt } = require("./telemetry.cjs");
const { ShipSize } = require("./shipsize.cjs");
const { round, fixed, pct, pyMax, pyMin } = require("./py.cjs");

const AIR_REF_SPEED = 150; // m/s in sea-level air = full air effect (Sub 2026-12-02: 200 built too slowly to notice)
const radians = (d) => (d * Math.PI) / 180;

class Flight {
  constructor(args, out, trigger) {
    this.args = args; this.out = out; this.trigger = trigger;
    this.speeds = new Deque(15);                 // ~0.3 s at 50 Hz
    this.accel_s = 0.0; this.accel_t = 0.0;
    this.last_refresh = 0.0;
    this.was_ready = false; this.spool = null;   // spool = [start time, "up" | "down"]
    this.ready = false;
    this.last_engine = 0.0; this.spool_sent = null; this.cough_sent = null;
    this.burn_floor = new Deque(120); this.burn_peak = 0.0; this.burn_ship = null; // ~30 s of samples
    this.last_thrust_band = null; this.last_turn = 0;
    this.last_pull = 0; this.push_dir = 0; this.push_now = 0.0; this.turn_s = 0.0;
    this.last_air = null;
    this.size = new ShipSize(args.size_scale != null ? args.size_scale : 0.0); // big ships: less and slower rumble
  }

  /** Every tick: speed change. Smoothed over ~0.8 s: the raw 0.3 s slope swings -55..+87 m/s2 while boosting
   *  straight (23:15:29-38), which flipped the boost push forward/back every half second (Sub: "stops and
   *  re-engages"). */
  measure(now) {
    if (inQt(now)) { // quantum: a speed jump of thousands of m/s is not acceleration you feel
      this.speeds.clear();
      this.accel_s = 0.0;
    }
    this.speeds.append([now, S.speed]);
    let accel = 0.0;
    const sp = this.speeds, first = sp[0], last = sp[sp.length - 1];
    if (sp.length > 2 && last[0] - first[0] > 0.1) accel = (last[1] - first[1]) / (last[0] - first[0]);
    this.accel_s += this.accel_t ? (accel - this.accel_s) * pyMin(1.0, (now - this.accel_t) / 0.8) : 0.0;
    this.accel_t = now;
  }

  tick(now, live, fresh) {
    this._engine(now, live);
    if (now - this.last_refresh >= 0.25) {
      this.last_refresh = now;
      this._refresh(now, fresh);
    }
  }

  /** Limp until flight ready; spool-up on power-up, spool-down on power-down, idle hum between. */
  _engine(now, live) {
    const args = this.args, out = this.out;
    const ready = this.ready = !!(live && S.powerplants && S.engines);
    if (ready !== this.was_ready) {
      // stutter only when the engines really went off; leaving the seat or a menu just goes limp
      this.spool = ready ? [now, "up"] : live ? [now, "down"] : null;
      log(ready ? "FLIGHT READY: spring on, engine spool-up"
        : live ? "power down: engine spool-down, stick goes limp"
          : "not flying (seat left / menu / feed stopped): stick goes limp");
      this.was_ready = ready;
    }
    let engineMag = ready ? args.hum : 0.0, enginePeriod = 30;
    let spool = this.spool, i;
    if (spool) {
      const t = now - spool[0];
      if (spool[1] === "up" && t < 2.5) {
        // ignition thump the instant the flag flips, then a spool from 30% to a roar, settling to the hum
        // (Sub 2026-12-02: starting from zero felt like a delay)
        if (t < 0.12) {
          engineMag = args.engine * 1.6; enginePeriod = 60;
        } else {
          const k = (t - 0.12) / 2.38;
          engineMag = args.engine * (k < 0.5 ? 0.3 + 1.4 * k : 1.0 - (k - 0.5) * 2 * (1 - args.hum / pyMax(args.engine, 0.01)));
          enginePeriod = Math.trunc(100 - 70 * k);
        }
      } else if (spool[1] === "down" && t < 2.2) {
        // burn-out stutter: coughs that fade and space out (Sub 2026-12-02)
        const coughs = [0.0, 0.18, 0.31, 0.55, 0.72, 1.05, 1.4, 1.85];
        i = Math.max(...coughs.map((c, n) => (c <= t ? n : -1)));
        engineMag = args.engine * 0.9 * (1 - i / coughs.length);
        enginePeriod = 45 + 12 * i;
      } else {
        this.spool = spool = null;
      }
    }
    if (spool && spool[1] === "up") {
      if (this.spool_sent !== spool[0]) { // start once, with a lifetime covering the whole spool
        out.periodic("engine", engineMag, enginePeriod, { duration: 2700 });
        this.spool_sent = spool[0]; this.last_engine = now;
      } else if (now - this.last_engine >= 0.05) { // then reshape it without restarting the wave
        out.periodic("engine", engineMag, enginePeriod, { duration: 2700, start: false });
        this.last_engine = now;
      }
    } else if (spool && spool[1] === "down") {
      const key = `${spool[0]}/${i}`;
      if (this.cough_sent !== key) { // each cough is its own 90 ms burst
        out.periodic("engine", engineMag, enginePeriod, { duration: 90 });
        this.cough_sent = key;
      }
    } else if (now - this.last_engine >= 0.25) {
      this.last_engine = now;
      if (engineMag >= 0.01) out.periodic("engine", engineMag, enginePeriod);
      else if (out.fb) out.fb.effect_op(out.fx.engine, moza.OP_STOP);
    }
  }

  /** Every 0.25 s: springs, drag, G load, push, thrusters, boost rumble, buffet. */
  _refresh(now, fresh) {
    const args = this.args, out = this.out, fb = out.fb, fx = out.fx, ready = this.ready, accel_s = this.accel_s;
    const [size_k, size_p] = this.size.factors(S.ship); // rumble strength / period for this ship's size
    const level = 0.7 + 0.3 * clamp(S.boost_output);
    // quantum travel: speed jumps by thousands of m/s, which would read as huge accel and G. Spring only.
    const qt = inQt(now);
    const boosting = ready && S.boost;
    // hysteresis: engage at accel-min, let go below half of it; direction can only change after letting go
    if (this.push_dir && Math.abs(accel_s) < args.accel_min / 2) this.push_dir = 0;
    else if (!this.push_dir && Math.abs(accel_s) >= args.accel_min && !qt) this.push_dir = accel_s >= 0 ? -1 : 1;
    const pulling = this.push_dir !== 0;
    const sign = this.push_dir * (args.invert_pull ? -1 : 1);

    // Air: dynamic pressure q = 1/2 rho v^2, against a reference of sea-level air at AIR_REF_SPEED. Square
    // root so it builds early instead of only at full speed. Zero in space: no air, no resistance.
    const air = ready && !qt ? clamp(((0.5 * S.density * S.speed ** 2) / (0.5 * 1.2 * AIR_REF_SPEED ** 2)) ** 0.5) : 0.0;
    // spring + drag on BOTH axes, only once flight ready (limp before)
    // decoupled: IFCS no longer holds the ship steady, so the stick centres more loosely
    const coeff = ready ? args.spring * (S.coupled ? 1.0 : 0.6) + args.aero * air : 0.0;
    // G load: how hard the flight path is bending, put on the axis the pilot is deflecting
    const lat = radians(S.turn) * S.speed;
    const rawG = ready && !qt ? pyMax(Math.hypot(lat, S.vert) / 9.81, S.g - 1 - Math.abs(accel_s) / 9.81) : 0.0;
    this.turn_s += (rawG - this.turn_s) * 0.4; // ~0.5 s smoothing: raw jumped 0 -> 9.5 -> 0 G within a second
    const turnG = this.turn_s;
    const dx = args.stick_x === "yaw" ? Math.abs(this.trigger.x) : 0.0;
    const dy = Math.abs(this.trigger.y);
    const shareY = dx + dy > 0.05 ? dy / (dx + dy) : 1.0;
    // scaled to THIS ship's G max from the game (Sub 2026-12-02: a fixed 8.5 G ceiling saturated; his Gladius
    // sits at ~8 G in a fight and peaks near 18 with a gauge max of 19). Power curve so it builds early.
    const gTop = S.g_max > 3 ? S.g_max : 15.0;
    // fills the headroom left above spring + air, so the total reaches 100% exactly at the ship's G max
    // (Sub 2026-12-02: "let the extra stiffness go all the way up to 100%")
    const load = args.g_load * clamp((turnG - 1) / (gTop - 1)) ** 0.7 * pyMax(0.0, 1.0 - coeff);
    const coeffs = { y: ready ? coeff + load * shareY : 0.0, x: ready ? coeff + load * (1 - shareY) : 0.0 };
    const drag = args.aero_damp * air;
    // push (constant force on top of the spring): boost hard, ordinary accel/decel gently.
    let push = 0.0;
    if (ready && pulling && !qt) {
      push = sign * (boosting ? args.boost * level * 0.5 : args.travel * clamp(Math.abs(accel_s) / 40) * 0.5);
    }
    this.push_now += clamp(push - this.push_now, -0.15, 0.15); // slew: at most 15% change per 0.25 s, never a slam
    push = Math.abs(this.push_now) > 0.01 ? this.push_now : 0.0;
    if (fb) {
      for (const [axis, angle] of [["y", moza.ANGLE_PITCH], ["x", moza.ANGLE_ROLL]]) {
        if (coeffs[axis] > 0) {
          fb.condition(fx[`spring_${axis}`], Math.trunc(clamp(coeffs[axis]) * 10000), { duration: 600, angle });
          fb.effect_op(fx[`spring_${axis}`], moza.OP_START);
        }
        if (drag > 0.01) {
          fb.condition(fx[`damper_${axis}`], Math.trunc(clamp(drag) * 10000), { duration: 600, angle });
          fb.effect_op(fx[`damper_${axis}`], moza.OP_START);
        }
      }
      if (Math.abs(push) > 0.01) {
        fb.constant(fx.push, Math.trunc(clamp(push, -1, 1) * 10000), { duration: 600, axis: "y" });
        fb.effect_op(fx.push, moza.OP_START);
      } else if (this.last_pull) {
        fb.effect_op(fx.push, moza.OP_STOP); // end the push now, not 0.6 s later
      }
    }
    const gb = round((load / pyMax(args.g_load, 0.01)) * 4);
    if (gb !== this.last_turn) {
      log(`G load: ${fixed(turnG, 1)} of ${fixed(gTop, 0)} G, stick pitch ${pct(dy)} / ${args.stick_x === "yaw" ? "yaw" : "roll"} `
        + `${pct(Math.abs(this.trigger.x))} -> pitch spring ${pct(clamp(coeffs.y))}, left/right spring ${pct(clamp(coeffs.x))}`);
      this.last_turn = gb;
    }

    // thrusters: hydrogen burn above this ship's idle floor, scaled to the highest burn seen on it
    if (S.ship !== this.burn_ship) {
      this.burn_floor.clear(); this.burn_peak = 0.0; this.burn_ship = S.ship;
    }
    this.burn_floor.append(S.burn);
    const floor = pyMin(...this.burn_floor);
    const over = pyMax(0.0, S.burn - floor);
    this.burn_peak = pyMax(this.burn_peak * 0.999, over, 0.00015); // slow decay, never below a sane minimum
    const thrust = ready ? args.thrust * clamp(over / this.burn_peak) * size_k : 0.0;
    if (thrust >= 0.02) {
      out.periodic("thrust_y", thrust, Math.trunc(28 * size_p));
      out.periodic("thrust_x", thrust * 0.6, Math.trunc(34 * size_p), { angle: moza.ANGLE_ROLL });
    } else if (fb && this.last_thrust_band) {
      fb.effect_op(fx.thrust_y, moza.OP_STOP);
      fb.effect_op(fx.thrust_x, moza.OP_STOP);
    }
    const tb = round((thrust / pyMax(args.thrust, 0.01)) * 4);
    if (tb !== this.last_thrust_band) {
      log(`thrusters: burn ${fixed(S.burn * 1e5, 1)}e-5/s (idle ${fixed(floor * 1e5, 1)}) -> rumble ${pct(thrust)}`);
      this.last_thrust_band = tb;
    }

    const band = round(air * 4); // log air changes in quarters
    if (band !== this.last_air) {
      log(`air: density ${fixed(S.density, 2)}, speed ${fixed(S.speed, 0)} -> ${pct(air)} `
        + `(spring +${pct(args.aero * air)}, drag ${pct(drag)})`);
      this.last_air = band;
    }
    const pull = Math.abs(push) < 0.01 ? 0 : push > 0 ? 1 : -1;
    if (pull !== this.last_pull) {
      log(`push ${pull < 0 ? "BACK" : pull > 0 ? "FORWARD" : "none"}`
        + `${boosting && pulling ? " (boost)" : ""}: accel ${fixed(accel_s, 0, true)} m/s2 (smoothed), push ${pct(push, 0, true)}`);
      this.last_pull = pull;
    }

    // boost rumble
    if (boosting) {
      out.periodic("boost", args.boost_rumble * level * size_k, Math.trunc(40 * size_p));
      if (!out.on.boost) {
        out.on.boost = true;
        log(`boost on (rumble ${pct(args.boost_rumble * level * size_k)})`);
      }
    } else {
      out.off("boost", fresh ? "" : " (telemetry quiet)");
    }

    // atmosphere buffet on both axes (turbulence): air density (1.2 = sea level) x speed
    // Keeps rising to 450 m/s (Sub 2026-12-02: it capped at 250 while his Stalker does 420 in nav mode),
    // and the shake gets faster with speed (140 ms -> 45 ms) so speed is felt, not just strength.
    const fast = clamp(S.speed / 450);
    const buf = ready && !qt ? args.buffet * clamp(S.density / 1.2) ** 0.5 * fast ** 1.3 * size_k : 0.0;
    if (buf >= 0.03) {
      const period = Math.trunc((140 - 95 * fast) * size_p);
      out.periodic("buffet_y", buf, period);
      out.periodic("buffet_x", buf * 0.7, Math.trunc(period * 1.27), { angle: moza.ANGLE_ROLL });
      if (!out.on.buffet) {
        out.on.buffet = true;
        log(`buffet on: density ${fixed(S.density, 2)}, speed ${fixed(S.speed, 0)} -> ${pct(buf)}`);
      }
    } else if (out.on.buffet) {
      if (fb) {
        fb.effect_op(fx.buffet_y, moza.OP_STOP);
        fb.effect_op(fx.buffet_x, moza.OP_STOP);
      }
      out.on.buffet = false;
      log("buffet off");
    }
  }
}

module.exports = { Flight };
