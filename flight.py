"""Flying: engine spool-up/down and hum, centring spring, air resistance, G load, accel/boost push, thruster
rumble, boost rumble and atmosphere buffet.

- Flight ready = power plant AND engines on. Before that the bridge sends no spring at all: with Cockpit Spring at 0
  (Sub's setting) the stick is limp until you power up. Spool-up/down plays on the transition.
- Thrusters: the feed has no thrust or throttle, but hydrogen_fuel drains faster whenever thrusters fire,
  including rotation in place (measured 2026-12-02 on the Avenger Stalker: idle ~0.00004/s, spinning ~0.0001/s,
  full accel ~0.0003/s). Rumble = burn above the idle floor, scaled to the highest burn seen on this ship.
- g_meter is TOTAL G from any direction (10 G on a straight-line launch), and the feed has no roll angle, so a
  banked pull looks like a flat yaw turn. Turning G = how hard the flight path bends (heading rate x speed sideways,
  change of vertical speed up/down, or g_meter minus straight-line accel, whichever is bigger), put on the axis the
  pilot is deflecting the stick on, as extra spring. Sub rolls into turns and pulls, so that lands on pitch.
- Positive = FORWARD on the AB6. Speeding up (pilot thrown back) pushes the stick BACK.
"""
import collections
import math

import moza
from common import clamp, log
from shipsize import ShipSize
from telemetry import S, in_qt

AIR_REF_SPEED = 150   # m/s in sea-level air = full air effect (Sub 2026-12-02: 200 built too slowly to notice)


