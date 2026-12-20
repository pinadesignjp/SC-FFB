"""SC FFB: Star Citizen telemetry -> MOZA AB6 force feedback (v0.7).

Effects, each with its own 0..1 strength flag:
  --spring      centring once flight ready (limp before)      --aero         stiffer in air (air pressure)
  --aero-damp   heavy, thick stick in air (resists fast moves)
  --g-load      stick loads up with turning G, on the axis you are pulling   --travel  push on throttle accel/decel
  --boost       boost push                                    --boost-rumble rumble while boost is engaged
  --engine      engine spool-up / spool-down                  --hum          engine idle hum while flight ready
  --thrust      thruster rumble (from hydrogen burn rate)
  --hits        random jolts while the HIT warning flashes      --missile      warning pulses on missile lock / incoming
  --missile-hit blast when an incoming missile strikes you    --launch       your own missile leaving the rail
  --flares      three pops per flare (decoy); chaff (noise) = eject thump, flight blast +0.6 s, cloud burst +2.0 s
  --crash       knock on any impact (G spike), shake + 6-knock tumble when the ship is destroyed
  --stick-x     what left/right on the stick flies: yaw (Sub) or roll (most players). Roll gets no G load.
  --guns        buzz while fast guns fire (real fire rate)    --cannons      one kick per shot for slow guns
  --buffet      atmosphere buffet (air density x speed)
  --landing     touchdown (impact, rebound, bottom-out, shudder), landing gear (doors, strut buzz, lock), decoupled clicks
  --vtol        VTOL swing, groan and settle; VTOL-mode stress (ground effect, airflow)
  --size-scale  big ships rumble less and slower (thrusters, boost, buffet; ships.json); 0 = off
  --damage-rough  rough running while the thruster / power / cooling warnings are on
  --fuel        low-fuel coughs, boost stuttering and running dry   --quantum  quantum travel entry / drone / exit
  --master      hard ceiling for every force

usage: .venv/Scripts/python bridge.py [flags] [--dry]      Stop with Ctrl+C or by killing it: forces end within 0.6 s.

Design notes (all measured with Sub on 2026-12-02, Telemetry FFB mode, LIVE 4.10.201). Each part's own notes live
at the top of its file: telemetry.py (the feed), flight.py, guns.py, damage.py, countermeasures.py.
- The base counts an effect's duration from its START; a parameter update does not extend it. Every force is sent
  with a 600 ms lifetime and RE-STARTED every 250 ms: holds as long as we want, dies within 0.6 s if we stop.
- Every effect acts on ONE axis chosen by its direction angle (0 = forward/back, 90 deg = left/right), so springs,
  drag and buffet are registered once per axis. Full effect map: FINDINGS.md.
- The base IGNORES a spring's centre offset (measured on both axes, both modes). v0.3-v0.4 built the boost pull on
  it, so that pull never existed. Pushes are constant forces on top of the spring.
- Menus: the game keeps re-sending the LAST flight frame byte-for-byte (Arena Commander menu, 2026-12-02: 1,359
  identical frames; the longest identical run while flying was 15). 3 s of identical frames = not flying.
- Nav mode: guns still report powered and ready, but shields are off. Nav = no gun effects (5.0 reports the master
  mode itself; 4.10 is read as shield generators off).
- Missile mode = every gun reports ready_to_fire false at once (the red button; 23:10:30 and 23:10:33). Damage only
  ever knocks out one gun at a time. In missile mode the trigger launches a missile, not the guns.
- Firing = the fire buttons on the joystick the game sees (Sub: Gremlin vJoy js2: 1 = group, 6 = all) +
  powered guns. ready_to_fire flicker was tried first: it works on some ships (Galaxy, GLSN) and never on
  others (Avenger), and it false-fires when switching to missile mode.

- The base can be switched off and on while the bridge runs: it drops the base and looks for it every 3 s.

Test: tests/replay.py plays recorded flights to a bridge started with --fake (logs every base command); compare
the logs of two versions. See tests/README.md.
"""
import argparse
import json
import os
import random
import signal
import sys
import time

import moza
import schema
import sdk_fetch
import telemetry
from common import Out, log, open_log
from countermeasures import Countermeasures
from damage import Damage
from flight import Flight
from guns import Guns, Trigger
from systems import Systems
from vtol import Vtol
from telemetry import S

HERE = os.path.dirname(os.path.abspath(__file__))

