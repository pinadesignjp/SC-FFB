"""Reads Star Citizen's telemetry feed (gRPC, 127.0.0.1:2942) into S, the latest state, on a background thread.

Star Citizen 5.0 needs a passphrase: every call sends "authorization: Bearer <passphrase>" (4.10 ignores it). On
UNAUTHENTICATED we stop dialing, as CIG's own client does: the same passphrase again only feeds the game's throttle.
5.0's schema is 4.10's plus new fields; the 5.0 fields (game, header, master_mode, quantum_travel) replace 4.10
guesses where present. Notes in app/engine/telemetry.cjs.
"""
import collections
import threading
import time

import grpc
from google.protobuf import descriptor_pb2, descriptor_pool, message_factory

from common import log

METHOD = "/sc.game.telemetry.v1.GameTelemetryService/TelemetryStream"

Resp, ANN = None, {}
QT_TRAVELING = MM_NAV = GS_IN_GAME = OP_MISSILE = -1   # 5.0 enum numbers; -1 on 4.10, which has none


def load_schema(data):
    """Builds the message classes from a FileDescriptorSet (schema.load reads it out of the player's game)."""
    global Resp, ANN
    pool = descriptor_pool.DescriptorPool()
    for f in descriptor_pb2.FileDescriptorSet.FromString(data).file:
        pool.Add(f)
    Resp = message_factory.GetMessageClass(pool.FindMessageTypeByName("sc.game.telemetry.v1.TelemetryStreamResponse"))
    ann = pool.FindMessageTypeByName("sc.game.telemetry.v1.VehicleAnnunciator").fields_by_name["hit"].enum_type
    ANN = {v.number: v.name.replace("ANNUNCIATOR_STATE_", "") for v in ann.values}
    global QT_TRAVELING, MM_NAV, GS_IN_GAME, OP_MISSILE

    def en(t, name):
        try:
            return pool.FindEnumTypeByName(t).values_by_name[name].number
        except KeyError:
            return -1
    QT_TRAVELING = en("sc.game.telemetry.v1.QuantumTravelState", "QUANTUM_TRAVEL_STATE_TRAVELING")
    MM_NAV = en("sc.game.telemetry.v1.VehicleMasterMode", "VEHICLE_MASTER_MODE_NAVIGATION")
    GS_IN_GAME = en("sc.game.telemetry.v1.GameState", "GAME_STATE_IN_GAME")
    OP_MISSILE = en("sc.game.telemetry.v1.ActorOperatorMode", "ACTOR_OPERATOR_MODE_MISSILE")


def has(msg, name):
    """HasField that is False, not an error, for a field this game's schema does not have (4.10 vs 5.0)."""
    return name in msg.DESCRIPTOR.fields_by_name and msg.HasField(name)


def in_qt(now):
    """Quantum travel or a jump point transit, plus 2 s after a jump (3 s after a transit, for the exit) while the
    speed change settles."""
    return now - S.qt_t < 2.0 or S.transit or now - S.transit_end < 3.0


class State:
    t = 0.0
    seated = False
    ship = ""
    boost = False
    boost_output = 0.0
    speed = 0.0
    g = 0.0
    g_impact = 0.0        # G for impact detection: on 5.0 the lower of the last two frames (one-frame spikes are noise)
    density = 0.0
    guns = ()             # (name, powered, in_active_group, ready_to_fire) for every gun of the current seat
    stagger = False       # staggered fire setting
    missile_op = None     # 5.0: the game's own missile operator mode (True/False); None on 4.10, which has none
    powerplants = False
    engines = False
    landed = False
    burn = 0.0            # hydrogen burn rate, fraction of tank per second (smoothed)
    turn = 0.0            # heading rate, deg/s, + = turning right (smoothed)
    vert = 0.0            # vertical acceleration, m/s2 (change of vertical speed)
    nav = False           # NAV master mode: no guns (5.0 master_mode; 4.10: shield generators off)
    accel_s = 0.0         # speed change in m/s2, smoothed, worked out by flight.py (+ speeding up)
    accel_raw = 0.0       # speed change in m/s2 over the last 0.75 s, unsmoothed, worked out by flight.py
    mm_spooled = None     # 5.0: False while the ship spools into a new master mode; None on 4.10
    cm = {}               # countermeasure type (1 decoy, 2 noise) -> amount left
    hit = False           # HIT annunciator flashing (taking fire)
    shield = None         # 5.0: overall shield level 0-1 (None: no shields, or 4.10)
    faces = ()            # 5.0: shield level per face, Front, Back, Left, Right (1, 2 or 4 faces)
    hull = None           # 5.0: hull health 0-1 over all items (None: not reported, or 4.10)
    missile = 0           # 0 none, 1 lock (MINOR_ON), 2 incoming (MAJOR_ON / MAJOR_FLASHING)
    health = 100.0        # pilot health; 0 = destroyed
    g_max = 0.0           # the ship's G gauge maximum (Gladius ~19, Stalker ~15.6); 0 when not reported (always on 5.0)
    frozen = False        # the game is repeating one frame (menus)
    gear = 0              # 1 retracted, 2 deploying, 3 deployed, 4 retracting (0 = not reported)
    vtol = 0              # same states as gear, for the VTOL nacelles (0 = not reported / no VTOL)
    radar = 0.0           # radar altitude, m (0 = not reported)
    vsi = 0.0             # vertical speed, m/s (- = sinking)
    coupled = True        # IFCS coupled; False = decoupled mode
    thr = pwr = cool = qdrv = ""   # annunciators: thrusters, power, cooling, quantum drive
    h2 = 1.0              # hydrogen fuel, 0..1
    boost_res = 1.0       # boost reserves, 0..1
    boost_critical = False   # reserves under 25%
    qt_t = 0.0            # last frame that looked like quantum travel
    transit = False       # inside a jump point (wormhole) tunnel
    transit_speed = 0.0   # the speed frozen at the entry
    transit_start = 0.0
    transit_end = -1e9    # when the last transit ended


