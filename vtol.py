"""VTOL: the nacelles swinging under load, and the stress of flying in VTOL mode.

Ported from starcitizen-moza-ffb (tuned in game on the Constellation Mk V and the Prowler). Gear is mechanical
(unlatch, buzz, CLUNK); VTOL is aerodynamic and hydraulic, so it has a different SHAPE, not just smaller numbers:

  VTOL starts moving   -> no clunk: a smooth held push that swells and eases off over the travel (sine 0 -> max -> 0;
                          deploying pulls the stick back, retracting pushes it forward) plus a low ~12 Hz groan
  VTOL reaches position -> a soft settle, not a thump
  reversed mid-travel   -> one small bump, the swing restarts the other way over the distance already travelled
  VTOL mode, low hover  -> a ~20 Hz engine/duct thrum, stronger the closer to the ground (ground effect)
  VTOL mode, fast in air -> an airflow buffet that grows with dynamic pressure (density x speed^2)

Strengths are fractions of --vtol (default 0.6, where they equal gear_ffb's raw magnitudes; 0 = all VTOL feel off).
Some ships report a static VTOL state, so the effects only run for ships whose VTOL has really moved (this session, or
measured before: ship-timings.json). The swing length is the ship's learned VTOL travel time (see systems.ShipTimings).
"""
import math
import random

import moza
from common import clamp, log
from telemetry import S

STATES = {1: "RETRACTED", 2: "DEPLOYING", 3: "DEPLOYED", 4: "RETRACTING"}
VTOL_FX = {
    "swing": 0.233,                   # peak held push (1400 / 6000)
    "swing_ms": 200,                  # each send lasts this long: the push dies by itself if the bridge stops
    "swing_every": 0.08,              # re-sent this often while it swings
    "groan": (0.075, 85),             # ~12 Hz (450 / 6000), ramped (0.8 -> 1.1) over the travel
    "ramp": (0.8, 1.1),
    "settle": (0.2, 70),              # soft settle at either end (1200 / 6000)
    "reverse": (0.167, 60),           # reversed mid-travel (1000 / 6000)
    "guess_s": 1.6,                   # travel time until this ship has been measured
}
STRESS = {
    # airflow buffet from dynamic pressure q = 0.5 x density x speed^2 (Pa): 50 m/s ~ 1,500, 180 m/s ~ 19,500
    "q_start": 1500.0, "q_full": 20000.0,
    "air": (0.05, 0.267),             # strength range (300 / 1600 of 6000)
    "air_period": (110, 70),          # ~9 Hz light -> ~14 Hz strong
    # ground-effect thrum from radar altitude (m), faded out by speed (m/s)
    # stronger than gear_ffb's (0.183, curve 1.5): a Connie hovers ~16 m up (median of a 15-min VTOL session,
    # 2026-12-13), where the old curve gave only ~6% - "could be a bit stronger"
    "alt_full": 3.0, "alt_zero": 40.0, "curve": 1.0, "speed_fade": (30.0, 120.0),
    "hover": 0.3, "hover_period": 50,     # ~20 Hz
    "jitter": 0.25,                   # random +/-25% wobble, for a turbulent feel
    "moving": 0.5,                    # while the VTOL is moving
    "every": 0.2,                     # strength update
    "rearm": 5.0,                     # restart the effect this often (its lifetime is longer than that)
}


