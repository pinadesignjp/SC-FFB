"use strict";
// Reads Star Citizen's telemetry feed (gRPC, 127.0.0.1:2942) into S, the latest state. Port of telemetry.py.
// Python reads on a background thread; here the stream's frames arrive on the event loop between the main loop's
// 20 ms ticks, which gives the same "latest state" picture.
const grpc = require("@grpc/grpc-js");
const protobuf = require("protobufjs");
require("protobufjs/ext/descriptor");
const { log } = require("./common.cjs");
const { Deque } = require("./common.cjs");

const METHOD = "/sc.game.telemetry.v1.GameTelemetryService/TelemetryStream";

let Resp = null, ANN = {};

/** Builds the message classes from a FileDescriptorSet (schema.load reads it out of the player's game). */
function loadSchema(data) {
  const root = protobuf.Root.fromDescriptor(data);
  root.resolveAll();
  Resp = root.lookupType("sc.game.telemetry.v1.TelemetryStreamResponse");
  const ann = root.lookupType("sc.game.telemetry.v1.VehicleAnnunciator").fields.hit.resolvedType;
  ANN = {};
  for (const [name, number] of Object.entries(ann.values)) ANN[number] = name.replace("ANNUNCIATOR_STATE_", "");
}

/** Quantum travel, plus 2 s after it, while the speed change settles. */
function inQt(now) {
  return now - S.qt_t < 2.0;
}

const S = {
  t: 0.0,
  seated: false,
  ship: "",
  boost: false,
  boost_output: 0.0,
  speed: 0.0,
  g: 0.0,
  density: 0.0,
  guns: [],             // [name, powered, in_active_group, ready_to_fire] for every gun of the current seat
  stagger: false,       // staggered fire setting
  powerplants: false,
  engines: false,
  landed: false,
  burn: 0.0,            // hydrogen burn rate, fraction of tank per second (smoothed)
  turn: 0.0,            // heading rate, deg/s, + = turning right (smoothed)
  vert: 0.0,            // vertical acceleration, m/s2 (change of vertical speed)
  shields: false,       // shield generators powered (off in nav mode)
  cm: new Map(),        // countermeasure type (1 decoy, 2 noise) -> amount left (Map: keeps the feed's order)
  hit: false,           // HIT annunciator flashing (taking fire)
  missile: 0,           // 0 none, 1 lock (MINOR_ON), 2 incoming (MAJOR_ON / MAJOR_FLASHING)
  health: 100.0,        // pilot health; 0 = destroyed
  g_max: 0.0,           // the ship's G gauge maximum (Gladius ~19, Stalker ~15.6); 0 when not reported
  frozen: false,        // the game is repeating one frame (menus)
  gear: 0,              // 1 retracted, 2 deploying, 3 deployed, 4 retracting (0 = not reported)
  vtol: 0,              // same states as gear, for the VTOL nacelles (0 = not reported / no VTOL)
  radar: 0.0,           // radar altitude, m (0 = not reported)
  vsi: 0.0,             // vertical speed, m/s (- = sinking)
  coupled: true,        // IFCS coupled; false = decoupled mode
  thr: "", pwr: "", cool: "", qdrv: "",   // annunciators: thrusters, power, cooling, quantum drive
  h2: 1.0,              // hydrogen fuel, 0..1
  boost_res: 1.0,       // boost reserves, 0..1
  boost_critical: false, // reserves under 25%
  qt_t: 0.0,            // last frame that looked like quantum travel
};

const state = { running: true };
const fuelHist = new Deque(10);   // ~0.6 s of [time, hydrogen fuel, heading, vertical speed]

// protobuf reads an unset sub-message as all defaults in Python; protobufjs leaves it null. These give Python's view.
const EMPTY = new Map();
function sub(m, name) {
  if (m[name] != null) return m[name];
  const type = m.$type.fields[name].resolvedType;
  if (!EMPTY.has(type)) EMPTY.set(type, type.create());
  return EMPTY.get(type);
}
const num = (v) => (v == null ? 0 : Number(v));
const bool = (v) => (v == null ? false : !!v);

let call = null;
const now_ = () => (performance.timeOrigin + performance.now()) / 1000;

function start(port) {
  reader(port);
}

function stop() {
  state.running = false;
  if (call) call.cancel();
}