S = State()
running = True
auth = ""                  # "missing" / "wrong" once the game refused the passphrase
fuel_hist = collections.deque(maxlen=10)   # ~0.6 s of (time, hydrogen fuel, heading, vertical speed)


def start(port, passphrase=""):
    threading.Thread(target=_reader, args=(port, (passphrase or "").strip()), daemon=True).start()


def _reader(port, passphrase):
    global auth
    waiting = False
    md = (("authorization", f"Bearer {passphrase}"),) if passphrase else None
    while running:
        try:
            ch = grpc.insecure_channel(f"127.0.0.1:{port}")
            call = ch.unary_stream(METHOD, request_serializer=lambda _: b"",
                                   response_deserializer=lambda b: (b, Resp.FromString(b)))
            if not waiting:                     # said once, not every second while the game is closed
                log("telemetry: waiting for the game")
                waiting = True
            last_raw, same_since, last_seq = None, 0.0, None
            for raw, m in call(None, metadata=md):
                now = time.time()
                if waiting:
                    log("telemetry: connected")
                    waiting = False
                S.t = now
                auth = ""
                # menus: 4.10 re-sends the last frame byte-for-byte; 5.0 frames always differ, so there a repeated
                # header.sequence is a re-sent frame and game.menu_open / game.state say it outright
                seq = m.header.sequence if has(m, "header") else None
                if (seq != last_seq) if seq is not None else (raw != last_raw):
                    last_raw, last_seq, same_since = raw, seq, now
                in_menu = has(m, "game") and (m.game.menu_open or m.game.state not in (0, GS_IN_GAME))
                was_frozen, S.frozen = S.frozen, now - same_since > 3.0 or in_menu
                if S.frozen != was_frozen:
                    log(("telemetry: game menu open -> treating as not flying" if in_menu else
                         "telemetry: game is repeating one frame (menu?) -> treating as not flying") if S.frozen
                        else "telemetry: live frames again")
                # health is read even out of the seat: when the ship blows up, the vehicle leaves the feed on the
                # same frame health hits 0 (C2 into the ground, 2026-12-02 22:47:59)
                if m.HasField("actor") and m.actor.vitals.HasField("health"):
                    S.health = m.actor.vitals.health.current
                # 5.0 says when the seat is in missile operator mode (notes in app/engine/telemetry.cjs)
                S.missile_op = (has(m, "actor") and m.actor.state.operator_mode == OP_MISSILE) if has(m, "header") else None
                S.shield, S.faces, S.hull = None, (), None
                S.seated = m.HasField("vehicle")
                if S.transit and not S.seated:
                    S.transit, S.transit_end = False, now
                if S.seated:
                    v = m.vehicle.state
                    ins = v.flight.instruments
                    # quantum travel (Galaxy jump, 2026-12-02 15:45:27-15:48:19): ESP and G-safe both go off, the
                    # speed FREEZES (575.39 m/s for 3 minutes) and the G meter reads exactly 0. Boosting also turns
                    # G-safe (and sometimes ESP) off, but its G is never 0 and its speed keeps changing. A jump that
                    # starts from a standstill (speed frozen at 0) is NOT caught: the Galaxy also sat at 0 for 4 min
                    # with both flags off and no fuel used (17:17), which was not a jump.
                    st = v.flight.settings
                    if has(v, "quantum_travel"):     # 5.0 says it outright
                        if v.quantum_travel.state == QT_TRAVELING:
                            S.qt_t = now
                    elif (not st.ifcs_esp.active and not st.ifcs_g_safe.active and ins.g_meter.current == 0.0
                            and ins.speed > 1 and ins.speed == S.speed):
                        S.qt_t = now
                    # jump point (wormhole) transit, 5.0 LIVE 2026-12-20 (Stanton <-> Pyro both ways; 4.10 Nyx 12-15
                    # alike): the G meter jumps to a flat 203.94 for 5-7 s and the speed freezes at the entry value for
                    # the whole ~91 s tunnel; then G bursts of 1-50 G until the exit, where the speed breaks out (330 ->
                    # 1225 m/s) and bleeds off at 40-50 G in ~2 s. quantum_travel.state stays IDLE. Felt as 13 full-
                    # strength impact knocks in 7 s (63 over two tunnels), G-strain heartbeats and a push at the exit.
                    # A crash never holds an identical G and an identical speed for two frames in a row.
                    g_now, spd = ins.g_meter.current, ins.speed
                    if S.transit:
                        if abs(spd - S.transit_speed) > 0.5:
                            S.transit, S.transit_end = False, now
                            log(f"jump point transit over ({now - S.transit_start:.0f} s): out at {spd:.0f} m/s")
                    elif g_now >= 150 and g_now == S.g and spd == S.speed:
                        S.transit, S.transit_speed, S.transit_start = True, spd, now
                        log(f"JUMP POINT TRANSIT: G meter held at {g_now:.0f}, speed frozen at {spd:.1f} m/s")
                    S.ship, S.speed = v.class_name, ins.speed
                    S.boost, S.boost_output = ins.boost.engaged, ins.boost.output
                    # 5.0's G reading has one-frame spikes; a real crash stays high for frames: on 5.0 an impact
                    # needs two frames in a row over the threshold (notes in app/engine/telemetry.cjs)
                    S.g_impact = min(ins.g_meter.current, S.g) if has(m, "header") else ins.g_meter.current
                    S.g = ins.g_meter.current
                    # 5.0's g_meter.max is the PEAK G since a reset, not the ship's gauge top: ignore it there
                    S.g_max = 0.0 if has(m, "header") else ins.g_meter.max
                    a = v.annunciators
                    S.hit = ANN.get(a.hit, "") == "MAJOR_FLASHING"
                    misl = ANN.get(a.misl, "")
                    S.missile = 2 if misl.startswith("MAJOR") else 1 if misl == "MINOR_ON" else 0
                    # space reports a trace of air (0.0026 on 2026-12-02), enough for 13% drag at 420 m/s: call it vacuum
                    S.density = ins.atmospheric_density if ins.atmospheric_density >= 0.02 else 0.0
                    S.guns = tuple((w.name, w.is_powered, w.contained_in_preset, w.ready_to_fire) for w in m.weapons.weapons)
                    S.cm = {c.type: c.amount for c in m.weapons.countermeasures}
                    S.stagger = m.weapons.settings.staggered_fire
                    S.powerplants, S.engines = v.power.powerplants, v.power.engines
                    S.nav = v.master_mode.mode == MM_NAV if has(v, "master_mode") else not v.power.shield_generators
                    S.mm_spooled = v.master_mode.spooled if has(v, "master_mode") else None
                    # 5.0: real damage (notes in app/engine/telemetry.cjs)
                    if has(v, "shields"):
                        S.shield, S.faces = v.shields.level, tuple(v.shields.faces)
                    if has(v, "health"):
                        S.hull = v.health
                    S.landed = v.flight.state.is_landed
                    S.gear, S.vsi = v.flight.state.gear, ins.vertical_speed_indicator
                    S.vtol, S.radar = v.flight.state.vtol, ins.radar_altitude
                    S.coupled = v.flight.settings.ifcs_coupled.active
                    S.thr, S.pwr, S.cool, S.qdrv = (ANN.get(getattr(a, k), "") for k in ("thr", "pwr", "cool", "qdrv"))
                    S.h2, S.boost_res, S.boost_critical = ins.hydrogen_fuel, ins.boost.reserves, ins.boost.critical
                    fuel_hist.append((now, ins.hydrogen_fuel, ins.heading, ins.vertical_speed_indicator))
                    if len(fuel_hist) > 4 and fuel_hist[-1][0] - fuel_hist[0][0] > 0.3:
                        dt = fuel_hist[-1][0] - fuel_hist[0][0]
                        S.burn = max(0.0, (fuel_hist[0][1] - fuel_hist[-1][1]) / dt)   # refuel = 0, not negative
                        dh = (fuel_hist[-1][2] - fuel_hist[0][2] + 540) % 360 - 180    # wrap 359 -> 1 = +2
                        S.turn = dh / dt
                        S.vert = (fuel_hist[-1][3] - fuel_hist[0][3]) / dt
                else:
                    S.boost = False
                if not running:
                    break
            log("telemetry: stream ended")
        except grpc.RpcError as e:
            if e.code() == grpc.StatusCode.UNAUTHENTICATED:
                auth = "wrong" if passphrase else "missing"
                log("telemetry: the game " + ("refused the passphrase (made a new one?). Copy it again" if passphrase
                    else "wants a passphrase. Copy it") + " from Options > Comms, FOIP, VR & Head Tracking > Game"
                    " Telemetry Passphrase into settings.json (\"passphrase\")")
                return
            if e.code() != grpc.StatusCode.UNAVAILABLE:
                log(f"telemetry: {e.code().name}")
            if e.code() == grpc.StatusCode.RESOURCE_EXHAUSTED:   # the game's throttle after wrong passphrases
                time.sleep(1.0)
        time.sleep(1.0)