class Vtol:
    def __init__(self, args, out, timings):
        self.args, self.out, self.timings = args, out, timings
        self.ship, self.state = None, None
        self.real = set()                      # ships whose VTOL has really moved this session
        self.move = None                       # (start time, length s, direction -1 back / +1 forward, clean?)
        self.swing_on, self.swing_last = False, 0.0
        self.groan_on, self.groan_upd = False, 0.0
        self.stress_on, self.stress_upd, self.stress_start, self.stress_src = False, 0.0, 0.0, None

    def tick(self, now, live):
        st = getattr(self.args, "vtol", 0.6)
        if not live or st <= 0:
            self.move = None
            self._swing(now, st)
            self._groan(now, st)
            self._stress(now, st, None)
            if not live:
                self.ship = None
            return
        if S.ship != self.ship:                # new ship / back in the seat: take its state as it is
            self.ship, self.state, self.move = S.ship, STATES.get(S.vtol), None
        state = STATES.get(S.vtol)
        if state != self.state and state and self.state:
            self._change(now, st, self.state, state)
        self.state = state
        self._swing(now, st)
        self._groan(now, st)
        real = S.ship in self.real or self.timings.get(S.ship, "vtol") is not None
        self._stress(now, st, state if real else None)

    # ------------------------------------------------------------------ travel
    def _change(self, now, st, old, new):
        if S.ship not in self.real:
            self.real.add(S.ship)
            log(f"vtol: {S.ship} has a real VTOL, VTOL feel on")
        if new in ("DEPLOYING", "RETRACTING"):
            direction = -1 if new == "DEPLOYING" else 1
            if old in ("DEPLOYING", "RETRACTING"):           # reversed: swing back over what was travelled
                start = self.move[0] if self.move else now
                self.move = (now, max(0.3, now - start), direction, False)
                s, ms = VTOL_FX["reverse"]
                self.out.queue.append((now, st * s, ms, "y", 1))
                self.out.queue.sort(key=lambda e: e[0])
                log(f"vtol {new.lower()} (reversed)")
            else:
                expected = self.timings.get(S.ship, "vtol")
                self.move = (now, expected or VTOL_FX["guess_s"], direction, True)
                log(f"vtol {new.lower()}: swing {'back' if direction < 0 else 'forward'} over {self.move[1]:.2f} s"
                    + (" (learned)" if expected else " (guess, will be measured)"))
        else:                                                 # in position: soft settle
            if self.move and self.move[3] and old in ("DEPLOYING", "RETRACTING"):
                self.timings.learn(S.ship, "vtol", now - self.move[0])
            self.move = None
            s, ms = VTOL_FX["settle"]
            self.out.queue.append((now, st * s, ms, "y", 1))
            self.out.queue.sort(key=lambda e: e[0])
            log(f"vtol {new.lower()}")

    def _swing(self, now, st):
        """A held push shaped 0 -> max -> 0 over the travel, re-sent with a short lifetime."""
        out = self.out
        if self.move is None or st <= 0:
            if self.swing_on:
                if out.fb:
                    out.fb.effect_op(out.fx["vtol_swing"], moza.OP_STOP)
                self.swing_on = False
            return
        if now - self.swing_last < VTOL_FX["swing_every"]:
            return
        start, length, direction, _ = self.move
        progress = clamp((now - start) / length)
        force = st * VTOL_FX["swing"] * math.sin(math.pi * progress) * direction
        if out.fb:
            out.fb.constant(out.fx["vtol_swing"], int(clamp(force, -1, 1) * 10000), duration=VTOL_FX["swing_ms"], axis="y")
            out.fb.effect_op(out.fx["vtol_swing"], moza.OP_START)
        self.swing_on, self.swing_last = True, now

    def _groan(self, now, st):
        """~12 Hz groan while the VTOL moves: started once, then reshaped (not restarted)."""
        out = self.out
        if self.move is None or st <= 0:
            if self.groan_on:
                if out.fb:
                    out.fb.effect_op(out.fx["vtol_groan"], moza.OP_STOP)
                self.groan_on = False
            return
        start, length, _, _ = self.move
        lo, hi = VTOL_FX["ramp"]
        s, period = VTOL_FX["groan"]
        mag = st * s * (lo + (hi - lo) * clamp((now - start) / length))
        life = int(min(15.0, length * 1.5 + 1.0) * 1000)
        if not self.groan_on:
            out.periodic("vtol_groan", mag, period, duration=life)
            self.groan_on, self.groan_upd = True, now
        elif now - self.groan_upd >= 0.1:
            out.periodic("vtol_groan", mag, period, duration=life, start=False)
            self.groan_upd = now

    # ------------------------------------------------------------------ VTOL-mode stress
    def _stress(self, now, st, state):
        out, b = self.out, STRESS
        factor = {"DEPLOYED": 1.0, "DEPLOYING": b["moving"], "RETRACTING": b["moving"]}.get(state, 0.0) if st > 0 else 0.0
        q = 0.5 * S.density * S.speed ** 2
        f_air = clamp((q - b["q_start"]) / (b["q_full"] - b["q_start"]))
        air = (b["air"][0] + f_air * (b["air"][1] - b["air"][0])) if f_air > 0 else 0.0
        air_period = b["air_period"][0] + f_air * (b["air_period"][1] - b["air_period"][0])
        hover = 0.0
        if not S.landed and 0.0 < S.radar < b["alt_zero"]:
            close = clamp((b["alt_zero"] - S.radar) / (b["alt_zero"] - b["alt_full"]))
            lo, hi = b["speed_fade"]
            hover = b["hover"] * close ** b["curve"] * clamp((hi - S.speed) / (hi - lo))
        if factor == 0.0 or max(air, hover) <= 0.0:
            if self.stress_on:
                if out.fb:
                    out.fb.effect_op(out.fx["vtol_stress"], moza.OP_STOP)
                self.stress_on, self.stress_src = False, None
                log("vtol stress off")
            return
        if now - self.stress_upd < b["every"]:
            return
        self.stress_upd = now
        lead, other = max(air, hover), min(air, hover)
        source = "airflow" if air >= hover else "ground effect"
        period = int(air_period if air >= hover else b["hover_period"])
        mag = st * (lead + 0.3 * other) * factor * (1.0 + random.uniform(-b["jitter"], b["jitter"]))
        restart = not self.stress_on or now - self.stress_start >= b["rearm"]
        out.periodic("vtol_stress", mag, period, duration=int((b["rearm"] + 1.0) * 1000), start=restart)
        if restart:
            self.stress_start = now
        if source != self.stress_src:
            detail = f"{S.radar:.1f} m, {S.speed:.0f} m/s" if source == "ground effect" else f"q {q:,.0f} Pa"
            log(f"vtol stress: {source} ({detail}) -> {mag:.0%} at {1000 // period} Hz")
        self.stress_on, self.stress_src = True, source