async function reader(port) {
  let waiting = false;
  while (state.running) {
    const client = new grpc.Client(`127.0.0.1:${port}`, grpc.credentials.createInsecure());
    if (!waiting) { // said once, not every second while the game is closed
      log("telemetry: waiting for the game");
      waiting = true;
    }
    let lastRaw = null, sameSince = 0.0;
    const code = await new Promise((resolve) => {
      call = client.makeServerStreamRequest(METHOD, () => Buffer.alloc(0), (b) => b, {}, {});
      call.on("data", (raw) => {
        if (!state.running) return;
        const m = Resp.decode(raw);
        const now = now_();
        if (waiting) {
          log("telemetry: connected");
          waiting = false;
        }
        S.t = now;
        if (lastRaw === null || !raw.equals(lastRaw)) {
          lastRaw = raw;
          sameSince = now;
        }
        const wasFrozen = S.frozen;
        S.frozen = now - sameSince > 3.0;
        if (S.frozen !== wasFrozen) {
          log(S.frozen ? "telemetry: game is repeating one frame (menu?) -> treating as not flying"
            : "telemetry: live frames again");
        }
        // health is read even out of the seat: when the ship blows up, the vehicle leaves the feed on the
        // same frame health hits 0 (C2 into the ground, 2026-12-02 22:47:59)
        if (m.actor != null && sub(m.actor, "vitals").health != null) {
          S.health = num(m.actor.vitals.health.current);
        }
        S.seated = m.vehicle != null;
        if (S.seated) {
          const v = sub(m.vehicle, "state");
          const flight = sub(v, "flight");
          const ins = sub(flight, "instruments");
          const gm = sub(ins, "g_meter");
          const boost = sub(ins, "boost");
          // quantum travel (Galaxy jump, 2026-12-02 15:45:27-15:48:19): ESP and G-safe both go off, the
          // speed FREEZES (575.39 m/s for 3 minutes) and the G meter reads exactly 0. Boosting also turns
          // G-safe (and sometimes ESP) off, but its G is never 0 and its speed keeps changing. A jump that
          // starts from a standstill (speed frozen at 0) is NOT caught: the Galaxy also sat at 0 for 4 min
          // with both flags off and no fuel used (17:17), which was not a jump.
          const st = sub(flight, "settings");
          const speed = num(ins.speed);
          if (!bool(sub(st, "ifcs_esp").active) && !bool(sub(st, "ifcs_g_safe").active) && num(gm.current) === 0.0
            && speed > 1 && speed === S.speed) {
            S.qt_t = now;
          }
          S.ship = v.class_name || "";
          S.speed = speed;
          S.boost = bool(boost.engaged);
          S.boost_output = num(boost.output);
          S.g = num(gm.current);
          S.g_max = num(gm.max);
          const a = sub(v, "annunciators");
          const ann = (k) => (ANN[num(a[k])] !== undefined ? ANN[num(a[k])] : "");
          S.hit = ann("hit") === "MAJOR_FLASHING";
          const misl = ann("misl");
          S.missile = misl.startsWith("MAJOR") ? 2 : misl === "MINOR_ON" ? 1 : 0;
          // space reports a trace of air (0.0026 on 2026-12-02), enough for 13% drag at 420 m/s: call it vacuum
          const rho = num(ins.atmospheric_density);
          S.density = rho >= 0.02 ? rho : 0.0;
          const w = sub(m, "weapons");
          S.guns = (w.weapons || []).map((g) => [g.name || "", bool(g.is_powered), bool(g.contained_in_preset), bool(g.ready_to_fire)]);
          S.cm = new Map((w.countermeasures || []).map((c) => [num(c.type), num(c.amount)]));
          S.stagger = bool(sub(w, "settings").staggered_fire);
          const power = sub(v, "power");
          S.powerplants = bool(power.powerplants);
          S.engines = bool(power.engines);
          S.shields = bool(power.shield_generators);
          const fs = sub(flight, "state");
          S.landed = bool(fs.is_landed);
          S.gear = num(fs.gear);
          S.vsi = num(ins.vertical_speed_indicator);
          S.vtol = num(fs.vtol);
          S.radar = num(ins.radar_altitude);
          S.coupled = bool(sub(st, "ifcs_coupled").active);
          S.thr = ann("thr"); S.pwr = ann("pwr"); S.cool = ann("cool"); S.qdrv = ann("qdrv");
          S.h2 = num(ins.hydrogen_fuel);
          S.boost_res = num(boost.reserves);
          S.boost_critical = bool(boost.critical);
          fuelHist.append([now, num(ins.hydrogen_fuel), num(ins.heading), num(ins.vertical_speed_indicator)]);
          const f0 = fuelHist[0], f1 = fuelHist[fuelHist.length - 1];
          if (fuelHist.length > 4 && f1[0] - f0[0] > 0.3) {
            const dt = f1[0] - f0[0];
            S.burn = Math.max(0.0, (f0[1] - f1[1]) / dt);   // refuel = 0, not negative
            const dh = pyMod(f1[2] - f0[2] + 540, 360) - 180; // wrap 359 -> 1 = +2
            S.turn = dh / dt;
            S.vert = (f1[3] - f0[3]) / dt;
          }
        } else {
          S.boost = false;
        }
      });
      call.on("error", () => { /* the status event below has the code */ });
      call.on("status", (s) => resolve(s.code));
    });
    call = null;
    client.close();
    if (code === grpc.status.OK) log("telemetry: stream ended");
    else if (code !== grpc.status.UNAVAILABLE && state.running) log(`telemetry: ${grpc.status[code]}`);
    if (!state.running) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** Python's % on floats: the result takes the sign of the divisor. */
function pyMod(a, b) {
  const r = a % b;
  return r !== 0 && (r < 0) !== (b < 0) ? r + b : r;
}

module.exports = { S, state, loadSchema, inQt, start, stop, fuelHist };