ap = argparse.ArgumentParser()
for name, default, help_ in [
        ("spring", 0.3, "centring spring"), ("aero", 0.4, "stiffer in atmosphere"), ("aero-damp", 1.0, "stick drag in atmosphere"),
        ("g-load", 1.0, "stick loads up with turning G (1 = reaches 100% at the ship's G max)"), ("travel", 0.35, "centre shift on throttle accel/decel"),
        ("boost", 1.0, "boost push"), ("boost-rumble", 0.6, "rumble while boosting"),
        ("engine", 0.5, "engine spool-up/down"), ("hum", 0.06, "engine idle hum"),
        ("thrust", 0.35, "thruster rumble"),
        ("hits", 0.3, "jolts while taking fire (the HIT light also flashes on near misses)"), ("missile", 0.4, "missile warning pulses"), ("crash", 1.0, "impact knock + destroyed tumble"),
        ("missile_hit", 0.9, "incoming missile strikes"), ("launch", 0.5, "your missile launches"),
        ("flares", 0.5, "flare pops / chaff blast"),
        ("guns", 0.8, "gun buzz"), ("cannons", 0.5, "cannon kick"), ("buffet", 0.8, "atmosphere buffet"),
        ("landing", 0.6, "touchdown, gear, decoupled"), ("damage-rough", 0.6, "rough running when damaged / hot"),
        ("fuel", 0.6, "low fuel + boost running dry"), ("quantum", 0.7, "quantum travel"),
        ("mode-shift", 0.7, "NAV <-> SCM switch: spool hum and settle (5.0)"),
        ("g-strain", 0.8, "heartbeat under sustained high G"),
        ("vtol", 0.6, "VTOL swing, groan and settle; VTOL-mode stress (ground effect, airflow)"),
        ("size-scale", 0.0, "big ships rumble less and slower (thrusters, boost, buffet; ships.json); 0 = off"),
        ("master", 1.0, "hard ceiling")]:
    ap.add_argument(f"--{name}", type=float, default=default, help=f"{help_} 0..1 (default {default})")
ap.add_argument("--fire-joy", type=int, default=1, help="Windows joystick id that carries the fire buttons (Sub: vJoy, SC js2)")
ap.add_argument("--fire-group-button", type=int, default=1, help="button that fires the active weapon group (half trigger)")
ap.add_argument("--fire-all-button", type=int, default=6, help="button that fires all guns (full trigger)")
ap.add_argument("--stick-x", choices=("yaw", "roll"), default="roll", help="left/right on the stick flies yaw or roll")
ap.add_argument("--accel-min", type=float, default=4.0, help="m/s2 of speed change before any pull")
ap.add_argument("--invert-pull", action="store_true", help="swap the forward/back pull direction")
ap.add_argument("--port", type=int, default=2942)
ap.add_argument("--passphrase", default="", help="Star Citizen 5.0+: the Game Telemetry Passphrase from Options > Comms, FOIP, VR & Head Tracking")
ap.add_argument("--game-dir", default=None, help="Star Citizen channel folder (default: the LIVE folder in the standard install path)")
ap.add_argument("--settings", default=os.path.join(HERE, "settings.json"), help="settings file (any flag, by its name with - or _)")
ap.add_argument("--dry", action="store_true", help="read telemetry and log decisions, send nothing to the base")
ap.add_argument("--fake", action="store_true", help="test: log every base command instead of sending it")
ap.add_argument("--log", default=os.path.join(HERE, "bridge.log"), help="log file (tests write their own)")
pre, _ = ap.parse_known_args()
if os.path.exists(pre.settings):          # settings.json sets the defaults; flags on the command line still win
    with open(pre.settings, encoding="utf-8") as f:
        ap.set_defaults(**{k.replace("-", "_"): v for k, v in json.load(f).items() if not k.startswith("_")})
args = ap.parse_args()
# A launcher (e.g. SC Telemetry Hub) can hand the passphrase over in the environment rather than on the command line,
# where other programs can read it. It beats settings.json; a --passphrase flag still beats it.
if os.environ.get("SC_TELEMETRY_PASSPHRASE") and not any(a.split("=")[0] == "--passphrase" for a in sys.argv[1:]):
    args.passphrase = os.environ["SC_TELEMETRY_PASSPHRASE"]

open_log(args.log)


EFFECTS = [("spring_y", moza.FX_SPRING, 1), ("boost", moza.FX_SINE, 2), ("energy", moza.FX_SINE, 3),
           ("buffet_y", moza.FX_SINE, 4), ("ballistic", moza.FX_SQUARE, 5), ("kick_y", moza.FX_CONSTANT, 6),
           ("kick_x", moza.FX_CONSTANT, 7), ("damper_y", moza.FX_DAMPER, 8), ("spring_x", moza.FX_SPRING, 9),
           ("damper_x", moza.FX_DAMPER, 10), ("push", moza.FX_CONSTANT, 11), ("buffet_x", moza.FX_SINE, 12),
           ("engine", moza.FX_SINE, 13), ("thrust_y", moza.FX_SINE, 15),
           ("thrust_x", moza.FX_SINE, 16), ("hit_y", moza.FX_CONSTANT, 17), ("hit_x", moza.FX_CONSTANT, 18),
           ("warn", moza.FX_SQUARE, 19), ("crash", moza.FX_SQUARE, 20), ("crash_x", moza.FX_SQUARE, 21),
           ("launch", moza.FX_SINE, 22), ("flare", moza.FX_SQUARE, 23), ("chaff_y", moza.FX_SQUARE, 24),
           ("mech", moza.FX_SINE, 14), ("rough", moza.FX_SQUARE, 25), ("qt", moza.FX_SINE, 26),
           ("vtol_swing", moza.FX_CONSTANT, 27), ("vtol_stress", moza.FX_SINE, 28),
           ("vtol_groan", moza.FX_SINE, 29)]   # last: see SHARE


