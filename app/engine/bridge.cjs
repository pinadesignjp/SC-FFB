"use strict";
// SC FFB: Star Citizen telemetry -> MOZA AB6 force feedback (v0.7). Port of bridge.py.
//
// Effects, each with its own 0..1 strength flag:
//   --spring      centring once flight ready (limp before)      --aero         stiffer in air (air pressure)
//   --aero-damp   heavy, thick stick in air (resists fast moves)
//   --g-load      stick loads up with turning G, on the axis you are pulling   --travel  push on throttle accel/decel
//   --boost       boost push                                    --boost-rumble rumble while boost is engaged
//   --engine      engine spool-up / spool-down                  --hum          engine idle hum while flight ready
//   --thrust      thruster rumble (from hydrogen burn rate)
//   --hits        random jolts while the HIT warning flashes      --missile      warning pulses on missile lock / incoming
//   --missile_hit blast when an incoming missile strikes you    --launch       your own missile leaving the rail
//   --flares      three pops per flare (decoy); chaff (noise) = eject thump, flight blast +0.6 s, cloud burst +2.0 s
//   --crash       knock on any impact (G spike), shake + 6-knock tumble when the ship is destroyed
//   --stick-x     what left/right on the stick flies: yaw (Sub) or roll (most players). Roll gets no G load.
//   --guns        buzz while fast guns fire (real fire rate)    --cannons      one kick per shot for slow guns
//   --buffet      atmosphere buffet (air density x speed)
//   --landing     touchdown (impact, rebound, bottom-out, shudder), landing gear (doors, strut buzz, lock), decoupled clicks
//   --vtol        VTOL swing, groan and settle; VTOL-mode stress (ground effect, airflow)
//   --size-scale  big ships rumble less and slower (thrusters, boost, buffet; ships.json); 0 = off
//   --damage-rough  rough running while the thruster / power / cooling warnings are on
//   --fuel        low-fuel coughs, boost stuttering and running dry   --quantum  quantum travel entry / drone / exit
//   --master      hard ceiling for every force
//   --overlay     stream overlay: a page + live feed of the stick and its forces for OBS (port --overlay-port)
//   --input-log   CSV of the pilot's learned inputs (pitch, thrust, brake, boost) + stick x/y at ~20 Hz (inputs.cjs)
//
// usage: node engine/bridge.cjs [flags] [--dry] [--fake] [--data <dir>]
//   Stop with Ctrl+C or by killing it: forces end within 0.6 s.
//   --data is the folder for settings.json, the schema cache, the MOZA SDK and the log. From source it defaults to
//   the repo root, so the Python and JS versions share settings, the SDK download and the schema cache. The app
//   passes its own folder (%APPDATA%\SC FFB).
//
// Design notes (all measured with Sub on 2026-12-02, Telemetry FFB mode, LIVE 4.10.201). Each part's own notes live
// at the top of its file: telemetry.cjs (the feed), flight.cjs, guns.cjs, damage.cjs, countermeasures.cjs.
// - The base counts an effect's duration from its START; a parameter update does not extend it. Every force is sent
//   with a 600 ms lifetime and RE-STARTED every 250 ms: holds as long as we want, dies within 0.6 s if we stop.
// - Every effect acts on ONE axis chosen by its direction angle (0 = forward/back, 90 deg = left/right), so springs,
//   drag and buffet are registered once per axis. Full effect map: FINDINGS.md.
// - The base IGNORES a spring's centre offset (measured on both axes, both modes). v0.3-v0.4 built the boost pull on
//   it, so that pull never existed. Pushes are constant forces on top of the spring.
// - Menus: the game keeps re-sending the LAST flight frame byte-for-byte (Arena Commander menu, 2026-12-02: 1,359
//   identical frames; the longest identical run while flying was 15). 3 s of identical frames = not flying.
// - Nav mode: guns still report powered and ready, but shields are off. Nav = no gun effects (5.0 reports the master
//   mode itself; 4.10 is read as shield generators off).
// - Missile mode = every gun reports ready_to_fire false at once (the red button; 23:10:30 and 23:10:33). Damage only
//   ever knocks out one gun at a time. In missile mode the trigger launches a missile, not the guns.
// - Firing = the fire buttons on the joystick the game sees (Sub: Gremlin vJoy js2: 1 = group, 6 = all) +
//   powered guns. ready_to_fire flicker was tried first: it works on some ships (Galaxy, GLSN) and never on
//   others (Avenger), and it false-fires when switching to missile mode.
//
// - The base can be switched off and on while the bridge runs: it drops the base and looks for it every 3 s.
// - Stop-all is sent on a normal stop, on SIGINT/SIGTERM, on a "stop" message from the app, on an uncaught error and
//   on process exit. Only a hard kill skips it, and then the 600 ms lifetimes end every force.
//
// Test: tests/replay.py plays recorded flights to a bridge started with --fake (logs every base command); compare
// the logs of two versions. See tests/README.md.
const fs = require("fs");
const path = require("path");

