"""Ship systems: touchdown, landing gear, decoupled mode, damaged thrusters / power plant, overheating, low fuel,
boost running dry and quantum travel.

Seen in the 2026-12-02 recording (LIVE 4.10):
- is_landed flips on touchdown. The vertical speed just before it is the sink rate (-5.4 m/s, Avenger, 22:04:46).
  Ships spawn already landed at 0 m/s, so a spawn gives no thump.
- gear: RETRACTED -> DEPLOYING -> DEPLOYED takes ~3 s, and back the same way.
- thr warning: MINOR_ON for tens of seconds to minutes after taking hits = thrusters damaged. MAJOR_ON is NOT
  damage: it flashes for 0.1-0.2 s on every engine start (a lamp test), holds through quantum travel (Galaxy
  15:45:27), and held 4 min on a Galaxy sitting still with ESP and G-safe off (17:17, no fuel used). Read it as
  "thrusters locked". A warning only counts once it has held for 1 s.
- boost.critical = reserves under 25%. At 0 the game cuts the boost (engaged goes false).
- hydrogen_fuel reads low for a moment while a ship powers up, so low fuel only counts after 3 s of flight-ready.
- Quantum travel: see telemetry.py (ESP + G-safe off, G exactly 0, speed frozen). Seen once, on a Galaxy. The
  qdrv warning only shows the drive is armed (NOMINAL in nav mode) and quantum_fuel always reads 0.
NEVER SEEN TO CHANGE, so wired from the schema and untested: ifcs_coupled (decoupled), the cool and pwr warnings.
Doors and the ramp are NOT in the LIVE feed (doors.open_state is always UNSPECIFIED), so they cannot be felt.
"""
import collections
import random

import moza
from common import clamp, log
from telemetry import S

GEAR = {1: "retracted", 2: "deploying", 3: "deployed", 4: "retracting"}
# TOUCHDOWN, ported from starcitizen-moza-ffb (bench-tuned on an AB6, checked against recorded landings at
# 0.9 / 1.7 / 2.3 / 3.9 m/s sink on a Constellation). Strengths are fractions of --landing.
# - curve < 1: front-loaded, so normal landings keep their punch and the top of the range is saved for slams
# - the impact gets LONGER as well as stronger with sink rate: same peak, more weight
# - slams (struts run out of travel) add a second hit after the rebound; hard landings add a shudder
TD = {
    "min_sink": 0.5,                  # m/s: below this, no thump (as before)
    "soft_sink": 0.3, "hard_sink": 6.5, "curve": 0.6,
    "soft": 0.3, "hard": 1.0,         # impact strength range (x --landing)
    "ms": (45, 110),                  # impact length range
    "rebound": 0.4, "rebound_delay": 0.11, "rebound_ms": 40,
    "bottom_above": 5.0, "bottom": (0.7, 0.08, 80),          # (fraction of impact, delay after rebound s, ms)
    "shudder_above": 2.0, "shudder_max_sink": 9.0,
    "shudder": (0.25, 80, 350), "shudder_max": (0.5, 110, 1100),   # (strength x --landing, period ms, ms)
    "cooldown": 0.6,                  # bounces closer together than this count as one touchdown
}
# roughness per warning: (strength at MINOR, strength at MAJOR, period range ms). Damaged thrusters run lumpy, a
# damaged power plant surges slowly, heat is a fine fast shimmer. thr MAJOR = thrusters locked, not damage: 0.
ROUGH = {"thr": (0.25, 0.0, (35, 90)), "pwr": (0.2, 0.4, (80, 140)), "cool": (0.15, 0.35, (18, 28))}


