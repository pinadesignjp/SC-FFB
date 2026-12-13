"""Reads Star Citizen's telemetry feed (gRPC, 127.0.0.1:2942) into S, the latest state, on a background thread."""
import collections
import threading
import time

import grpc
from google.protobuf import descriptor_pb2, descriptor_pool, message_factory

from common import log

METHOD = "/sc.game.telemetry.v1.GameTelemetryService/TelemetryStream"

Resp, ANN = None, {}


def load_schema(data):
    """Builds the message classes from a FileDescriptorSet (schema.load reads it out of the player's game)."""
    global Resp, ANN
    pool = descriptor_pool.DescriptorPool()
    for f in descriptor_pb2.FileDescriptorSet.FromString(data).file:
        pool.Add(f)
    Resp = message_factory.GetMessageClass(pool.FindMessageTypeByName("sc.game.telemetry.v1.TelemetryStreamResponse"))
    ann = pool.FindMessageTypeByName("sc.game.telemetry.v1.VehicleAnnunciator").fields_by_name["hit"].enum_type
    ANN = {v.number: v.name.replace("ANNUNCIATOR_STATE_", "") for v in ann.values}


def in_qt(now):
    """Quantum travel, plus 2 s after it, while the speed change settles."""
    return now - S.qt_t < 2.0


class State:
    t = 0.0
    seated = False
    ship = ""
    boost = False
    boost_output = 0.0
    speed = 0.0
    g = 0.0
    density = 0.0
    guns = ()             # (name, powered, in_active_group, ready_to_fire) for every gun of the current seat
    stagger = False       # staggered fire setting
    powerplants = False
    engines = False
    landed = False
    burn = 0.0            # hydrogen burn rate, fraction of tank per second (smoothed)
    turn = 0.0            # heading rate, deg/s, + = turning right (smoothed)
    vert = 0.0            # vertical acceleration, m/s2 (change of vertical speed)
    shields = False       # shield generators powered (off in nav mode)
    cm = {}               # countermeasure type (1 decoy, 2 noise) -> amount left
    hit = False           # HIT annunciator flashing (taking fire)
    missile = 0           # 0 none, 1 lock (MINOR_ON), 2 incoming (MAJOR_ON / MAJOR_FLASHING)
    health = 100.0        # pilot health; 0 = destroyed
    g_max = 0.0           # the ship's G gauge maximum (Gladius ~19, Stalker ~15.6); 0 when not reported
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


S = State()
running = True
fuel_hist = collections.deque(maxlen=10)   # ~0.6 s of (time, hydrogen fuel, heading, vertical speed)


def start(port):
    threading.Thread(target=_reader, args=(port,), daemon=True).start()


def _reader(port):
    waiting = False
    while running:
        try:
            ch = grpc.insecure_channel(f"127.0.0.1:{port}")
            call = ch.unary_stream(METHOD, request_serializer=lambda _: b"",
                                   response_deserializer=lambda b: (b, Resp.FromString(b)))
            if not waiting:                     # said once, not every second while the game is closed
                log("telemetry: waiting for the game")
                waiting = True
            last_raw, same_since = None, 0.0
            for raw, m in call(None):
                now = time.time()
                if waiting:
                    log("telemetry: connected")
                    waiting = False
                S.t = now
                if raw != last_raw:
                    last_raw, same_since = raw, now
                was_frozen, S.frozen = S.frozen, now - same_since > 3.0
                if S.frozen != was_frozen:
                    log("telemetry: game is repeating one frame (menu?) -> treating as not flying" if S.frozen
                        else "telemetry: live frames again")
                # health is read even out of the seat: when the ship blows up, the vehicle leaves the feed on the
                # same frame health hits 0 (C2 into the ground, 2026-12-02 22:47:59)
                if m.HasField("actor") and m.actor.vitals.HasField("health"):
                    S.health = m.actor.vitals.health.current
                S.seated = m.HasField("vehicle")
                if S.seated:
                    v = m.vehicle.state
                    ins = v.flight.instruments
                    # quantum travel (Galaxy jump, 2026-12-02 15:45:27-15:48:19): ESP and G-safe both go off, the
                    # speed FREEZES (575.39 m/s for 3 minutes) and the G meter reads exactly 0. Boosting also turns
                    # G-safe (and sometimes ESP) off, but its G is never 0 and its speed keeps changing. A jump that
                    # starts from a standstill (speed frozen at 0) is NOT caught: the Galaxy also sat at 0 for 4 min
                    # with both flags off and no fuel used (17:17), which was not a jump.
                    st = v.flight.settings
                    if (not st.ifcs_esp.active and not st.ifcs_g_safe.active and ins.g_meter.current == 0.0
                            and ins.speed > 1 and ins.speed == S.speed):
                        S.qt_t = now
                    S.ship, S.speed = v.class_name, ins.speed
                    S.boost, S.boost_output = ins.boost.engaged, ins.boost.output
                    S.g = ins.g_meter.current
                    S.g_max = ins.g_meter.max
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
                    S.shields = v.power.shield_generators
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
            if e.code() != grpc.StatusCode.UNAVAILABLE:
                log(f"telemetry: {e.code().name}")
        time.sleep(1.0)
