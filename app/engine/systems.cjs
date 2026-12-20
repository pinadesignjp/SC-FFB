"use strict";
// Ship systems: touchdown, landing gear, decoupled mode, damaged thrusters / power plant, overheating, low fuel,
// boost running dry and quantum travel. Port of systems.py.
//
// Seen in the 2026-12-02 recording (LIVE 4.10):
// - is_landed flips on touchdown. The vertical speed just before it is the sink rate (-5.4 m/s, Avenger, 22:04:46).
//   Ships spawn already landed at 0 m/s, so a spawn gives no thump.
// - gear: RETRACTED -> DEPLOYING -> DEPLOYED takes ~3 s, and back the same way.
// - thr warning: MINOR_ON for tens of seconds to minutes after taking hits = thrusters damaged. MAJOR_ON is NOT
//   damage: it flashes for 0.1-0.2 s on every engine start (a lamp test), holds through quantum travel (Galaxy
//   15:45:27), and held 4 min on a Galaxy sitting still with ESP and G-safe off (17:17, no fuel used). Read it as
//   "thrusters locked". A warning only counts once it has held for 1 s.
// - boost.critical = reserves under 25%. At 0 the game cuts the boost (engaged goes false).
// - hydrogen_fuel reads low for a moment while a ship powers up, so low fuel only counts after 3 s of flight-ready.
// - Quantum travel: see telemetry.cjs (ESP + G-safe off, G exactly 0, speed frozen). Seen once, on a Galaxy. The
//   qdrv warning only shows the drive is armed (NOMINAL in nav mode) and quantum_fuel always reads 0.
// ifcs_coupled (decoupled) follows the pilot's toggle (Constellation Mk V, 2026-12-13). NEVER SEEN TO CHANGE, so
// wired from the schema and untested: the cool and pwr warnings.
// Doors and the ramp are NOT in the LIVE feed (doors.open_state is always UNSPECIFIED), so they cannot be felt.
const fs = require("fs");
const path = require("path");
const moza = require("./moza.cjs");
const { clamp, log, Deque } = require("./common.cjs");
const { S, inQt } = require("./telemetry.cjs");
const { random, fixed, pct, pyMax, pyMin } = require("./py.cjs");

const GEAR = { 1: "retracted", 2: "deploying", 3: "deployed", 4: "retracting" };
// TOUCHDOWN, ported from starcitizen-moza-ffb (bench-tuned on an AB6, checked against recorded landings at
// 0.9 / 1.7 / 2.3 / 3.9 m/s sink on a Constellation). Strengths are fractions of --landing. See systems.py.
const TD = {
  min_sink: 0.5,                     // m/s: below this, no thump (as before)
  soft_sink: 0.3, hard_sink: 6.5, curve: 0.6,
  soft: 0.3, hard: 1.0,              // impact strength range (x --landing)
  ms: [45, 110],                     // impact length range
  rebound: 0.4, rebound_delay: 0.11, rebound_ms: 40,
  bottom_above: 5.0, bottom: [0.7, 0.08, 80],               // [fraction of impact, delay after rebound s, ms]
  shudder_above: 2.0, shudder_max_sink: 9.0,
  shudder: [0.25, 80, 350], shudder_max: [0.5, 110, 1100],  // [strength x --landing, period ms, ms]
  cooldown: 0.6,                     // bounces closer together than this count as one touchdown
};
// GEAR, ported from starcitizen-moza-ffb (tuned in game on the Hornet F7A, 315p and Constellation). Each cycle has
// three phases: DOORS "duh-dum" (two quick pulses when travel starts from rest), STRUT "brrrrrRRRR" (a 25 Hz buzz
// that builds over the travel, so it peaks at the lock) and LOCK "THUMP". Strengths are fractions of --landing.
// The build-up needs the travel time in advance: it comes from ship-timings.json (learned per ship and kept, so
// only the very first cycle of a new ship is a guess). Start, lock and reversal are synced to the feed (+/-1 frame).
const GEAR_FX = {
  doors: [[0.4, 30, 0.11], [0.56, 35, 0.0]],   // [strength, ms, delay before the next one s]
  strut: [0.14, 40],                          // vibration strength at RAMP 1.0, period ms (25 Hz)
  ramp: [0.5, 1.3],                           // strut strength x this, from travel start to the lock
  lock: { 3: [1.0, 50], 1: [0.8, 50] },       // deployed / retracted: [strength, ms]; both push forward
  reverse: [0.4, 40],                         // reversed mid-travel: one bump, the buzz keeps going
  guess_s: 4.0,                               // travel time until this ship has been measured
};
const TIMING_SAMPLES = 20;                    // newest measurements kept per ship and part

