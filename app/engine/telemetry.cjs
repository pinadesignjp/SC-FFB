"use strict";
// Reads Star Citizen's telemetry feed (gRPC, 127.0.0.1:2942) into S, the latest state. Port of telemetry.py.
// Python reads on a background thread; here the stream's frames arrive on the event loop between the main loop's
// 20 ms ticks, which gives the same "latest state" picture.
//
// Star Citizen 5.0 (CIG's official Telemetry, 2026-12-18) needs a passphrase: every call sends
// "authorization: Bearer <passphrase>", copied by the player from Options > Comms, FOIP, VR & Head Tracking > Game
// Telemetry Passphrase. 4.10 ignores the header. A wrong or missing passphrase ends the call with UNAUTHENTICATED; then
// we stop dialing, as CIG's own client does: retrying with the same passphrase only feeds the game's throttle (after a
// burst of wrong ones the game refuses EVERY client for up to 1 s, StarDeck included). The player saves a new one in
// the settings, which restarts the engine. 5.0's schema is 4.10's plus new fields, so every 4.10 field below still
// reads the same; the 5.0 fields (game, header, master_mode, quantum_travel) replace 4.10 guesses where present.
const grpc = require("@grpc/grpc-js");
const protobuf = require("protobufjs");
require("protobufjs/ext/descriptor");
const { log } = require("./common.cjs");
const { Deque } = require("./common.cjs");

const METHOD = "/sc.game.telemetry.v1.GameTelemetryService/TelemetryStream";

let Resp = null, ANN = {}, QT_TRAVELING = -1, MM_NAV = -1, GS_IN_GAME = -1, OP_MISSILE = -1;

/** Builds the message classes from a FileDescriptorSet (schema.load reads it out of the player's game). */
function loadSchema(data) {
  const root = protobuf.Root.fromDescriptor(data);
  root.resolveAll();
  Resp = root.lookupType("sc.game.telemetry.v1.TelemetryStreamResponse");
  const ann = root.lookupType("sc.game.telemetry.v1.VehicleAnnunciator").fields.hit.resolvedType;
  ANN = {};
  for (const [name, number] of Object.entries(ann.values)) ANN[number] = name.replace("ANNUNCIATOR_STATE_", "");
  // 5.0 enums; absent in 4.10's schema (then -1, which no frame carries)
  const en = (type, name) => { try { return root.lookupEnum(type).values[name]; } catch { return -1; } };
  QT_TRAVELING = en("sc.game.telemetry.v1.QuantumTravelState", "QUANTUM_TRAVEL_STATE_TRAVELING");
  MM_NAV = en("sc.game.telemetry.v1.VehicleMasterMode", "VEHICLE_MASTER_MODE_NAVIGATION");
  GS_IN_GAME = en("sc.game.telemetry.v1.GameState", "GAME_STATE_IN_GAME");
  OP_MISSILE = en("sc.game.telemetry.v1.ActorOperatorMode", "ACTOR_OPERATOR_MODE_MISSILE");
}

/** Quantum travel, plus 2 s after it, while the speed change settles. */
// quantum travel or a jump point transit, plus 2 s after a jump (3 s after a transit, for the exit)
function inQt(now) {
  return now - S.qt_t < 2.0 || S.transit || now - S.transit_end < 3.0;
}

const S = {
  t: 0.0,
  seated: false,
  ship: "",
  boost: false,
  boost_output: 0.0,
  speed: 0.0,
  g: 0.0,
  g_impact: 0.0,        // G for impact detection: on 5.0 the lower of the last two frames (one-frame spikes are noise)
  density: 0.0,
  guns: [],             // [name, powered, in_active_group, ready_to_fire] for every gun of the current seat
  stagger: false,       // staggered fire setting
  missile_op: null,     // 5.0: the game's own missile operator mode (true/false); null on 4.10, which has none
  powerplants: false,
  engines: false,
  landed: false,
  burn: 0.0,            // hydrogen burn rate, fraction of tank per second (smoothed)
  turn: 0.0,            // heading rate, deg/s, + = turning right (smoothed)
  vert: 0.0,            // vertical acceleration, m/s2 (change of vertical speed)
  nav: false,           // NAV master mode: no guns (5.0 master_mode; 4.10: shield generators off)
  accel_s: 0.0,         // speed change in m/s2, smoothed, worked out by flight.cjs (+ speeding up)
  accel_raw: 0.0,       // speed change in m/s2 over the last 0.75 s, unsmoothed, worked out by flight.cjs
  mm_spooled: null,     // 5.0: false while the ship spools into a new master mode; null on 4.10
  cm: new Map(),        // countermeasure type (1 decoy, 2 noise) -> amount left (Map: keeps the feed's order)
  hit: false,           // HIT annunciator flashing (taking fire)
  shield: null,         // 5.0: overall shield level 0-1 (null: no shields, or 4.10)
  faces: [],            // 5.0: shield level per face, Front, Back, Left, Right (1, 2 or 4 faces)
  hull: null,           // 5.0: hull health 0-1 over all items (null: not reported, or 4.10)
  missile: 0,           // 0 none, 1 lock (MINOR_ON), 2 incoming (MAJOR_ON / MAJOR_FLASHING)
  health: 100.0,        // pilot health; 0 = destroyed
  g_max: 0.0,           // the ship's G gauge maximum (Gladius ~19, Stalker ~15.6); 0 when not reported (always on 5.0)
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
  transit: false,       // inside a jump point (wormhole) tunnel
  transit_speed: 0.0,   // the speed frozen at the entry
  transit_start: 0.0,
  transit_end: -1e9,    // when the last transit ended
};