const moza = require("./moza.cjs");
const overlay = require("./overlay.cjs");
const schema = require("./schema.cjs");
const sdkFetch = require("./sdk_fetch.cjs");
const telemetry = require("./telemetry.cjs");
const { Out, log, openLog } = require("./common.cjs");
const { Countermeasures } = require("./countermeasures.cjs");
const { Damage } = require("./damage.cjs");
const { Flight } = require("./flight.cjs");
const { Guns, Trigger } = require("./guns.cjs");
const { Inputs, InputLog, AXES } = require("./inputs.cjs");
const { Systems } = require("./systems.cjs");
const { Vtol } = require("./vtol.cjs");
const { random, pct } = require("./py.cjs");
const { S } = telemetry;

const REPO = path.resolve(__dirname, "..", "..");

// [flag, default, help] for every 0..1 strength, in bridge.py's order
const STRENGTHS = [
  ["spring", 0.3, "centring spring"], ["aero", 0.4, "stiffer in atmosphere"], ["aero-damp", 1.0, "stick drag in atmosphere"],
  ["g-load", 1.0, "stick loads up with turning G (100% = full strength at the ship's G max)"], ["travel", 0.35, "centre shift on throttle accel/decel"],
  ["boost", 1.0, "boost push"], ["boost-rumble", 0.6, "rumble while boosting"],
  ["engine", 0.5, "engine spool-up/down"], ["hum", 0.06, "engine idle hum"],
  ["thrust", 0.35, "thruster rumble"],
  ["hits", 0.3, "jolts while taking fire (the HIT light also flashes on near misses)"], ["missile", 0.4, "missile warning pulses"], ["crash", 1.0, "impact knock + destroyed tumble"],
  ["missile_hit", 0.9, "incoming missile strikes"], ["launch", 0.5, "your missile launches"],
  ["flares", 0.5, "flare pops / chaff blast"],
  ["guns", 0.8, "gun buzz"], ["cannons", 0.5, "cannon kick"], ["buffet", 0.8, "atmosphere buffet"],
  ["landing", 0.6, "touchdown, gear, decoupled"], ["damage-rough", 0.6, "rough running when damaged / hot"],
  ["fuel", 0.6, "low fuel + boost running dry"], ["quantum", 0.7, "quantum travel"],
  ["mode-shift", 0.7, "NAV <-> SCM switch: spool hum and settle (5.0)"],
  ["g-strain", 0.8, "heartbeat under sustained high G"],
  ["vtol", 0.6, "VTOL swing, groan and settle; VTOL-mode stress (ground effect, airflow)"],
  ["size-scale", 0.0, "big ships rumble less and slower (thrusters, boost, buffet; ships.json); 0 = off"],
  ["master", 1.0, "hard ceiling"],
];
const RUNNING_ORDER = ["spring", "aero", "aero-damp", "g-load", "travel", "boost", "boost-rumble", "engine", "hum", "thrust",
  "hits", "missile", "crash", "missile_hit", "launch", "flares", "guns", "cannons", "buffet", "landing", "damage-rough",
  "fuel", "quantum", "mode-shift", "g-strain", "vtol", "size-scale", "master"];

const dest = (flag) => flag.replace(/-/g, "_");