/** Python round(x, 2) / f"{x:.2f}" as a number. */
const round2 = (x) => Number(fixed(x, 2));

function median(values) {
  const v = [...values].sort((a, b) => a - b), n = v.length, h = Math.floor(n / 2);
  return n % 2 ? v[h] : (v[h - 1] + v[h]) / 2;
}

/** Python json.dumps(..., indent=1, sort_keys=True), so both engines write the same file. */
function sortedJson(value, indent = 1, depth = 0) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const pad = " ".repeat(indent * (depth + 1)), end = " ".repeat(indent * depth);
  if (Array.isArray(value)) {
    if (!value.length) return "[]";
    return "[\n" + value.map((x) => pad + sortedJson(x, indent, depth + 1)).join(",\n") + "\n" + end + "]";
  }
  const keys = Object.keys(value).sort();
  if (!keys.length) return "{}";
  return "{\n" + keys.map((k) => `${pad}${JSON.stringify(k)}: ${sortedJson(value[k], indent, depth + 1)}`).join(",\n")
    + "\n" + end + "}";
}

/** Gear / VTOL travel seconds per ship class, kept in ship-timings.json (same format as ship_timings.py):
 *  {"<class_name>": {"gear": median, "vtol": median, "samples": {"gear": [...], "vtol": [...]}}}
 *  From source the file is shared with the Python bridge (repo root); the app keeps it in its data folder. */
class ShipTimings {
  constructor(file) {
    this.path = file; this.data = {};
    try {
      this.data = JSON.parse(fs.readFileSync(file, "utf8"));
      log(`ship timings: ${Object.keys(this.data).length} ships from ${path.basename(file)}`);
    } catch (e) {
      if (e.code !== "ENOENT") log(`ship timings: can't read ${file} (${e.message}), starting fresh`);
    }
  }

  get(ship, part) {
    const entry = this.data[ship];
    return entry && entry[part] != null ? entry[part] : null;
  }

  learn(ship, part, seconds) {
    if (!ship || !(seconds >= 0.3 && seconds <= 15)) return;
    const entry = this.data[ship] || (this.data[ship] = {});
    const all = entry.samples || (entry.samples = {});
    const samples = all[part] || (all[part] = []);
    samples.push(round2(seconds));
    samples.splice(0, Math.max(0, samples.length - TIMING_SAMPLES));
    const old = entry[part] != null ? entry[part] : null;
    entry[part] = round2(median(samples));
    log(`ship timings: ${ship} ${part} ${fixed(seconds, 2)} s -> ${fixed(entry[part], 2)} s from ${samples.length} cycle(s)`
      + (old !== null ? ` (was ${fixed(old, 2)})` : " (new)"));
    try {
      const tmp = this.path + ".tmp";
      fs.writeFileSync(tmp, sortedJson(this.data), "utf8");
      fs.renameSync(tmp, this.path);
    } catch (e) {
      log(`ship timings: can't save ${this.path} (${e.message})`);
    }
  }
}

// roughness per warning: [strength at MINOR, strength at MAJOR, period range ms]. Damaged thrusters run lumpy, a
// damaged power plant surges slowly, heat is a fine fast shimmer. thr MAJOR = thrusters locked, not damage: 0.
const ROUGH = [["thr", 0.25, 0.0, [35, 90]], ["pwr", 0.2, 0.4, [80, 140]], ["cool", 0.15, 0.35, [18, 28]]];

/** Python sorts the cough tuples (time, strength, duration) element by element. */
const byTuple = (a, b) => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
};