// auth: "" while fine; "missing" / "wrong" once the game refused the passphrase (we then stop dialing)
const state = { running: true, auth: "" };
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

function start(port, passphrase = "") {
  reader(port, String(passphrase || "").trim());
}

function stop() {
  state.running = false;
  if (call) call.cancel();
}

async function reader(port, passphrase) {
  let waiting = false;
  const md = new grpc.Metadata();
  if (passphrase) md.set("authorization", `Bearer ${passphrase}`);
  while (state.running) {
    const client = new grpc.Client(`127.0.0.1:${port}`, grpc.credentials.createInsecure());
    if (!waiting) { // said once, not every second while the game is closed
      log("telemetry: waiting for the game");
      waiting = true;
    }
    let lastRaw = null, sameSince = 0.0, lastSeq = null;
    const code = await new Promise((resolve) => {
      call = client.makeServerStreamRequest(METHOD, () => Buffer.alloc(0), (b) => b, {}, md, {});
      call.on("data", (raw) => {
        if (!state.running) return;
        const m = Resp.decode(raw);
        const now = now_();
        if (waiting) {
          log("telemetry: connected");
          waiting = false;
        }
        S.t = now;
        state.auth = "";
        // Not flying in a menu. 4.10 re-sends the last frame byte-for-byte. 5.0 frames always differ (header.sequence
        // and game.debug change), so there a repeated sequence means a re-sent frame, and game says pause menu or
        // loading outright (PTU 5.0.205, 2026-12-18: menu_open true, every frame new).
        const seq = m.header != null ? String(m.header.sequence) : null;
        if (seq !== null ? seq !== lastSeq : (lastRaw === null || !raw.equals(lastRaw))) {
          lastRaw = raw;
          lastSeq = seq;
          sameSince = now;
        }
        const g = m.game;
        const inMenu = g != null && (bool(g.menu_open) || (num(g.state) !== 0 && num(g.state) !== GS_IN_GAME));
        const wasFrozen = S.frozen;
        S.frozen = now - sameSince > 3.0 || inMenu;
        if (S.frozen !== wasFrozen) {
          log(S.frozen ? (inMenu ? "telemetry: game menu open -> treating as not flying"
            : "telemetry: game is repeating one frame (menu?) -> treating as not flying")
            : "telemetry: live frames again");
        }
        // health is read even out of the seat: when the ship blows up, the vehicle leaves the feed on the
        // same frame health hits 0 (C2 into the ground, 2026-12-02 22:47:59)
        if (m.actor != null && sub(m.actor, "vitals").health != null) {
          S.health = num(m.actor.vitals.health.current);
        }
        // 5.0 says when the seat is in missile operator mode (PTU 5.0.205: switches with the red button, and stays
        // COMBAT on a power-down, where the guns-not-ready guess below took a power-down for missile mode)
        S.missile_op = m.header != null ? num(sub(sub(m, "actor"), "state").operator_mode) === OP_MISSILE : null;
        S.shield = null; S.faces = []; S.hull = null;
        S.seated = m.vehicle != null;
        if (S.transit && !S.seated) { S.transit = false; S.transit_end = now; }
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
          // 5.0 says it outright: quantum_travel.state TRAVELING (only on ships with a quantum drive).
          const st = sub(flight, "settings");
          const speed = num(ins.speed);
          if (v.quantum_travel != null) {
            if (num(v.quantum_travel.state) === QT_TRAVELING) S.qt_t = now;
          } else if (!bool(sub(st, "ifcs_esp").active) && !bool(sub(st, "ifcs_g_safe").active) && num(gm.current) === 0.0
            && speed > 1 && speed === S.speed) {
            S.qt_t = now;
          }
          // jump point (wormhole) transit (notes in telemetry.py): a flat 203.94 G with the speed frozen at the entry
          // value for the whole ~91 s tunnel, G bursts of 1-50 G, then the speed breaks out at the exit. A crash never
          // holds an identical G and an identical speed for two frames in a row.
          const gNow = num(gm.current);
          if (S.transit) {
            if (Math.abs(speed - S.transit_speed) > 0.5) {
              S.transit = false; S.transit_end = now;
              log(`jump point transit over (${(now - S.transit_start).toFixed(0)} s): out at ${speed.toFixed(0)} m/s`);
            }
          } else if (gNow >= 150 && gNow === S.g && speed === S.speed) {
            S.transit = true; S.transit_speed = speed; S.transit_start = now;
            log(`JUMP POINT TRANSIT: G meter held at ${gNow.toFixed(0)}, speed frozen at ${speed.toFixed(1)} m/s`);
          }
          S.ship = v.class_name || "";
          S.speed = speed;
          S.boost = bool(boost.engaged);
          S.boost_output = num(boost.output);
          // 5.0's G reading has one-frame spikes in plain flight (4.1 -> 20.7 -> 4.2; the peak marker caught 51.6 G
          // between two frames, no bump, 2026-12-18), while a real crash stays high for frames (Vanguard: 89, 166, 63 G).
          // So on 5.0 an impact needs two frames in a row over the threshold; 4.10 keeps the single frame.
          const g = num(gm.current);
          S.g_impact = m.header != null ? Math.min(g, S.g) : g;
          S.g = g;
          // 4.10's g_meter.max is a steady per-ship gauge top (the C2 read 7.1 through a 1,143 G crash). 5.0's is the PEAK
          // G pulled since the last reset: 9.2 -> 52.1 in one Vanguard flight (2026-12-18). Used as the ship's limit it
          // would weaken G load and hide crashes (impact needs 2x it), so on 5.0 (frames carry a header) it is 'not
          // reported': G load tops out at 15 G and impacts start at 30 G.
          S.g_max = m.header != null ? 0.0 : num(gm.max);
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
          // NAV mode: 5.0 reports the master mode; 4.10 only showed it as shield generators off
          S.nav = v.master_mode != null ? num(v.master_mode.mode) === MM_NAV : !bool(power.shield_generators);
          S.mm_spooled = v.master_mode != null ? bool(v.master_mode.spooled) : null;
          // 5.0: real damage. Shield level + faces (Front, Back, Left, Right; 1, 2 or 4) and hull health (all items).
          // Sub's Vanguard, PTU 5.0.205: about -0.6% shield per hit; hull -0.03% to -2% per hit, destroyed near 60%.
          S.shield = v.shields != null ? num(v.shields.level) : null;
          S.faces = v.shields != null ? (v.shields.faces || []).map(num) : [];
          S.hull = v.health != null ? num(v.health) : null;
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
    if (code === grpc.status.UNAUTHENTICATED) {
      state.auth = passphrase ? "wrong" : "missing";
      log(passphrase
        ? "telemetry: the game refused the passphrase (made a new one?). Copy it again from Options > Comms, FOIP, VR & Head Tracking > Game Telemetry Passphrase into SC FFB settings"
        : "telemetry: the game wants a passphrase. Copy it from Options > Comms, FOIP, VR & Head Tracking > Game Telemetry Passphrase into SC FFB settings");
      break;   // retrying the same passphrase only feeds the game's throttle; saving settings restarts the engine
    }
    if (code === grpc.status.OK) log("telemetry: stream ended");
    else if (code !== grpc.status.UNAVAILABLE && state.running) log(`telemetry: ${grpc.status[code]}`);
    if (!state.running) break;
    // RESOURCE_EXHAUSTED: the game's throttle after wrong passphrases (ours or another app's) lasts up to 1 s
    await new Promise((r) => setTimeout(r, code === grpc.status.RESOURCE_EXHAUSTED ? 2000 : 1000));
  }
}

/** Python's % on floats: the result takes the sign of the divisor. */
function pyMod(a, b) {
  const r = a % b;
  return r !== 0 && (r < 0) !== (b < 0) ? r + b : r;
}

module.exports = { S, state, loadSchema, inQt, start, stop, fuelHist };