class Flight:
    def __init__(self, args, out, trigger):
        self.args, self.out, self.trigger = args, out, trigger
        self.speeds = collections.deque(maxlen=15)            # ~0.3 s at 50 Hz
        self.accel_s, self.accel_t = 0.0, 0.0
        self.last_refresh = 0.0
        self.was_ready, self.spool = False, None      # spool = (start time, "up" | "down")
        self.last_engine, self.spool_sent, self.cough_sent = 0.0, None, None
        self.burn_floor, self.burn_peak, self.burn_ship = collections.deque(maxlen=120), 0.0, None   # ~30 s of samples
        self.last_thrust_band, self.last_turn = None, 0
        self.last_pull, self.push_dir, self.push_now, self.turn_s = 0, 0, 0.0, 0.0
        self.last_air = None
        self.size = ShipSize(getattr(args, "size_scale", 0.0))   # big ships: less and slower rumble

    def measure(self, now):
        """Every tick: speed change. Smoothed over ~0.8 s: the raw 0.3 s slope swings -55..+87 m/s2 while boosting
        straight (23:15:29-38), which flipped the boost push forward/back every half second (Sub: "stops and
        re-engages")."""
        if in_qt(now):              # quantum: a speed jump of thousands of m/s is not acceleration you feel
            self.speeds.clear()
            self.accel_s = 0.0
        self.speeds.append((now, S.speed))
        accel = 0.0
        if len(self.speeds) > 2 and self.speeds[-1][0] - self.speeds[0][0] > 0.1:
            accel = (self.speeds[-1][1] - self.speeds[0][1]) / (self.speeds[-1][0] - self.speeds[0][0])
        self.accel_s += (accel - self.accel_s) * min(1.0, (now - self.accel_t) / 0.8) if self.accel_t else 0.0
        self.accel_t = now

    def tick(self, now, live, fresh):
        self._engine(now, live)
        if now - self.last_refresh >= 0.25:
            self.last_refresh = now
            self._refresh(now, fresh)

    def _engine(self, now, live):
        """Limp until flight ready; spool-up on power-up, spool-down on power-down, idle hum between."""
        args, out = self.args, self.out
        self.ready = ready = live and S.powerplants and S.engines
        if ready != self.was_ready:
            # stutter only when the engines really went off; leaving the seat or a menu just goes limp
            self.spool = (now, "up") if ready else ((now, "down") if live else None)
            log("FLIGHT READY: spring on, engine spool-up" if ready else
                "power down: engine spool-down, stick goes limp" if live else
                "not flying (seat left / menu / feed stopped): stick goes limp")
            self.was_ready = ready
        engine_mag, engine_period = (args.hum, 30) if ready else (0.0, 30)
        spool = self.spool
        if spool:
            t = now - spool[0]
            if spool[1] == "up" and t < 2.5:
                # ignition thump the instant the flag flips, then a spool from 30% to a roar, settling to the hum
                # (Sub 2026-12-02: starting from zero felt like a delay)
                if t < 0.12:
                    engine_mag, engine_period = args.engine * 1.6, 60
                else:
                    k = (t - 0.12) / 2.38
                    engine_mag = args.engine * (0.3 + 1.4 * k if k < 0.5 else 1.0 - (k - 0.5) * 2 * (1 - args.hum / max(args.engine, 0.01)))
                    engine_period = int(100 - 70 * k)
            elif spool[1] == "down" and t < 2.2:
                # burn-out stutter: coughs that fade and space out (Sub 2026-12-02)
                coughs = (0.0, 0.18, 0.31, 0.55, 0.72, 1.05, 1.4, 1.85)
                i = max(n for n, c in enumerate(coughs) if c <= t)
                engine_mag = args.engine * 0.9 * (1 - i / len(coughs))
                engine_period = 45 + 12 * i
            else:
                self.spool = spool = None
        if spool and spool[1] == "up":
            if self.spool_sent != spool[0]:                  # start once, with a lifetime covering the whole spool
                out.periodic("engine", engine_mag, engine_period, duration=2700)
                self.spool_sent, self.last_engine = spool[0], now
            elif now - self.last_engine >= 0.05:             # then reshape it without restarting the wave
                out.periodic("engine", engine_mag, engine_period, duration=2700, start=False)
                self.last_engine = now
        elif spool and spool[1] == "down":
            if self.cough_sent != (spool[0], i):             # each cough is its own 90 ms burst
                out.periodic("engine", engine_mag, engine_period, duration=90)
                self.cough_sent = (spool[0], i)
        elif now - self.last_engine >= 0.25:
            self.last_engine = now
            if engine_mag >= 0.01:
                out.periodic("engine", engine_mag, engine_period)
            elif out.fb:
                out.fb.effect_op(out.fx["engine"], moza.OP_STOP)

    def _refresh(self, now, fresh):
        """Every 0.25 s: springs, drag, G load, push, thrusters, boost rumble, buffet."""
        args, out, fb, fx, ready, accel_s = self.args, self.out, self.out.fb, self.out.fx, self.ready, self.accel_s
        size_k, size_p = self.size.factors(S.ship)       # rumble strength / period for this ship's size
        level = 0.7 + 0.3 * clamp(S.boost_output)
        # quantum travel: speed jumps by thousands of m/s, which would read as huge accel and G. Spring only.
        qt = in_qt(now)
        boosting = ready and S.boost
        # hysteresis: engage at accel-min, let go below half of it; direction can only change after letting go
        if self.push_dir and abs(accel_s) < args.accel_min / 2:
            self.push_dir = 0
        elif not self.push_dir and abs(accel_s) >= args.accel_min and not qt:
            self.push_dir = -1 if accel_s >= 0 else 1
        pulling = self.push_dir != 0
        sign = self.push_dir * (-1 if args.invert_pull else 1)

        # Air: dynamic pressure q = 1/2 rho v^2, against a reference of sea-level air at AIR_REF_SPEED. Square
        # root so it builds early instead of only at full speed. Zero in space: no air, no resistance.
        air = clamp(((0.5 * S.density * S.speed ** 2) / (0.5 * 1.2 * AIR_REF_SPEED ** 2)) ** 0.5) if ready and not qt else 0.0
        # spring + drag on BOTH axes, only once flight ready (limp before)
        # decoupled: IFCS no longer holds the ship steady, so the stick centres more loosely
        coeff = (args.spring * (1.0 if S.coupled else 0.6) + args.aero * air) if ready else 0.0
        # G load: how hard the flight path is bending, put on the axis the pilot is deflecting
        lat = math.radians(S.turn) * S.speed
        raw_g = max(math.hypot(lat, S.vert) / 9.81, S.g - 1 - abs(accel_s) / 9.81) if ready and not qt else 0.0
        self.turn_s += (raw_g - self.turn_s) * 0.4          # ~0.5 s smoothing: raw jumped 0 -> 9.5 -> 0 G within a second
        turn_g = self.turn_s
        dx = abs(self.trigger.x) if args.stick_x == "yaw" else 0.0
        dy = abs(self.trigger.y)
        share_y = dy / (dx + dy) if dx + dy > 0.05 else 1.0
        # scaled to THIS ship's G max from the game (Sub 2026-12-02: a fixed 8.5 G ceiling saturated; his Gladius
        # sits at ~8 G in a fight and peaks near 18 with a gauge max of 19). Power curve so it builds early.
        g_top = S.g_max if S.g_max > 3 else 15.0
        # fills the headroom left above spring + air, so the total reaches 100% exactly at the ship's G max
        # (Sub 2026-12-02: "let the extra stiffness go all the way up to 100%")
        load = args.g_load * clamp((turn_g - 1) / (g_top - 1)) ** 0.7 * max(0.0, 1.0 - coeff)
        coeffs = {"y": coeff + load * share_y if ready else 0.0, "x": coeff + load * (1 - share_y) if ready else 0.0}
        drag = args.aero_damp * air
        # push (constant force on top of the spring): boost hard, ordinary accel/decel gently.
        push = 0.0
        if ready and pulling and not qt:
            push = sign * (args.boost * level * 0.5 if boosting else args.travel * clamp(abs(accel_s) / 40) * 0.5)
        self.push_now += clamp(push - self.push_now, -0.15, 0.15)   # slew: at most 15% change per 0.25 s, never a slam
        push = self.push_now if abs(self.push_now) > 0.01 else 0.0
        if fb:
            for axis, angle in (("y", moza.ANGLE_PITCH), ("x", moza.ANGLE_ROLL)):
                if coeffs[axis] > 0:
                    fb.condition(fx[f"spring_{axis}"], int(clamp(coeffs[axis]) * 10000), duration=600, angle=angle)
                    fb.effect_op(fx[f"spring_{axis}"], moza.OP_START)
                if drag > 0.01:
                    fb.condition(fx[f"damper_{axis}"], int(clamp(drag) * 10000), duration=600, angle=angle)
                    fb.effect_op(fx[f"damper_{axis}"], moza.OP_START)
            if abs(push) > 0.01:
                fb.constant(fx["push"], int(clamp(push, -1, 1) * 10000), duration=600, axis="y")
                fb.effect_op(fx["push"], moza.OP_START)
            elif self.last_pull:
                fb.effect_op(fx["push"], moza.OP_STOP)   # end the push now, not 0.6 s later
        gb = round(load / max(args.g_load, 0.01) * 4)
        if gb != self.last_turn:
            log(f"G load: {turn_g:.1f} of {g_top:.0f} G, stick pitch {dy:.0%} / {'yaw' if args.stick_x == 'yaw' else 'roll'} "
                f"{abs(self.trigger.x):.0%} -> pitch spring {clamp(coeffs['y']):.0%}, left/right spring {clamp(coeffs['x']):.0%}")
            self.last_turn = gb

        # thrusters: hydrogen burn above this ship's idle floor, scaled to the highest burn seen on it
        if S.ship != self.burn_ship:
            self.burn_floor.clear(); self.burn_peak, self.burn_ship = 0.0, S.ship
        self.burn_floor.append(S.burn)
        over = max(0.0, S.burn - min(self.burn_floor))
        self.burn_peak = max(self.burn_peak * 0.999, over, 0.00015)    # slow decay, never below a sane minimum
        thrust = args.thrust * clamp(over / self.burn_peak) * size_k if ready else 0.0
        if thrust >= 0.02:
            out.periodic("thrust_y", thrust, int(28 * size_p))
            out.periodic("thrust_x", thrust * 0.6, int(34 * size_p), angle=moza.ANGLE_ROLL)
        elif fb and self.last_thrust_band:
            fb.effect_op(fx["thrust_y"], moza.OP_STOP)
            fb.effect_op(fx["thrust_x"], moza.OP_STOP)
        tb = round(thrust / max(args.thrust, 0.01) * 4)
        if tb != self.last_thrust_band:
            log(f"thrusters: burn {S.burn * 1e5:.1f}e-5/s (idle {min(self.burn_floor) * 1e5:.1f}) -> rumble {thrust:.0%}")
            self.last_thrust_band = tb

        band = round(air * 4)   # log air changes in quarters
        if band != self.last_air:
            log(f"air: density {S.density:.2f}, speed {S.speed:.0f} -> {air:.0%} "
                f"(spring +{args.aero * air:.0%}, drag {drag:.0%})")
            self.last_air = band
        pull = 0 if abs(push) < 0.01 else (1 if push > 0 else -1)
        if pull != self.last_pull:
            log(f"push {'BACK' if pull < 0 else 'FORWARD' if pull > 0 else 'none'}"
                f"{' (boost)' if boosting and pulling else ''}: accel {accel_s:+.0f} m/s2 (smoothed), push {push:+.0%}")
            self.last_pull = pull

        # boost rumble
        if boosting:
            out.periodic("boost", args.boost_rumble * level * size_k, int(40 * size_p))
            if not out.on["boost"]:
                out.on["boost"] = True
                log(f"boost on (rumble {args.boost_rumble * level * size_k:.0%})")
        else:
            out.off("boost", "" if fresh else " (telemetry quiet)")

        # atmosphere buffet on both axes (turbulence): air density (1.2 = sea level) x speed
        # Keeps rising to 450 m/s (Sub 2026-12-02: it capped at 250 while his Stalker does 420 in nav mode),
        # and the shake gets faster with speed (140 ms -> 45 ms) so speed is felt, not just strength.
        fast = clamp(S.speed / 450)
        buf = args.buffet * clamp(S.density / 1.2) ** 0.5 * fast ** 1.3 * size_k if ready and not qt else 0.0
        if buf >= 0.03:
            period = int((140 - 95 * fast) * size_p)
            out.periodic("buffet_y", buf, period)
            out.periodic("buffet_x", buf * 0.7, int(period * 1.27), angle=moza.ANGLE_ROLL)
            if not out.on["buffet"]:
                out.on["buffet"] = True
                log(f"buffet on: density {S.density:.2f}, speed {S.speed:.0f} -> {buf:.0%}")
        elif out.on["buffet"]:
            if fb:
                fb.effect_op(fx["buffet_y"], moza.OP_STOP)
                fb.effect_op(fx["buffet_x"], moza.OP_STOP)
            out.on["buffet"] = False
            log("buffet off")