class Systems {
  constructor(args, out) {
    this.args = args; this.out = out;
    this.ship = null; this.landed = null; this.gear = null; this.coupled = true;
    this.vsi = new Deque(25);                    // ~0.5 s of vertical speed
    this.mech_until = 0.0; this.mech_upd = 0.0; this.next_rough = 0.0; this.ready_t = null; this.low = false;
    this.warn_since = new Map();                 // warning -> when it came on
    this.felt = new Set();                       // warnings being felt (for the log)
    this.next_sputter = 0.0; this.boost_was = false; this.coughs = [];
    this.qt = false; this.last_qdrv = null; this.qt_upd = 0.0; this.qt_t = 0.0;
    this.nav = null; this.mm_t = null; this.mm_upd = 0.0;
    this.strain = 0.0; this.strain_t = null; this.next_beat = 0.0; this.straining = false;
    this.out_t = null; this.blacked = false; this.strain_ready = false;
    // the heartbeat as the stream overlay shows it (read-only for overlay.cjs): bpm null when no heartbeat,
    // beats counts every lub-dub sent to the stick so a page can pulse in step
    this.heart = { strain: 0.0, bpm: null, out: false, beats: 0 };
    this.last_touch = -1e9;
    this.timings = new ShipTimings(path.join(args.data || path.resolve(__dirname, "..", ".."), "ship-timings.json"));
    this.travel = null;                          // gear travel: [start time, expected s, clean?] or null
  }

  tick(now, live, ready) {
    const args = this.args, out = this.out;
    if (!live) {
      this.ship = null;
      if (this.travel !== null) {                // out of the seat / menu mid-travel: no buzz left on
        this.travel = null;
        this._strut(now);
      }
      return;
    }
    if (S.ship !== this.ship) { // new ship / back in the seat: take its state as it is
      this.ship = S.ship; this.landed = S.landed; this.gear = S.gear; this.coupled = S.coupled;
      this.nav = S.nav; this.mm_t = null;
      this.vsi.clear();
      this.warn_since.clear();
    }
    this.vsi.append(S.vsi);
    this.ready_t = ready ? this.ready_t || now : null;

    // touchdown: a thump forward and a rebound, harder AND longer the faster you were sinking (see TD)
    if (S.landed && !this.landed) {
      const sink = pyMax(0.0, -pyMin(...this.vsi));
      log(`touchdown: sinking ${fixed(sink, 1)} m/s`);
      if (sink > TD.min_sink && now - this.last_touch >= TD.cooldown) this._touchdown(now, sink);
      this.last_touch = now;
    }
    this.landed = S.landed;

    // landing gear: doors, a strut buzz that builds into the lock, a thump when it locks (see GEAR_FX)
    if (S.gear !== this.gear && GEAR[S.gear] !== undefined && GEAR[this.gear] !== undefined) {
      this._gearChange(now, this.gear, S.gear);
    } else if (S.gear !== 2 && S.gear !== 4) {
      this.travel = null;                        // left the seat / lost the field: no buzz
    }
    this.gear = S.gear;
    this._strut(now);

    // decoupled: two clicks going decoupled, one coming back; flight.cjs loosens the spring
    if (S.coupled !== this.coupled) {
      log(!S.coupled ? "DECOUPLED: looser stick" : "coupled");
      for (let k = 0; k < (S.coupled ? 1 : 2); k++) out.queue.push([now + k * 0.1, args.landing * 0.4, 45, "x", k ? 1 : -1]);
    }
    this.coupled = S.coupled;

    this._rough(now, ready);
    this._quantum(now);
    this._strain(now, ready);
    if (S.mm_spooled !== null) this._masterMode(now);
  }

  _gearChange(now, old, nw) {
    const g = GEAR_FX, out = this.out, st = this.args.landing;
    const moving = (x) => x === 2 || x === 4;
    if (moving(nw)) {                            // starts moving
      if (moving(old)) {                         // reversed mid-travel: one bump, timing no longer clean
        out.queue.push([now, st * g.reverse[0], g.reverse[1], "y", 1]);
        const start = this.travel ? this.travel[0] : now;
        this.travel = [now, pyMax(0.3, now - start), false]; // swing back over what was travelled
        log(`landing gear ${GEAR[nw]} (reversed)`);
      } else {                                   // from rest: the doors
        let t = now;
        for (const [strength, ms, gap] of g.doors) {
          out.queue.push([t, st * strength, ms, "y", 1]);
          t += gap;
        }
        const expected = this.timings.get(S.ship, "gear");
        this.travel = [now, expected || g.guess_s, true];
        log(`landing gear ${GEAR[nw]}: travel ${fixed(this.travel[1], 2)} s`
          + (expected ? " (learned)" : " (guess, will be measured)"));
      }
      out.queue.sort((a, b) => a[0] - b[0]);
    } else {                                     // locked
      if (this.travel && this.travel[2] && moving(old)) this.timings.learn(S.ship, "gear", now - this.travel[0]);
      this.travel = null;
      const [strength, ms] = g.lock[nw] || [0.0, 0];
      if (strength) {
        out.queue.push([now, st * strength, ms, "y", 1]);
        out.queue.sort((a, b) => a[0] - b[0]);
      }
      log(`landing gear ${GEAR[nw]}`);
    }
  }