/** argparse, as bridge.py uses it: settings.json sets the defaults; flags on the command line still win. */
function parseArgs(argv) {
  const spec = {};
  for (const [name, def, help] of STRENGTHS) spec[name] = { type: "float", def, help: `${help} 0..1 (default ${def})` };
  Object.assign(spec, {
    "fire-joy": { type: "int", def: 1, help: "Windows joystick id that carries the fire buttons (Sub: vJoy, SC js2)" },
    "fire-group-button": { type: "int", def: 1, help: "button that fires the active weapon group (half trigger)" },
    "fire-all-button": { type: "int", def: 6, help: "button that fires all guns (full trigger)" },
    "stick-x": { type: "choice", choices: ["yaw", "roll"], def: "roll", help: "left/right on the stick flies yaw or roll" },
    "accel-min": { type: "float", def: 4.0, help: "m/s2 of speed change before any pull" },
    "invert-pull": { type: "flag", def: false, help: "swap the forward/back pull direction" },
    port: { type: "int", def: 2942, help: "the game's telemetry port" },
    passphrase: { type: "str", def: "", help: "Star Citizen 5.0+: the Game Telemetry Passphrase from Options > Comms, FOIP, VR & Head Tracking" },
    "game-dir": { type: "str", def: null, help: "Star Citizen channel folder (default: the LIVE folder in the standard install path)" },
    data: { type: "str", def: REPO, help: "folder for settings.json, the schema cache, the MOZA SDK and the log (default: the repo root)" },
    settings: { type: "str", def: null, help: "settings file (any flag, by its name with - or _) (default: <data>/settings.json)" },
    dry: { type: "flag", def: false, help: "read telemetry and log decisions, send nothing to the base" },
    fake: { type: "flag", def: false, help: "test: log every base command instead of sending it" },
    log: { type: "str", def: null, help: "log file (tests write their own) (default: <data>/sc-ffb.log)" },
    overlay: { type: "flag", def: false, help: "stream overlay: serve a page + live feed of the stick and its forces on the LAN, for an OBS browser source" },
    "overlay-port": { type: "int", def: 2943, help: "stream overlay port" },
    // the pilot's own inputs (Settings > Flight inputs, Detect): read and logged only, no force uses them yet
    "pitch-device": { type: "str", def: "", help: "game controller of the stick's pitch axis, e.g. vjoy-1 (Joystick Gremlin's virtual joystick 1); empty = not set up" },
    "pitch-axis": { type: "choice", choices: AXES, def: "y", help: "pitch axis" },
    "pitch-invert": { type: "flag", def: false, help: "pitch reads negative when the stick is pulled back" },
    "thrust-device": { type: "str", def: "", help: "game controller of the forward/back thrust axis (empty = not set up)" },
    "thrust-axis": { type: "choice", choices: AXES, def: "z", help: "forward/back thrust axis" },
    "thrust-invert": { type: "flag", def: false, help: "thrust reads negative for forward" },
    "brake-device": { type: "str", def: "", help: "game controller of the space brake button (empty = not set up)" },
    "brake-button": { type: "int", def: 1, help: "space brake button (1-128)" },
    "boost-device": { type: "str", def: "", help: "game controller of the boost button (empty = not set up)" },
    "boost-button": { type: "int", def: 1, help: "boost button (1-128)" },
    "input-log": { type: "str", def: null, help: "write the learned inputs + stick x/y to this CSV at ~20 Hz (UTC HH:MM:SS.mmm)" },
  });
  const byFlag = {};
  for (const [name, s] of Object.entries(spec)) {
    byFlag[`--${name}`] = name;
    byFlag[`--${dest(name)}`] = name;
  }
  const fail = (msg) => {
    process.stderr.write(`usage: bridge.cjs [flags]\nbridge.cjs: error: ${msg}\n`);
    process.exit(2);
  };
  const given = {};
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i], val;
    if (a === "-h" || a === "--help") {
      for (const [name, s] of Object.entries(spec)) process.stdout.write(`  --${name}  ${s.help}\n`);
      process.exit(0);
    }
    const eq = a.indexOf("=");
    if (a.startsWith("--") && eq > 0) { val = a.slice(eq + 1); a = a.slice(0, eq); }
    const name = byFlag[a];
    if (!name) fail(`unrecognized arguments: ${argv[i]}`);
    const s = spec[name];
    if (s.type === "flag") { given[name] = true; continue; }
    if (val === undefined) {
      if (i + 1 >= argv.length) fail(`argument --${name}: expected one argument`);
      val = argv[++i];
    }
    if (s.type === "float" || s.type === "int") {
      const n = Number(val);
      if (val.trim() === "" || Number.isNaN(n) || (s.type === "int" && !Number.isInteger(n))) {
        fail(`argument --${name}: invalid ${s.type} value: '${val}'`);
      }
      given[name] = n;
    } else if (s.type === "choice") {
      if (!s.choices.includes(val)) fail(`argument --${name}: invalid choice: '${val}' (choose from ${s.choices.map((c) => `'${c}'`).join(", ")})`);
      given[name] = val;
    } else {
      given[name] = val;
    }
  }
  const args = {};
  for (const [name, s] of Object.entries(spec)) args[dest(name)] = s.def;
  const data = given.data !== undefined ? given.data : args.data;
  const settingsFile = given.settings !== undefined ? given.settings : path.join(data, "settings.json");
  if (fs.existsSync(settingsFile)) {
    const file = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    for (const [k, v] of Object.entries(file)) if (!k.startsWith("_")) args[dest(k)] = v;
  }
  for (const [name, v] of Object.entries(given)) args[dest(name)] = v;
  args.data = data;
  args.settings = settingsFile;
  if (!args.log) args.log = path.join(data, "sc-ffb.log");
  return args;
}