class Systems:
    def __init__(self, args, out):
        self.args, self.out = args, out
        self.ship, self.landed, self.gear, self.coupled = None, None, None, True
        self.vsi = collections.deque(maxlen=25)          # ~0.5 s of vertical speed
        self.mech_until, self.mech_upd, self.next_rough, self.ready_t, self.low = 0.0, 0.0, 0.0, None, False
        self.warn_since = {}                             # warning -> when it came on
        self.felt = set()                                # warnings being felt (for the log)
        self.next_sputter, self.boost_was, self.coughs = 0.0, False, []
        self.qt, self.last_qdrv, self.qt_upd, self.qt_t = False, None, 0.0, 0.0
        self.last_touch = -1e9

    def tick(self, now, live, ready):
        args, out = self.args, self.out
        if not live:
            self.ship = None
            return
        if S.ship != self.ship:                          # new ship / back in the seat: take its state as it is
            self.ship, self.landed, self.gear, self.coupled = S.ship, S.landed, S.gear, S.coupled
            self.vsi.clear()
            self.warn_since.clear()
        self.vsi.append(S.vsi)
        self.ready_t = (self.ready_t or now) if ready else None

        # touchdown: a thump forward and a rebound, harder AND longer the faster you were sinking (see TD)
        if S.landed and not self.landed:
            sink = max(0.0, -min(self.vsi))
            log(f"touchdown: sinking {sink:.1f} m/s")
            if sink > TD["min_sink"] and now - self.last_touch >= TD["cooldown"]:
                self._touchdown(now, sink)
            self.last_touch = now
        self.landed = S.landed

        # landing gear: a motor whirr while it moves, a clunk when it locks
        if S.gear != self.gear and S.gear in GEAR and self.gear in GEAR:
            log(f"landing gear {GEAR[S.gear]}")
            if S.gear in (2, 4):
                self.mech_until = now + 4.0
            else:
                self.mech_until = 0.0
                out.queue.append((now, args.landing * 0.5, 70, "y", 1 if S.gear == 3 else -1))
        self.gear = S.gear
        if now < self.mech_until:
            if now - self.mech_upd >= 0.25 or not out.on.get("mech"):
                out.periodic("mech", args.landing * 0.25, 70)
                self.mech_upd = now
                out.on["mech"] = True
        elif out.on.get("mech"):
            if out.fb:
                out.fb.effect_op(out.fx["mech"], moza.OP_STOP)
            out.on["mech"] = False

        # decoupled (untested): two clicks going decoupled, one coming back; flight.py loosens the spring
        if S.coupled != self.coupled:
            log("DECOUPLED: looser stick" if not S.coupled else "coupled")
            for k in range(1 if S.coupled else 2):
                out.queue.append((now + k * 0.1, args.landing * 0.4, 45, "x", 1 if k else -1))
        self.coupled = S.coupled

        self._rough(now, ready)
        self._quantum(now)

    def _touchdown(self, now, sink):
        """Impact, rebound, bottom-out on slams, shudder on hard landings. All timed through out.queue."""
        t, out, st = TD, self.out, self.args.landing
        f = clamp((sink - t["soft_sink"]) / (t["hard_sink"] - t["soft_sink"])) ** t["curve"]
        impact = st * (t["soft"] + f * (t["hard"] - t["soft"]))
        ms = int(t["ms"][0] + f * (t["ms"][1] - t["ms"][0]))
        back = now + ms / 1000 + t["rebound_delay"]
        hits = [(now, impact, ms, "y", 1), (back, impact * t["rebound"], t["rebound_ms"], "y", -1)]
        kind = "normal"
        if sink > t["bottom_above"]:
            frac, delay, bms = t["bottom"]
            hits.append((back + t["rebound_ms"] / 1000 + delay, impact * frac, bms, "y", 1))
            kind = "slammed"
        out.queue += hits
        out.queue.sort(key=lambda e: e[0])     # run_queue pops from the front, so keep it in time order
        # shudder: a short vibration that ends by itself; skipped while the gear whirr owns the mech effect
        if sink > t["shudder_above"] and now >= self.mech_until:
            g = clamp((sink - t["shudder_above"]) / (t["shudder_max_sink"] - t["shudder_above"]))
            (m0, p0, d0), (m1, p1, d1) = t["shudder"], t["shudder_max"]
            out.periodic("mech", st * (m0 + g * (m1 - m0)), int(p0 + g * (p1 - p0)), duration=int(d0 + g * (d1 - d0)))
            kind = "hard" if kind == "normal" else kind
        log(f"touchdown {kind}: impact {impact:.0%} for {ms} ms")

    def _rough(self, now, ready):
        """Damage / heat roughness, low-fuel sputter and the boost running dry, all on the one 'rough' effect."""
        args, out = self.args, self.out
        mag, period = 0.0, 60
        for k, (minor, major, (lo, hi)) in ROUGH.items():
            state = getattr(S, k)
            level = minor if state.startswith("MINOR") else major if state.startswith("MAJOR") else 0.0
            if not level:
                self.warn_since.pop(k, None)
            held = now - self.warn_since.setdefault(k, now) >= 1.0 if level else False   # MINOR -> MAJOR keeps going
            on = bool(ready and held)
            if on != (k in self.felt):
                log(f"{k} warning {state}: rough" if on else f"{k} warning: smooth again")
                self.felt.symmetric_difference_update({k})
            if on and level * args.damage_rough > mag:
                mag, period = level * args.damage_rough, random.randint(lo, hi)
        if mag and now >= self.next_rough:               # a new random lump every ~0.1 s
            out.periodic("rough", mag * random.uniform(0.5, 1.0), period, duration=250)
            self.next_rough = now + random.uniform(0.06, 0.16)

        # low fuel: coughs every few seconds under 10% hydrogen, harder near empty
        # (a destroyed ship reads 0 while still in the feed, so exactly 0 is not counted)
        low = bool(ready and self.ready_t and now - self.ready_t > 3 and 0 < S.h2 < 0.10)
        if low != self.low:
            log(f"LOW FUEL: {S.h2:.0%} hydrogen" if low else "fuel ok")
            self.low = low
        if low and now >= self.next_sputter:
            st = args.fuel * (0.3 + 0.5 * (1 - S.h2 / 0.10))
            self.coughs += [(now, st, 0.09), (now + 0.2, st * 0.6, 0.07)]
            self.next_sputter = now + random.uniform(2.0, 4.0) * (0.5 + S.h2 / 0.2)
        # boost running dry: under 25% it stutters, more often as it empties; when it cuts out, three dying coughs
        if S.boost and S.boost_critical and now >= self.next_sputter:
            self.coughs.append((now, args.fuel * 0.5, 0.06))
            self.next_sputter = now + random.uniform(0.15, 0.5) * (0.3 + S.boost_res / 0.25)
        if self.boost_was and not S.boost and S.boost_res < 0.02:
            log("boost ran dry")
            self.coughs += [(now + dt, args.fuel * f, 0.08) for dt, f in ((0, 0.8), (0.18, 0.55), (0.4, 0.3))]
        self.boost_was = S.boost
        self.coughs.sort()
        while self.coughs and now >= self.coughs[0][0]:
            _, st, dur = self.coughs.pop(0)
            out.periodic("rough", st, 45, duration=int(dur * 1000))

    def _quantum(self, now):
        """Quantum travel: a heavy shove back on entry, a low drone while travelling, a lurch forward and
        a fading rumble on exit. The qdrv warning is only logged, to learn its states."""
        args, out = self.args, self.out
        if S.qdrv != self.last_qdrv:
            log(f"quantum drive warning {S.qdrv} (speed {S.speed:.0f} m/s)")
            self.last_qdrv = S.qdrv
        qt = now - S.qt_t < 0.6                          # frames come ~5 per second in quantum; flight waits 2 s more
        if qt != self.qt:
            self.qt, self.qt_t = qt, now
            log("QUANTUM TRAVEL" if qt else "quantum travel over")
            out.queue.append((now, args.quantum * (0.9 if qt else 0.7), 200 if qt else 160, "y", -1 if qt else 1))
        t = now - self.qt_t
        if (qt or t < 0.8) and now - self.qt_upd >= 0.25:
            mag = (max(0.15, 0.6 * (1 - t / 1.5)) if qt else 0.5 * (1 - t / 0.8)) * args.quantum
            out.periodic("qt", mag, 40 if t < 1.5 else 90)
            out.on["qt"], self.qt_upd = True, now
        elif not qt and t >= 0.8 and out.on.get("qt"):
            if out.fb:
                out.fb.effect_op(out.fx["qt"], moza.OP_STOP)
            out.on["qt"] = False