  /** The strut buzz on the mech effect: started once, reshaped (not restarted) as it builds. */
  _strut(now) {
    const out = this.out, g = GEAR_FX;
    if (this.travel === null) {
      this.mech_until = 0.0;
      if (out.on.mech) {
        if (out.fb) out.fb.effect_op(out.fx.mech, moza.OP_STOP);
        out.on.mech = false;
      }
      return;
    }
    const [start, expected] = this.travel;
    const progress = clamp((now - start) / expected);
    const [lo, hi] = g.ramp;
    const mag = this.args.landing * g.strut[0] * (lo + (hi - lo) * progress);
    this.mech_until = now + 1.0;                 // the touchdown shudder leaves the mech effect alone
    // lifetime covers the expected travel plus slack; it ends by itself if a stop is ever lost
    const life = Math.trunc(pyMin(15.0, expected * 1.5 + 1.0) * 1000);
    if (!out.on.mech) {
      out.periodic("mech", mag, g.strut[1], { duration: life });
      out.on.mech = true; this.mech_upd = now;
    } else if (now - this.mech_upd >= 0.1) {
      out.periodic("mech", mag, g.strut[1], { duration: life, start: false });
      this.mech_upd = now;
    }
  }

  /** Impact, rebound, bottom-out on slams, shudder on hard landings. All timed through out.queue. */
  _touchdown(now, sink) {
    const t = TD, out = this.out, st = this.args.landing;
    const f = Math.pow(clamp((sink - t.soft_sink) / (t.hard_sink - t.soft_sink)), t.curve);
    const impact = st * (t.soft + f * (t.hard - t.soft));
    const ms = Math.trunc(t.ms[0] + f * (t.ms[1] - t.ms[0]));
    const back = now + ms / 1000 + t.rebound_delay;
    const hits = [[now, impact, ms, "y", 1], [back, impact * t.rebound, t.rebound_ms, "y", -1]];
    let kind = "normal";
    if (sink > t.bottom_above) {
      const [frac, delay, bms] = t.bottom;
      hits.push([back + t.rebound_ms / 1000 + delay, impact * frac, bms, "y", 1]);
      kind = "slammed";
    }
    out.queue.push(...hits);
    out.queue.sort((a, b) => a[0] - b[0]);       // run_queue pops from the front, so keep it in time order
    // shudder: a short vibration that ends by itself; skipped while the gear whirr owns the mech effect
    if (sink > t.shudder_above && now >= this.mech_until) {
      const g = clamp((sink - t.shudder_above) / (t.shudder_max_sink - t.shudder_above));
      const [m0, p0, d0] = t.shudder, [m1, p1, d1] = t.shudder_max;
      out.periodic("mech", st * (m0 + g * (m1 - m0)), Math.trunc(p0 + g * (p1 - p0)),
        { duration: Math.trunc(d0 + g * (d1 - d0)) });
      if (kind === "normal") kind = "hard";
    }
    log(`touchdown ${kind}: impact ${pct(impact)} for ${ms} ms`);
  }

