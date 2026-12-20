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
ifcs_coupled (decoupled) follows the pilot's toggle (Constellation Mk V, 2026-12-13). NEVER SEEN TO CHANGE, so
wired from the schema and untested: the cool and pwr warnings.
Doors and the ramp are NOT in the LIVE feed (doors.open_state is always UNSPECIFIED), so they cannot be felt.
"""
import collections
import math
import json
import os
import random
import statistics

import moza
from common import clamp, log
from telemetry import S, in_qt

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
# GEAR, ported from starcitizen-moza-ffb (tuned in game on the Hornet F7A, 315p and Constellation). Each cycle has
# three phases: DOORS "duh-dum" (two quick pulses when travel starts from rest), STRUT "brrrrrRRRR" (a 25 Hz buzz
# that builds over the travel, so it peaks at the lock) and LOCK "THUMP". Strengths are fractions of --landing.
# The build-up needs the travel time in advance: it comes from ship-timings.json (learned per ship and kept, so
# only the very first cycle of a new ship is a guess). Start, lock and reversal are synced to the feed (+/-1 frame).
GEAR_FX = {
    "doors": [(0.4, 30, 0.11), (0.56, 35, 0.0)],   # (strength, ms, delay before the next one s)
    "strut": (0.14, 40),                          # vibration strength at RAMP 1.0, period ms (25 Hz)
    "ramp": (0.5, 1.3),                           # strut strength x this, from travel start to the lock
    "lock": {3: (1.0, 50), 1: (0.8, 50)},         # deployed / retracted: (strength, ms); both push forward
    "reverse": (0.4, 40),                         # reversed mid-travel: one bump, the buzz keeps going
    "guess_s": 4.0,                               # travel time until this ship has been measured
}
TIMINGS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ship-timings.json")
TIMING_SAMPLES = 20                               # newest measurements kept per ship and part


class ShipTimings:
    """Gear / VTOL travel seconds per ship class, kept in ship-timings.json (same format as ship_timings.py):
    {"<class_name>": {"gear": median, "vtol": median, "samples": {"gear": [...], "vtol": [...]}}}"""

    def __init__(self, path=TIMINGS):
        self.path, self.data = path, {}
        try:
            with open(path, encoding="utf-8") as f:
                self.data = json.load(f)
            log(f"ship timings: {len(self.data)} ships from {os.path.basename(path)}")
        except FileNotFoundError:
            pass
        except (OSError, ValueError) as e:
            log(f"ship timings: can't read {path} ({e}), starting fresh")

    def get(self, ship, part):
        return (self.data.get(ship) or {}).get(part)

    def learn(self, ship, part, seconds):
        if not ship or not 0.3 <= seconds <= 15:
            return
        entry = self.data.setdefault(ship, {})
        samples = entry.setdefault("samples", {}).setdefault(part, [])
        samples.append(round(seconds, 2))
        del samples[:-TIMING_SAMPLES]
        old, entry[part] = entry.get(part), round(statistics.median(samples), 2)
        log(f"ship timings: {ship} {part} {seconds:.2f} s -> {entry[part]:.2f} s from {len(samples)} cycle(s)"
            + (f" (was {old:.2f})" if old is not None else " (new)"))
        try:
            tmp = self.path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(self.data, f, indent=1, sort_keys=True)
            os.replace(tmp, self.path)
        except OSError as e:
            log(f"ship timings: can't save {self.path} ({e})")


# roughness per warning: (strength at MINOR, strength at MAJOR, period range ms). Damaged thrusters run lumpy, a
# damaged power plant surges slowly, heat is a fine fast shimmer. thr MAJOR = thrusters locked, not damage: 0.
ROUGH = {"thr": (0.25, 0.0, (35, 90)), "pwr": (0.2, 0.4, (80, 140)), "cool": (0.15, 0.35, (18, 28))}


class Systems:
    def __init__(self, args, out):
        self.args, self.out = args, out
        self.ship, self.landed, self.gear, self.coupled = None, None, None, True
        self.nav, self.mm_t, self.mm_upd = None, None, 0.0
        self.strain, self.strain_t, self.next_beat, self.straining = 0.0, None, 0.0, False
        self.out_t, self.blacked, self.strain_ready = None, False, False
        self.heart = {"strain": 0.0, "bpm": None, "out": False, "beats": 0}   # what the stream overlay shows
        self.vsi = collections.deque(maxlen=25)          # ~0.5 s of vertical speed
        self.mech_until, self.mech_upd, self.next_rough, self.ready_t, self.low = 0.0, 0.0, 0.0, None, False
        self.warn_since = {}                             # warning -> when it came on
        self.felt = set()                                # warnings being felt (for the log)
        self.next_sputter, self.boost_was, self.coughs = 0.0, False, []
        self.qt, self.last_qdrv, self.qt_upd, self.qt_t = False, None, 0.0, 0.0
        self.last_touch = -1e9
        self.timings = ShipTimings()
        self.travel = None                               # gear travel: (start time, expected s, clean?) or None

    def tick(self, now, live, ready):
        args, out = self.args, self.out
        if not live:
            self.ship = None
            if self.travel is not None:                  # out of the seat / menu mid-travel: no buzz left on
                self.travel = None
                self._strut(now)
            return
        if S.ship != self.ship:                          # new ship / back in the seat: take its state as it is
            self.ship, self.landed, self.gear, self.coupled = S.ship, S.landed, S.gear, S.coupled
            self.nav, self.mm_t = S.nav, None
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

        # landing gear: doors, a strut buzz that builds into the lock, a thump when it locks (see GEAR_FX)
        if S.gear != self.gear and S.gear in GEAR and self.gear in GEAR:
            self._gear_change(now, self.gear, S.gear)
        elif S.gear not in (2, 4):
            self.travel = None                           # left the seat / lost the field: no buzz
        self.gear = S.gear
        self._strut(now)

        # decoupled: two clicks going decoupled, one coming back; flight.py loosens the spring
        if S.coupled != self.coupled:
            log("DECOUPLED: looser stick" if not S.coupled else "coupled")
            for k in range(1 if S.coupled else 2):
                out.queue.append((now + k * 0.1, args.landing * 0.4, 45, "x", 1 if k else -1))
        self.coupled = S.coupled

        self._rough(now, ready)
        self._quantum(now)
        self._strain(now, ready)
        if S.mm_spooled is not None:
            self._master_mode(now)

    def _gear_change(self, now, old, new):
        g, out, st = GEAR_FX, self.out, self.args.landing
        if new in (2, 4):                                # starts moving
            if old in (2, 4):                            # reversed mid-travel: one bump, timing no longer clean
                out.queue.append((now, st * g["reverse"][0], g["reverse"][1], "y", 1))
                start = self.travel[0] if self.travel else now
                self.travel = (now, max(0.3, now - start), False)    # swing back over what was travelled
                log(f"landing gear {GEAR[new]} (reversed)")
            else:                                        # from rest: the doors
                t = now
                for strength, ms, gap in g["doors"]:
                    out.queue.append((t, st * strength, ms, "y", 1))
                    t += gap
                expected = self.timings.get(S.ship, "gear")
                self.travel = (now, expected or g["guess_s"], True)
                log(f"landing gear {GEAR[new]}: travel {self.travel[1]:.2f} s"
                    + (" (learned)" if expected else " (guess, will be measured)"))
            out.queue.sort(key=lambda e: e[0])
        else:                                            # locked
            if self.travel and self.travel[2] and old in (2, 4):
                self.timings.learn(S.ship, "gear", now - self.travel[0])
            self.travel = None
            strength, ms = g["lock"].get(new, (0.0, 0))
            if strength:
                out.queue.append((now, st * strength, ms, "y", 1))
                out.queue.sort(key=lambda e: e[0])
            log(f"landing gear {GEAR[new]}")

    def _strut(self, now):
        """The strut buzz on the mech effect: started once, reshaped (not restarted) as it builds."""
        out, g = self.out, GEAR_FX
        if self.travel is None:
            self.mech_until = 0.0
            if out.on.get("mech"):
                if out.fb:
                    out.fb.effect_op(out.fx["mech"], moza.OP_STOP)
                out.on["mech"] = False
            return
        start, expected, _ = self.travel
        progress = clamp((now - start) / expected)
        lo, hi = g["ramp"]
        mag = self.args.landing * g["strut"][0] * (lo + (hi - lo) * progress)
        self.mech_until = now + 1.0                      # the touchdown shudder leaves the mech effect alone
        if not out.on.get("mech"):
            # lifetime covers the expected travel plus slack; it ends by itself if a stop is ever lost
            out.periodic("mech", mag, g["strut"][1], duration=int(min(15.0, expected * 1.5 + 1.0) * 1000))
            out.on["mech"], self.mech_upd = True, now
        elif now - self.mech_upd >= 0.1:
            out.periodic("mech", mag, g["strut"][1], duration=int(min(15.0, expected * 1.5 + 1.0) * 1000), start=False)
            self.mech_upd = now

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

    def _master_mode(self, now):
        """5.0: NAV <-> SCM. A hum that builds while the ship spools into the new mode, then a settle: a shove back
        into NAV, a lurch forward into SCM (notes in app/engine/systems.cjs)."""
        args, out = self.args, self.out
        if S.nav != self.nav:
            log(f"{'NAV' if S.nav else 'SCM'} mode: spooling")
            self.nav, self.mm_t = S.nav, now
        if self.mm_t is None:
            return
        t = now - self.mm_t
        if not S.mm_spooled and t < 8.0:
            if now - self.mm_upd >= 0.1:
                out.periodic("launch", args.mode_shift * min(0.25, 0.1 + t * 0.03), int(max(35, 80 - t * 9)), duration=300)
                self.mm_upd = now
        else:
            log(f"{'NAV' if self.nav else 'SCM'} mode ready ({t:.1f} s)")
            out.queue.append((now, args.mode_shift * 0.3, 90, "y", -1 if self.nav else 1))
            self.mm_t = None

    def _strain(self, now, ready):
        """G strain: a heartbeat as a blackout comes on (model and numbers in app/engine/systems.cjs)."""
        args, out = self.args, self.out
        dt = 0 if self.strain_t is None else min(0.25, now - self.strain_t)
        self.strain_t = now
        if ready and not self.strain_ready:  # back in the seat (a respawn reads as a giant brake)
            self.strain = 0.0
        self.strain_ready = ready
        a, ar = S.accel_s / 9.81, S.accel_raw / 9.81
        pull = math.sqrt(max(0, S.g * S.g - ar * ar))
        feed = max(0, pull - 10.5) / 20 + max(0, a - 11) / 25 + max(0, -a - 3.5) / 40
        if not ready or in_qt(now) or S.g > 25 or abs(a) > 25 or abs(ar) > 25:   # in_qt: also a jump point tunnel
            d = -0.4
        else:
            d = feed if feed > 0 else 0.4 * (S.g / 10.5 - 1)
        if self.out_t is not None and now - self.out_t > 4.5:
            self.out_t = None
            self.strain = min(self.strain, 0.6)
        if self.out_t is None:
            self.strain = clamp(self.strain + dt * d)
        if self.strain >= 1.0 and self.out_t is None and not self.blacked:
            log("G-LOC: blacked out (model): heartbeat at full")
            self.out_t, self.blacked = now, True
        if self.strain < 0.95:
            self.blacked = False
        on = self.strain > (0.2 if self.straining else 0.3)
        if on != self.straining:
            log(f"G STRAIN: heartbeat ({S.g:.1f} G: {pull:.1f} across the flight path, {a:+.1f} along it)" if on else "G strain eased")
            self.straining = on
        if on and now >= self.next_beat:
            k = (self.strain - 0.3) / 0.7
            st = args.g_strain * (0.5 + 0.5 * k)
            out.queue += [(now, st, 100, "y", 1), (now + 0.16, st * 0.75, 80, "y", 1)]
            self.next_beat = now + 1.1 - 0.6 * k
            self.heart["beats"] += 1
        self.heart.update(strain=self.strain, out=self.out_t is not None,
                          bpm=round(60 / (1.1 - 0.6 * (self.strain - 0.3) / 0.7)) if on else None)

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
