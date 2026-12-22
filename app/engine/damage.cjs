"use strict";
// Taking damage: jolts while under fire, impacts, being destroyed, missile warnings and missile strikes.
// Port of damage.py.
//
// LIVE has no hull or shield levels (5.0 adds them). We have the HIT annunciator (MAJOR_FLASHING for the whole time you
// take fire, bursts of 1-3 s, and on near misses), the MISL annunciator (MINOR_ON = lock, MAJOR_* = incoming) and pilot
// health (0 when the ship is destroyed, with shld/thr going OFF at the same frame). Seen in a Pirate Swarm 2026-12-02.
// Missile struck you = the MISL warning stops flashing on the same frame the HIT warning is on (23:12:15: misl
// MAJOR_FLASHING -> NOMINAL with hit flashing, G 0 -> 2.1, thr went MINOR_ON). But a strike does not always flash HIT:
// 2026-12-03 10:05:30 (Sub, live) the warning ended with no HIT at all and the thrusters went damaged (thr MINOR_ON) on
// the same second. So when the warning ends without HIT, wait up to 1 s for HIT or a new damage light (thr / pwr / cool
// going MINOR) before calling it dodged.
const moza = require("./moza.cjs");
const { clamp, log } = require("./common.cjs");
const { S, inQt } = require("./telemetry.cjs");
const { random, fixed, pyMax, pyMin } = require("./py.cjs");

class Damage {
  constructor(args, out) {
    this.args = args; this.out = out;
    this.was_hit = false; this.next_jolt = 0.0; this.last_missile = 0; this.next_pulse = 0.0; this.last_health = 100.0;
    this.next_impact = 0.0; this.last_live = 0.0; this.hit_t = 0.0;
    this.missile = 0;
    this.last5 = null; this.acc_s = 0.0; this.acc_h = 0.0; this.dmg_now = false; this.dmg_t = -9; this.hull_t = -9; this.strike_t = -9;
    this.pending = null; this.dmg_base = {}; // missile warning ended, not decided yet
  }

  tick(now, live, fresh) {
    const args = this.args, out = this.out, fb = out.fb, fx = out.fx;
    out.runQueue(now); // queued knocks of a tumble / flare pops / chaff stages

    // 5.0 reports real damage, so hits are felt from shield and hull drops. The HIT light only means a shot came close
    // (Sub, 2026-12-18; his fight: 1,515 of 2,774 flashing frames had no damage within 0.5 s). 4.10 keeps the light.
    const v5 = S.shield !== null || S.hull !== null;
    if (v5) this._damage5(now, live);
    const takingFire = !!(live && S.hit && !v5);
    if (takingFire && !this.was_hit) {
      out.jolt(args.hits * 1.3, 90); // first hit of a burst lands hardest
      this.next_jolt = now + random.uniform(0.08, 0.2);
      log("taking fire");
    } else if (takingFire && now >= this.next_jolt) {
      out.jolt(args.hits * random.uniform(0.4, 1.0), random.randint(40, 70));
      this.next_jolt = now + random.uniform(0.09, 0.26);
    }
    this.was_hit = takingFire;

    // impact: hitting something spikes the G meter far past anything flight can make (1143 G on the C2
    // ground strike; flying tops out near the ship's G limit, ~15-19)
    if (live && S.g_impact > pyMax(30.0, 2 * S.g_max) && now >= this.next_impact && !inQt(now)) {
      log(`IMPACT: ${fixed(S.g, 0)} G`);
      out.jolt(args.crash * pyMin(1.0, 0.6 + S.g / 300), 180);
      this.next_impact = now + 0.5;
    }
    if (live) this.last_live = now;

    // destroyed: pilot health drops to 0 while flying (the ship can already be gone from the feed)
    if (fresh && now - this.last_live < 1.5 && this.last_health > 0 && S.health <= 0) {
      log("DESTROYED: tumble");
      // a slow, heavy shake on both axes (60 ms period throws the stick; 30 ms only buzzed it) plus a
      // tumble: 6 knocks back and forth on alternating axes, the first one huge, fading over ~1.2 s
      if (fb) {
        for (const [name, ang] of [["crash", moza.ANGLE_PITCH], ["crash_x", moza.ANGLE_ROLL]]) {
          fb.periodic(fx[name], Math.trunc(clamp(args.crash * 0.8) * 10000), { period_ms: 60, duration: 1200, angle: ang });
          fb.effect_op(fx[name], moza.OP_START);
        }
      }
      let axis = random.choice(["x", "y"]), sign = random.choice([-1, 1]);
      [[0, 1.0, 250], [0.25, 0.85, 160], [0.42, 0.7, 140], [0.6, 0.6, 120], [0.82, 0.45, 110], [1.05, 0.3, 100]]
        .forEach(([dt, fade, ms], k) => {
          out.queue.push([now + dt, args.crash * fade, ms, axis, sign]);
          axis = axis === "x" ? "y" : "x";
          sign = k % 2 ? -sign : sign;
        });
    }
    if (fresh) this.last_health = S.health;

    // an incoming missile ends: struck if HIT is on at that moment (or just was), otherwise dodged
    const hitNow = v5 ? this.dmg_now : S.hit;
    if (hitNow) this.hit_t = now;
    this.missile = live ? S.missile : 0;
    if (this.last_missile === 2 && this.missile !== 2 && live) {
      if (now - this.hit_t < 0.4) {
        this._strike(now, v5 ? "shield/hull damage" : "HIT light");
      } else {
        this.pending = now;
        this.dmg_base = { thr: S.thr, pwr: S.pwr, cool: S.cool };
      }
    }
    if (this.pending !== null) {
      const newDmg = Object.entries(this.dmg_base)
        .filter(([k, was]) => S[k].startsWith("MINOR") && !was.startsWith("MINOR")).map(([k]) => k);
      if (!live) {
        this.pending = null; // destroyed / left: the tumble covers it
      } else if (hitNow || newDmg.length) {
        this._strike(now, hitNow ? (v5 ? "shield/hull damage" : "HIT light") : `${newDmg[0]} damaged`);
      } else if (now - this.pending > 1.0) {
        log("missile dodged");
        this.pending = null;
      }
    }
  }