  /** Damage / heat roughness, low-fuel sputter and the boost running dry, all on the one 'rough' effect. */
  _rough(now, ready) {
    const args = this.args, out = this.out;
    let mag = 0.0, period = 60;
    for (const [k, minor, major, [lo, hi]] of ROUGH) {
      const state = S[k];
      const level = state.startsWith("MINOR") ? minor : state.startsWith("MAJOR") ? major : 0.0;
      if (!level) this.warn_since.delete(k);
      let held = false;
      if (level) { // MINOR -> MAJOR keeps going
        if (!this.warn_since.has(k)) this.warn_since.set(k, now);
        held = now - this.warn_since.get(k) >= 1.0;
      }
      const on = !!(ready && held);
      if (on !== this.felt.has(k)) {
        log(on ? `${k} warning ${state}: rough` : `${k} warning: smooth again`);
        if (this.felt.has(k)) this.felt.delete(k); else this.felt.add(k);
      }
      if (on && level * args.damage_rough > mag) {
        mag = level * args.damage_rough;
        period = random.randint(lo, hi);
      }
    }
    if (mag && now >= this.next_rough) { // a new random lump every ~0.1 s
      out.periodic("rough", mag * random.uniform(0.5, 1.0), period, { duration: 250 });
      this.next_rough = now + random.uniform(0.06, 0.16);
    }

    // low fuel: coughs every few seconds under 10% hydrogen, harder near empty
    // (a destroyed ship reads 0 while still in the feed, so exactly 0 is not counted)
    const low = !!(ready && this.ready_t && now - this.ready_t > 3 && S.h2 > 0 && S.h2 < 0.10);
    if (low !== this.low) {
      log(low ? `LOW FUEL: ${pct(S.h2)} hydrogen` : "fuel ok");
      this.low = low;
    }
    if (low && now >= this.next_sputter) {
      const st = args.fuel * (0.3 + 0.5 * (1 - S.h2 / 0.10));
      this.coughs.push([now, st, 0.09], [now + 0.2, st * 0.6, 0.07]);
      this.next_sputter = now + random.uniform(2.0, 4.0) * (0.5 + S.h2 / 0.2);
    }
    // boost running dry: under 25% it stutters, more often as it empties; when it cuts out, three dying coughs
    if (S.boost && S.boost_critical && now >= this.next_sputter) {
      this.coughs.push([now, args.fuel * 0.5, 0.06]);
      this.next_sputter = now + random.uniform(0.15, 0.5) * (0.3 + S.boost_res / 0.25);
    }
    if (this.boost_was && !S.boost && S.boost_res < 0.02) {
      log("boost ran dry");
      for (const [dt, f] of [[0, 0.8], [0.18, 0.55], [0.4, 0.3]]) this.coughs.push([now + dt, args.fuel * f, 0.08]);
    }
    this.boost_was = S.boost;
    this.coughs.sort(byTuple);
    while (this.coughs.length && now >= this.coughs[0][0]) {
      const [, st, dur] = this.coughs.shift();
      out.periodic("rough", st, 45, { duration: Math.trunc(dur * 1000) });
    }
  }

  /** 5.0: switching NAV <-> SCM. While the ship spools into the new mode (master_mode.spooled false: ~5.4 s into
   *  NAV, ~0.2 s into SCM on the Vanguard, 2026-12-18) a hum builds and quickens; once spooled, a settle: a shove
   *  back into NAV, a lurch forward into SCM. The hum rides the 'launch' effect with a short lifetime, so it ends by
   *  itself. 4.10 has no spool flag, so this is 5.0 only. */
  _masterMode(now) {
    const args = this.args, out = this.out;
    if (S.nav !== this.nav) {
      log(`${S.nav ? "NAV" : "SCM"} mode: spooling`);
      this.nav = S.nav; this.mm_t = now;
    }
    if (this.mm_t === null) return;
    const t = now - this.mm_t;
    if (!S.mm_spooled && t < 8.0) {
      if (now - this.mm_upd >= 0.1) {
        out.periodic("launch", args.mode_shift * pyMin(0.25, 0.1 + t * 0.03), Math.trunc(pyMax(35, 80 - t * 9)), { duration: 300 });
        this.mm_upd = now;
      }
    } else {
      log(`${this.nav ? "NAV" : "SCM"} mode ready (${fixed(t, 1)} s)`);
      out.queue.push([now, args.mode_shift * 0.3, 90, "y", this.nav ? -1 : 1]);
      this.mm_t = null;
    }
  }

