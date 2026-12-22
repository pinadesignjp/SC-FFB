"""Taking damage: jolts while under fire, impacts, being destroyed, missile warnings and missile strikes.

LIVE has no hull or shield levels (5.0 adds them). We have the HIT annunciator (MAJOR_FLASHING for the whole time you
take fire, bursts of 1-3 s, and on near misses), the MISL annunciator (MINOR_ON = lock, MAJOR_* = incoming) and pilot
health (0 when the ship is destroyed, with shld/thr going OFF at the same frame). Seen in a Pirate Swarm 2026-12-02.
Missile struck you = the MISL warning stops flashing on the same frame the HIT warning is on (23:12:15: misl
MAJOR_FLASHING -> NOMINAL with hit flashing, G 0 -> 2.1, thr went MINOR_ON). But a strike does not always flash HIT:
2026-12-03 10:05:30 (Sub, live) the warning ended with no HIT at all and the thrusters went damaged (thr MINOR_ON) on
the same second. So when the warning ends without HIT, wait up to 1 s for HIT or a new damage light (thr / pwr / cool
going MINOR) before calling it dodged.
"""
import random

import moza
from common import clamp, log
from telemetry import S, in_qt


class Damage:
    def __init__(self, args, out):
        self.args, self.out = args, out
        self.was_hit, self.next_jolt, self.last_missile, self.next_pulse, self.last_health = False, 0.0, 0, 0.0, 100.0
        self.next_impact, self.last_live, self.hit_t = 0.0, 0.0, 0.0
        self.missile = 0
        self.last5, self.acc_s, self.acc_h, self.dmg_now, self.dmg_t, self.hull_t = None, 0.0, 0.0, False, -9.0, -9.0
        self.strike_t = -9.0
        self.pending, self.dmg_base = None, {}     # missile warning ended, not decided yet

    def tick(self, now, live, fresh):
        args, out, fb, fx = self.args, self.out, self.out.fb, self.out.fx
        out.run_queue(now)              # queued knocks of a tumble / flare pops / chaff stages

        # 5.0 reports real damage: hits are felt from shield and hull drops, not the HIT light (notes in damage.cjs)
        v5 = S.shield is not None or S.hull is not None
        if v5:
            self._damage5(now, live)
        taking_fire = live and S.hit and not v5
        if taking_fire and not self.was_hit:
            out.jolt(args.hits * 1.3, 90)                       # first hit of a burst lands hardest
            self.next_jolt = now + random.uniform(0.08, 0.2)
            log("taking fire")
        elif taking_fire and now >= self.next_jolt:
            out.jolt(args.hits * random.uniform(0.4, 1.0), random.randint(40, 70))
            self.next_jolt = now + random.uniform(0.09, 0.26)
        self.was_hit = taking_fire

        # impact: hitting something spikes the G meter far past anything flight can make (1143 G on the C2
        # ground strike; flying tops out near the ship's G limit, ~15-19)
        if live and S.g_impact > max(30.0, 2 * S.g_max) and now >= self.next_impact and not in_qt(now):
            log(f"IMPACT: {S.g:.0f} G")
            out.jolt(args.crash * min(1.0, 0.6 + S.g / 300), 180)
            self.next_impact = now + 0.5
        if live:
            self.last_live = now

        # destroyed: pilot health drops to 0 while flying (the ship can already be gone from the feed)
        if fresh and now - self.last_live < 1.5 and self.last_health > 0 and S.health <= 0:
            log("DESTROYED: tumble")
            # a slow, heavy shake on both axes (60 ms period throws the stick; 30 ms only buzzed it) plus a
            # tumble: 6 knocks back and forth on alternating axes, the first one huge, fading over ~1.2 s
            if fb:
                for name, ang in (("crash", moza.ANGLE_PITCH), ("crash_x", moza.ANGLE_ROLL)):
                    fb.periodic(fx[name], int(clamp(args.crash * 0.8) * 10000), period_ms=60, duration=1200,
                                angle=ang)
                    fb.effect_op(fx[name], moza.OP_START)
            axis, sign = random.choice(("x", "y")), random.choice((-1, 1))
            for k, (dt, fade, ms) in enumerate(((0, 1.0, 250), (.25, .85, 160), (.42, .7, 140), (.6, .6, 120),
                                                (.82, .45, 110), (1.05, .3, 100))):
                out.queue.append((now + dt, args.crash * fade, ms, axis, sign))
                axis, sign = ("y" if axis == "x" else "x"), -sign if k % 2 else sign
        if fresh:
            self.last_health = S.health

        # an incoming missile ends: struck if HIT is on at that moment (or just was), otherwise dodged
        hit_now = self.dmg_now if v5 else S.hit
        if hit_now:
            self.hit_t = now
        self.missile = S.missile if live else 0
        if self.last_missile == 2 and self.missile != 2 and live:
            if now - self.hit_t < 0.4:
                self._strike(now, "shield/hull damage" if v5 else "HIT light")
            else:
                self.pending, self.dmg_base = now, {k: getattr(S, k) for k in ("thr", "pwr", "cool")}
        if self.pending is not None:
            new_dmg = [k for k, was in self.dmg_base.items()
                       if getattr(S, k).startswith("MINOR") and not was.startswith("MINOR")]
            if not live:
                self.pending = None                          # destroyed / left: the tumble covers it
            elif hit_now or new_dmg:
                self._strike(now, ("shield/hull damage" if v5 else "HIT light") if hit_now else f"{new_dmg[0]} damaged")
            elif now - self.pending > 1.0:
                log("missile dodged")
                self.pending = None

    def _damage5(self, now, live):
        """5.0: a jolt for each drop in shield or hull (summed, at most one every 70 ms); hull hits heavier.
        The ship also drops its own shields: entering NAV, or powered down. That is no hit (notes in damage.cjs)."""
        args, out = self.args, self.out
        cur = (S.shield, S.hull, S.faces) if live else None
        last, self.last5, self.dmg_now = self.last5, cur, False
        if not cur or not last:
            return
        ds = last[0] - cur[0] if cur[0] is not None and last[0] is not None else 0
        if S.nav or not (S.powerplants and S.engines):
            ds = self.acc_s = 0.0           # shields going down by themselves; hull damage still counts
        dh = last[1] - cur[1] if cur[1] is not None and last[1] is not None else 0
        if ds > 0.0005:
            self.acc_s += ds
        if dh > 0.00005:
            self.acc_h += dh
        self.dmg_now = ds > 0.0005 or dh > 0.00005
        # a missile (or torpedo) strike: the hull loses 5%+ in one frame (notes in damage.cjs)
        if dh > 0.05:
            self._strike(now, f"hull -{dh * 100:.0f}% in one frame")
        if not (self.acc_s or self.acc_h) or now < self.next_jolt:
            return
        axis = sign = None
        side = ""
        if len(cur[2]) >= 2 and len(last[2]) == len(cur[2]):
            best, drop = -1, 0.0005
            for i, f in enumerate(cur[2]):
                if last[2][i] - f > drop:
                    best, drop = i, last[2][i] - f
            if best >= 0:
                axis, sign, side = (("y", -1, "front"), ("y", 1, "back"), ("x", 1, "left"), ("x", -1, "right"))[best]
        if self.acc_h:
            if now - self.hull_t > 1.0:
                log(f"HULL taking damage ({cur[1] * 100:.1f}% left)")
            self.hull_t = now
            out.jolt(args.hits * (1.6 + self.acc_h * 40), 110, axis, sign)
        else:
            if now - self.dmg_t > 1.0:
                log(f"shields taking damage{f' ({side})' if side else ''} ({cur[0] * 100:.1f}% left)")
            out.jolt(args.hits * (1.0 + self.acc_s * 20), 60, axis, sign)
        self.dmg_t = now
        self.acc_s = self.acc_h = 0.0
        self.next_jolt = now + 0.07

    def _strike(self, now, why):
        args, out, fb, fx = self.args, self.out, self.out.fb, self.out.fx
        self.pending = None
        if now - self.strike_t < 1.0:       # one missile, one shake (hull drop and warning end can both report it)
            return
        self.strike_t = now
        log(f"MISSILE STRIKE ({why})")
        axis, sign = random.choice(("x", "y")), random.choice((-1, 1))
        for dt, fade, ms in ((0, 1.0, 220), (.22, .55, 140), (.4, .3, 110)):
            out.queue.append((now + dt, args.missile_hit * fade, ms, axis, sign))
            axis, sign = ("y" if axis == "x" else "x"), -sign
        if fb:
            for name, ang in (("crash", moza.ANGLE_PITCH), ("crash_x", moza.ANGLE_ROLL)):
                fb.periodic(fx[name], int(clamp(args.missile_hit * 0.6) * 10000), period_ms=60,
                            duration=700, angle=ang)
                fb.effect_op(fx[name], moza.OP_START)

    def warning(self, now):
        """Missile warning: slow pulses on lock, fast on incoming. Runs after countermeasures (original order)."""
        args, fb, fx, missile = self.args, self.out.fb, self.out.fx, self.missile
        if missile != self.last_missile:
            log({0: "missile warning clear", 1: "missile LOCK", 2: "missile INCOMING"}[missile])
            self.last_missile, self.next_pulse = missile, now
        if missile and now >= self.next_pulse:
            if fb:
                fb.periodic(fx["warn"], int(clamp(args.missile * (1.0 if missile == 2 else 0.6)) * 10000),
                            period_ms=50, duration=150 if missile == 2 else 120)
                fb.effect_op(fx["warn"], moza.OP_START)
            self.next_pulse = now + (0.35 if missile == 2 else 0.9)