# The v0.7 effects use slots never tried on the base before (14, 25, 26). If the base refuses one, it borrows a
# same-type effect that rarely plays at the same moment, instead of the bridge giving no forces at all.
SHARE = {"mech": "launch", "rough": "chaff_y", "qt": "boost",
         "vtol_swing": "kick_y", "vtol_stress": "buffet_y", "vtol_groan": "mech"}


def setup(fb):
    """Reset the base and register every effect -> {name: effect id}."""
    fb.control(moza.CTRL_RESET)
    fb.control(moza.CTRL_START)
    fx = {}
    for name, kind, index in EFFECTS:
        try:
            fx[name] = fb.new_effect(kind, index)
        except moza.MozaError as e:
            if name not in SHARE:
                raise
            fx[name] = fx[SHARE[name]]
            log(f"base refused effect slot {index} ({e}): {name} shares {SHARE[name]}")
    return fx


def open_base(sdk):
    """-> (base, effects), or (None, None) while the base is off, unplugged or has force feedback disabled.
    Called every 3 s while there is no base, so it only logs when the reason changes."""
    global _why
    fb, why = None, "not found (switched off?)"
    try:
        info = moza.find_flight_base(sdk.devices(wait_s=0))
        if info:
            fb = moza.FlightBase(sdk, info, max_fraction=args.master)
            if fb.ffb_enabled() == 0:
                why = "found, but force feedback is disabled in MOZA Cockpit"
            else:
                fx = setup(fb)
                log("base connected")
                _why = None
                return fb, fx
    except moza.MozaError as e:
        why = f"not ready ({e})"
    if fb:
        try:
            fb.close()
        except moza.MozaError:
            pass
    if why != _why:
        log(f"base {why}: checking every 3 s")
        _why = why
    return None, None


_why = None


def main():
    try:
        telemetry.load_schema(schema.load(args.game_dir, log))
    except (OSError, RuntimeError) as e:
        log(f"cannot read the game's telemetry schema: {e}")
        return
    telemetry.start(args.port, args.passphrase)
    fb = sdk = fx = None
    if args.fake:
        import sys
        sys.path.insert(0, os.path.join(HERE, "tests"))
        from fakebase import FakeBase
        fb = FakeBase(log)
        random.seed(1)
        fx = setup(fb)
    elif not args.dry:
        if not sdk_fetch.ensure(log):
            return
        sdk = moza.Sdk()
        log(f"MOZA SDK {sdk.initialize()}")
        fb, fx = open_base(sdk)
    log("bridge v0.7 running: " + ", ".join(f"{k} {getattr(args, k.replace('-', '_')):.0%}" for k in
                                             ["spring", "aero", "aero-damp", "g-load", "travel", "boost", "boost-rumble",
                                              "engine", "hum", "thrust", "hits", "missile", "crash", "missile_hit", "launch",
                                              "flares", "guns", "cannons", "buffet", "landing", "damage-rough", "fuel",
                                              "quantum", "mode-shift", "g-strain", "vtol", "size-scale", "master"]) +
        (" (DRY RUN)" if args.dry else ""))

    out = Out(fb, fx)
    trigger = Trigger(args.fire_joy)
    flight, guns = Flight(args, out, trigger), Guns(args, out, trigger)
    damage, cms, systems = Damage(args, out), Countermeasures(args, out), Systems(args, out)
    vtol = Vtol(args, out, systems.timings)
    last_ship, next_look = None, 0.0

    stop = lambda *_: setattr(telemetry, "running", False)
    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGTERM, stop)
    try:
        while telemetry.running:
            try:
                now = time.time()
                if sdk and not out.fb and now >= next_look:
                    out.fb, out.fx = open_base(sdk)
                    next_look = now + 3.0
                fresh = now - S.t < 0.5
                live = fresh and S.seated and not S.frozen
                if S.seated and S.ship != last_ship:
                    log(f"ship: {S.ship}")
                    last_ship = S.ship
                flight.measure(now)
                guns.tick(now, live, flight.last_refresh)
                damage.tick(now, live, fresh)
                cms.tick(now, live)
                damage.warning(now)
                flight.tick(now, live, fresh)
                systems.tick(now, live, flight.ready)
                vtol.tick(now, live)
                time.sleep(0.02)
            except moza.MozaError as e:     # base switched off / unplugged: drop it, keep reading the game
                log(f"base lost ({e}): forces off, looking for it every 3 s")
                try:
                    out.fb.close()
                except moza.MozaError:
                    pass
                out.fb = out.fx = None
    finally:
        telemetry.running = False
        if out.fb:
            out.fb.close()
        if sdk:
            sdk.shutdown()
        log("bridge stopped (stop-all sent)")


if __name__ == "__main__":
    main()