const EFFECTS = [["spring_y", moza.FX_SPRING, 1], ["boost", moza.FX_SINE, 2], ["energy", moza.FX_SINE, 3],
  ["buffet_y", moza.FX_SINE, 4], ["ballistic", moza.FX_SQUARE, 5], ["kick_y", moza.FX_CONSTANT, 6],
  ["kick_x", moza.FX_CONSTANT, 7], ["damper_y", moza.FX_DAMPER, 8], ["spring_x", moza.FX_SPRING, 9],
  ["damper_x", moza.FX_DAMPER, 10], ["push", moza.FX_CONSTANT, 11], ["buffet_x", moza.FX_SINE, 12],
  ["engine", moza.FX_SINE, 13], ["thrust_y", moza.FX_SINE, 15],
  ["thrust_x", moza.FX_SINE, 16], ["hit_y", moza.FX_CONSTANT, 17], ["hit_x", moza.FX_CONSTANT, 18],
  ["warn", moza.FX_SQUARE, 19], ["crash", moza.FX_SQUARE, 20], ["crash_x", moza.FX_SQUARE, 21],
  ["launch", moza.FX_SINE, 22], ["flare", moza.FX_SQUARE, 23], ["chaff_y", moza.FX_SQUARE, 24],
  ["mech", moza.FX_SINE, 14], ["rough", moza.FX_SQUARE, 25], ["qt", moza.FX_SINE, 26],
  ["vtol_swing", moza.FX_CONSTANT, 27], ["vtol_stress", moza.FX_SINE, 28],
  ["vtol_groan", moza.FX_SINE, 29]]; // last: see SHARE

// The v0.7 effects use slots never tried on the base before (14, 25, 26). If the base refuses one, it borrows a
// same-type effect that rarely plays at the same moment, instead of the bridge giving no forces at all.
const SHARE = { mech: "launch", rough: "chaff_y", qt: "boost",
  vtol_swing: "kick_y", vtol_stress: "buffet_y", vtol_groan: "mech" };

/** Reset the base and register every effect -> {name: effect id}. */
function setup(fb) {
  fb.control(moza.CTRL_RESET);
  fb.control(moza.CTRL_START);
  const fx = {};
  for (const [name, kind, index] of EFFECTS) {
    try {
      fx[name] = fb.new_effect(kind, index);
    } catch (e) {
      if (!(e instanceof moza.MozaError) || !(name in SHARE)) throw e;
      fx[name] = fx[SHARE[name]];
      log(`base refused effect slot ${index} (${e.message}): ${name} shares ${SHARE[name]}`);
    }
  }
  return fx;
}

let why_ = null;

/** -> [base, effects], or [null, null] while the base is off, unplugged or has force feedback disabled.
 *  Called every 3 s while there is no base, so it only logs when the reason changes. */