  /** 5.0: a jolt for each drop in shield or hull (summed between jolts, at most one every 70 ms). Hull hits are
   *  heavier and longer: damage got through. The face that lost the most decides the side.
   *  The ship also drops its own shields: entering NAV drains them to ~0, and so does powering down. Read as hits, that
   *  drain was a burst of jolts on 22 of 22 switches to NAV (log 2026-12-22) and after landing. So shield drops
   *  don't count in NAV or without power; hull drops always do. */
  _damage5(now, live) {
    const args = this.args, out = this.out;
    const cur = live ? { shield: S.shield, hull: S.hull, faces: S.faces } : null;
    const last = this.last5;
    this.last5 = cur;
    this.dmg_now = false;
    if (!cur || !last) return;
    let ds = cur.shield !== null && last.shield !== null ? last.shield - cur.shield : 0;
    if (S.nav || !(S.powerplants && S.engines)) { ds = 0; this.acc_s = 0.0; } // shields going down by themselves
    const dh = cur.hull !== null && last.hull !== null ? last.hull - cur.hull : 0;
    if (ds > 0.0005) this.acc_s += ds;
    if (dh > 0.00005) this.acc_h += dh;
    this.dmg_now = ds > 0.0005 || dh > 0.00005;
    // a missile (or torpedo) strike: the hull loses 5%+ in one frame. Sub's Gladius, 2026-12-18 14:53: -18%, -15%,
    // -13% on three frames in a row with the HIT light dark (the light-based check below called it "dodged")
    if (dh > 0.05) this._strike(now, `hull -${fixed(dh * 100, 0)}% in one frame`);
    if (!(this.acc_s || this.acc_h) || now < this.next_jolt) return;
    // side: Front pushes the stick back, Back forward; Left/Right on the roll axis (signs not yet checked on a
    // four-face ship). One face (bubble) or a hull hit with no shield drop: a random side.
    let axis = null, sign = null, side = "";
    if (cur.faces.length >= 2 && last.faces.length === cur.faces.length) {
      let best = -1, drop = 0.0005;
      cur.faces.forEach((f, i) => { if (last.faces[i] - f > drop) { drop = last.faces[i] - f; best = i; } });
      if (best >= 0) {
        [axis, sign, side] = [["y", -1, "front"], ["y", 1, "back"], ["x", 1, "left"], ["x", -1, "right"]][best];
      }
    }
    if (this.acc_h) {
      if (now - this.hull_t > 1.0) log(`HULL taking damage (${fixed(cur.hull * 100, 1)}% left)`);
      this.hull_t = now;
      out.jolt(args.hits * (1.6 + this.acc_h * 40), 110, axis, sign);
    } else {
      if (now - this.dmg_t > 1.0) log(`shields taking damage${side ? ` (${side})` : ""} (${fixed(cur.shield * 100, 1)}% left)`);
      out.jolt(args.hits * (1.0 + this.acc_s * 20), 60, axis, sign);
    }
    this.dmg_t = now;
    this.acc_s = 0.0; this.acc_h = 0.0;
    this.next_jolt = now + 0.07;
  }

  _strike(now, why) {
    const args = this.args, out = this.out, fb = out.fb, fx = out.fx;
    this.pending = null;
    // one missile, one shake: on 5.0 the hull drop and the warning ending can both report the same strike (15:01:08)
    if (now - this.strike_t < 1.0) return;
    this.strike_t = now;
    log(`MISSILE STRIKE (${why})`);
    let axis = random.choice(["x", "y"]), sign = random.choice([-1, 1]);
    for (const [dt, fade, ms] of [[0, 1.0, 220], [0.22, 0.55, 140], [0.4, 0.3, 110]]) {
      out.queue.push([now + dt, args.missile_hit * fade, ms, axis, sign]);
      axis = axis === "x" ? "y" : "x";
      sign = -sign;
    }
    if (fb) {
      for (const [name, ang] of [["crash", moza.ANGLE_PITCH], ["crash_x", moza.ANGLE_ROLL]]) {
        fb.periodic(fx[name], Math.trunc(clamp(args.missile_hit * 0.6) * 10000), { period_ms: 60, duration: 700, angle: ang });
        fb.effect_op(fx[name], moza.OP_START);
      }
    }
  }

  /** Missile warning: slow pulses on lock, fast on incoming. Runs after countermeasures (original order). */
  warning(now) {
    const args = this.args, fb = this.out.fb, fx = this.out.fx, missile = this.missile;
    if (missile !== this.last_missile) {
      log({ 0: "missile warning clear", 1: "missile LOCK", 2: "missile INCOMING" }[missile]);
      this.last_missile = missile; this.next_pulse = now;
    }
    if (missile && now >= this.next_pulse) {
      if (fb) {
        fb.periodic(fx.warn, Math.trunc(clamp(args.missile * (missile === 2 ? 1.0 : 0.6)) * 10000),
          { period_ms: 50, duration: missile === 2 ? 150 : 120 });
        fb.effect_op(fx.warn, moza.OP_START);
      }
      this.next_pulse = now + (missile === 2 ? 0.35 : 0.9);
    }
  }
}

module.exports = { Damage };