  /** G strain: the pilot's heartbeat in the stick as a blackout comes on, pounding through it and slowing as they
   *  come round (Sub, 2026-12-18). The feed has no blackout or consciousness field, and its heart rate stays at
   *  59-61 bpm even at 20 G, so strain is modelled: fitted to three recorded flights with the screen measured frame
   *  by frame (FINDINGS: "G-LOC on 5.0"). It comes from G alone, not from boost or G-safe (G-safe held through 30 s of
   *  8-13 G and Sub still blacked out). Three feeds fill one pool: G across the flight path (pull, push or yaw: the
   *  G meter less the speed change) above 10.5 G, speeding up above 11 G, and braking above 3.5 G (slow: red first,
   *  black after ~17 s at 5.8 G). Below 10.5 G it drains, fastest at 0 G (0.4/s); above, it creeps up. At 1.0 the
   *  model says you are out: heartbeat at full for 4.5 s (the game held the screen black 4-6 s), then strain drops to
   *  0.6, so pulling hard again right away blacks out again in 1-2 s, as it did for Sub. */
  _strain(now, ready) {
    const args = this.args, out = this.out;
    const dt = this.strain_t === null ? 0 : pyMin(0.25, now - this.strain_t);
    this.strain_t = now;
    if (ready && !this.strain_ready) this.strain = 0.0; // back in the seat (a respawn reads as a giant brake)
    this.strain_ready = ready;
    const a = S.accel_s / 9.81, ar = S.accel_raw / 9.81; // + speeding up, - slowing down
    const pull = Math.sqrt(pyMax(0, S.g * S.g - ar * ar));
    const feed = pyMax(0, pull - 10.5) / 20 + pyMax(0, a - 11) / 25 + pyMax(0, -a - 3.5) / 40;
    // over 25 G is a crash or a teleport (the G meter itself tops out at 20.6): damage.cjs knocks for it, not a G-LOC
    const d = !ready || inQt(now) || S.g > 25 || Math.abs(a) > 25 || Math.abs(ar) > 25 ? -0.4
      : feed > 0 ? feed : 0.4 * (S.g / 10.5 - 1);
    if (this.out_t !== null && now - this.out_t > 4.5) { this.out_t = null; this.strain = pyMin(this.strain, 0.6); }
    if (this.out_t === null) this.strain = clamp(this.strain + dt * d);
    if (this.strain >= 1.0 && this.out_t === null && !this.blacked) {
      log(`G-LOC: blacked out (model): heartbeat at full`); this.out_t = now; this.blacked = true;
    }
    if (this.strain < 0.95) this.blacked = false;
    const on = this.strain > (this.straining ? 0.2 : 0.3);
    if (on !== this.straining) {
      log(on ? `G STRAIN: heartbeat (${fixed(S.g, 1)} G: ${fixed(pull, 1)} across the flight path, ${fixed(a, 1, true)} along it)` : "G strain eased");
      this.straining = on;
    }
    if (on && now >= this.next_beat) { // lub-dub, quicker and harder as the strain builds
      const k = (this.strain - 0.3) / 0.7;
      const st = args.g_strain * (0.5 + 0.5 * k);
      out.queue.push([now, st, 100, "y", 1], [now + 0.16, st * 0.75, 80, "y", 1]);
      this.next_beat = now + 1.1 - 0.6 * k;
      this.heart.beats += 1;
    }
    Object.assign(this.heart, { strain: this.strain, bpm: on ? Math.round(60 / (1.1 - 0.6 * (this.strain - 0.3) / 0.7)) : null,
      out: this.out_t !== null });
  }

  /** Quantum travel: a heavy shove back on entry, a low drone while travelling, a lurch forward and
   *  a fading rumble on exit. The qdrv warning is only logged, to learn its states. */
  _quantum(now) {
    const args = this.args, out = this.out;
    if (S.qdrv !== this.last_qdrv) {
      log(`quantum drive warning ${S.qdrv} (speed ${fixed(S.speed, 0)} m/s)`);
      this.last_qdrv = S.qdrv;
    }
    const qt = now - S.qt_t < 0.6; // frames come ~5 per second in quantum; flight waits 2 s more
    if (qt !== this.qt) {
      this.qt = qt; this.qt_t = now;
      log(qt ? "QUANTUM TRAVEL" : "quantum travel over");
      out.queue.push([now, args.quantum * (qt ? 0.9 : 0.7), qt ? 200 : 160, "y", qt ? -1 : 1]);
    }
    const t = now - this.qt_t;
    if ((qt || t < 0.8) && now - this.qt_upd >= 0.25) {
      const mag = (qt ? pyMax(0.15, 0.6 * (1 - t / 1.5)) : 0.5 * (1 - t / 0.8)) * args.quantum;
      out.periodic("qt", mag, t < 1.5 ? 40 : 90);
      out.on.qt = true; this.qt_upd = now;
    } else if (!qt && t >= 0.8 && out.on.qt) {
      if (out.fb) out.fb.effect_op(out.fx.qt, moza.OP_STOP);
      out.on.qt = false;
    }
  }
}

module.exports = { Systems, ShipTimings, GEAR_FX };