function openBase(sdk, args) {
  let fb = null, why = "not found (switched off?)";
  try {
    const info = moza.findFlightBase(sdk.devices(0));
    if (info) {
      fb = new moza.FlightBase(sdk, info, args.master);
      if (fb.ffb_enabled() === 0) {
        why = "found, but force feedback is disabled in MOZA Cockpit";
      } else {
        const fx = setup(fb);
        log("base connected");
        why_ = null;
        return [fb, fx];
      }
    }
  } catch (e) {
    if (!(e instanceof moza.MozaError)) throw e;
    why = `not ready (${e.message})`;
  }
  if (fb) {
    try { fb.close(); } catch (e) { if (!(e instanceof moza.MozaError)) throw e; }
  }
  if (why !== why_) {
    log(`base ${why}: checking every 3 s`);
    why_ = why;
  }
  return [null, null];
}

const now_ = () => (performance.timeOrigin + performance.now()) / 1000;

/**
 * Runs the bridge until stopped. Resolves when it has stopped (stop-all sent).
 * hooks.status(s) is called whenever the status changes: { game: bool, base: "connected"|"fake"|"none"|"dry", flying }.
 */
function run(argv, hooks = {}) {
  const args = parseArgs(argv);
  // A launcher (e.g. SC Telemetry Hub) can hand the passphrase over in the environment rather than on the command line,
  // where other programs can read it. It beats settings.json; a --passphrase flag still beats it.
  if (process.env.SC_TELEMETRY_PASSPHRASE && !argv.some((a) => a.split("=")[0] === "--passphrase")) {
    args.passphrase = process.env.SC_TELEMETRY_PASSPHRASE;
  }
  fs.mkdirSync(path.dirname(path.resolve(args.log)), { recursive: true });
  openLog(args.log);
  let out = null, sdk = null, stopped = false, loopTimer = null, resolveDone, feed = null, inputLog = null, inputs = null;
  const done = new Promise((r) => { resolveDone = r; });

  /** The one way out: stop-all on the base, SDK shut, logged. Safe to call twice and from a crash. */
  function shutdown() {
    if (stopped) return;
    stopped = true;
    telemetry.stop();
    if (loopTimer) clearTimeout(loopTimer);
    if (feed) feed.close();
    if (inputLog) inputLog.close();
    if (inputs) inputs.close();
    try {
      if (out && out.fb) out.fb.close();
    } finally {
      if (out) out.fb = null;
      if (sdk) sdk.shutdown();
      sdk = null;
      log("bridge stopped (stop-all sent)");
      resolveDone();
    }
  }

  const control = { stop: shutdown, done, args };

  (async () => {
    try {
      telemetry.loadSchema(schema.load(args.game_dir, path.join(args.data, "schema"), log));
    } catch (e) {
      log(`cannot read the game's telemetry schema: ${e.message}`);
      stopped = true;
      resolveDone();
      return;
    }
    telemetry.state.running = true;
    telemetry.start(args.port, args.passphrase);
    let fb = null, fx = null;
    if (args.fake) {
      const { FakeBase } = require("./fakebase.cjs");
      fb = new FakeBase(log);
      random.seed(1);
      fx = setup(fb);
    } else if (!args.dry) {
      const dll = path.join(args.data, "vendor", "moza", moza.DLL_NAME);
      if (!(await sdkFetch.ensure(dll, log)) || stopped) {
        telemetry.stop();
        stopped = true;
        resolveDone();
        return;
      }
      sdk = new moza.Sdk(dll);
      log(`MOZA SDK ${sdk.initialize()}`);
      [fb, fx] = openBase(sdk, args);
    }
    // the stream overlay watches every command on its way to the base
    const tap = (base, effects) => (args.overlay && base ? new overlay.Tap(base, effects, EFFECTS, args.master) : base);
    fb = tap(fb, fx);
    log("bridge v0.7 running: " + RUNNING_ORDER.map((k) => `${k} ${pct(args[dest(k)])}`).join(", ")
      + (args.dry ? " (DRY RUN)" : ""));
    log(`stick: left/right flies ${args.stick_x}; fire buttons joystick ${args.fire_joy}, group ${args.fire_group_button}, all ${args.fire_all_button} (settings: ${args.settings})`);

    out = new Out(fb, fx);
    const trigger = new Trigger(args.fire_joy);
    const flight = new Flight(args, out, trigger), guns = new Guns(args, out, trigger);
    const damage = new Damage(args, out), cms = new Countermeasures(args, out), systems = new Systems(args, out);
    inputs = new Inputs(args);   // pitch / thrust / brake / boost: which way a G pull goes (not used by forces yet)
    if (args.input_log) {
      try { inputLog = new InputLog(args.input_log); } catch (e) { log(`input log: cannot write ${args.input_log} (${e.message})`); }
    }
    if (args.overlay) feed = overlay.serve(args.overlay_port, () => ({ out, trigger, flight, systems, args }));
    const vtol = new Vtol(args, out, systems.timings);
    let lastShip = null, nextLook = 0.0, lastStatus = null;

    const tick = () => {
      loopTimer = null;
      if (stopped) return;
      if (!telemetry.state.running) { shutdown(); return; }
      try {
        const now = now_();
        if (sdk && !out.fb && now >= nextLook) {
          [out.fb, out.fx] = openBase(sdk, args);
          out.fb = tap(out.fb, out.fx);
          nextLook = now + 3.0;
        }
        const fresh = now - S.t < 0.5;
        const live = fresh && S.seated && !S.frozen;
        if (S.seated && S.ship !== lastShip) {
          log(`ship: ${S.ship}`);
          lastShip = S.ship;
        }
        flight.measure(now);
        guns.tick(now, live, flight.last_refresh);
        inputs.tick(now);
        if (inputLog) inputLog.tick(now, inputs, trigger);
        damage.tick(now, live, fresh);
        cms.tick(now, live);
        damage.warning(now);
        flight.tick(now, live, fresh);
        systems.tick(now, live, flight.ready);
        vtol.tick(now, live);
        if (hooks.status) {
          const s = { game: fresh, auth: telemetry.state.auth, base: args.fake ? "fake" : args.dry ? "dry" : out.fb ? "connected" : "none", flying: flight.ready };
          const key = JSON.stringify(s);
          if (key !== lastStatus) { lastStatus = key; hooks.status(s); }
        }
      } catch (e) {
        if (!(e instanceof moza.MozaError)) { // anything else is a bug: stop-all, then crash as Python would
          log(`crashed: ${e.stack || e}`);
          shutdown();
          throw e;
        }
        // base switched off / unplugged: drop it, keep reading the game
        log(`base lost (${e.message}): forces off, looking for it every 3 s`);
        try { out.fb.close(); } catch (e2) { if (!(e2 instanceof moza.MozaError)) throw e2; }
        out.fb = out.fx = null;
      }
      loopTimer = setTimeout(tick, 20);
    };
    tick();
  })().catch((e) => {
    try { shutdown(); } finally { setImmediate(() => { throw e; }); }
  });

  return control;
}

module.exports = { run, parseArgs, EFFECTS, SHARE, STRENGTHS };

if (require.main === module) {
  // Command line, or the app's utility process (process.parentPort is set there).
  const port = process.parentPort;
  const argv = process.argv.slice(2);
  const ctl = run(argv, port ? { status: (s) => port.postMessage({ type: "status", ...s }) } : {});
  const stop = () => ctl.stop();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.on("exit", () => ctl.stop());   // a last stop-all if anything exits the process without one
  process.on("uncaughtException", (e) => {
    try { ctl.stop(); } finally {
      process.stderr.write(`${e.stack || e}\n`);
      process.exit(1);
    }
  });
  if (port) {
    port.on("message", (m) => { if (m.data && m.data.type === "stop") stop(); });
    // The app can die without sending "stop" (killed, crashed). Measured 2026-12-18 with Electron 43: a force-killed
    // app takes its engine with it within 0.5 s, before any of this runs. In case it ever doesn't, an engine whose
    // app is gone stops the base and exits instead of running on unseen: the port closing, or the app's process gone
    // (checked every 2 s; a killed parent may never close the port).
    const parent = process.ppid;
    let orphan = false;
    const orphaned = (why) => {
      if (orphan) return;
      orphan = true;
      log(`the app is gone (${why}): stopping`);
      stop();
    };
    log(`engine: process ${process.pid}, started by the app's process ${parent}`);
    port.on("close", () => orphaned("its message port closed"));
    const watch = setInterval(() => {
      try { process.kill(parent, 0); } catch (e) { if (e.code === "ESRCH") orphaned(`process ${parent} ended`); }
    }, 2000);
    watch.unref();
    ctl.done.then(() => clearInterval(watch));
  }
  ctl.done.then(() => setImmediate(() => process.exit(0)));
}
