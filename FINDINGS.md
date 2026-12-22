# MOZA AB6 + SDK 1.0.0.6: what the base actually does (measured 2026-12-02)

Firmware 1.1.6.2. All results are hands-off: the base moves its own free stick and we read where it goes through
the joystick Windows sees (Joystick Gremlin's vJoy X = left/right, Y = forward/back). Scripts: `catalog_all.py`,
`centretest.py`, `bindtest.py`, `kicktest.py`.

## The rule that unlocked everything

Every effect has a **direction angle** (degrees x 100): **0 = forward/back, 9000 = left/right**.
- constant (604): enableAxis as **three INTs**: forward/back `(0,1,1)` angle 0; left/right `(1,1,1)` angle 9000.
  `(1,0,1)` at angle 0 gives NO force.
- periodic (606) and condition (607): enableAxis as one UINT `7`, plus the angle.
- One effect covers one axis. For both axes, register two effects.

## Effect map (Telemetry mode and Integrated mode gave the same numbers, Cockpit Spring 10)

| Effect | Forward/back | Left/right | Verdict |
|---|---|---|---|
| Push (constant 35%) | 99% | 67-70% | works |
| Sine / square / sawtooth vibration (200 ms) | shakes | shakes | works. Square is sharpest. |
| Lopsided vibration (sine + offset 30%) | 88% | 67% | works: the buzz leans to one side |
| Spring as resistance (push against it) | 82% -> 29% | 51% -> 22% | works |
| Damper (drag) | 82% -> 34% | 51% -> 24% | works |
| Friction | 82% -> 61% | 51% -> 42% | mild |
| Inertia | 82% -> 68% | 51% -> 54% | barely anything |
| Spring CENTRE moved to +/-50% | 1.5% | 0.8% | **ignored**. Every strength, encoding, mode, `Main_DynamicConditionForceBind_*` (360/363), and Cockpit spring 10 or 100. |

- **HidHide blocks the SDK's button reading, not its forces** (2026-12-03, Sub's PC: HidHide hides the sticks from
  everything but Joystick Gremlin). `Moza_DeviceGetList` still lists the AB6 Base, MHG Grip and MTQ panel and forces
  work, but every device reports `hidDeviceCount 0` and `Moza_DeviceHidGetList` returns 0 interfaces, so
  `Moza_DeviceHidGetInputState` has nothing to read. Joystick Gremlin users have to be read through their vJoy
  device instead. Also: a second SDK process lists NO devices while another one has the base open.
- **DirectInput mode** ignores SDK effects entirely. Telemetry and Integrated both work.
- **Cockpit's Spring/Damper/Inertia sliders (params 87/88/89)** are the base's OWN always-on effects, added to ours,
  not a gain on ours. At Spring 100 a 35% push moves the stick only 4%. Sub flies with Spring 0 (the bridge does all
  centring; the stick is limp until the bridge holds it). Shared users who want centring with the bridge off: 10%.
  **They can revert.** 2026-12-03 morning, after the base was off overnight: Spring 50, strength (param 86) 70,
  Damper 30, Inertia 10, Friction 10, and the stick was heavy out of the seat. Written back (Spring 0, strength 100)
  through the SDK with Sub's OK; `params.py` reads them. Check these first when the stick feels wrong.
  **Reverted again 2026-12-18** (Spring 50, strength 70, Damper 30, Inertia 10): the stick held center in the
  pause menu while the bridge had stopped everything. Spring 0 and strength 100 written back with Sub's OK; Sub set
  Damper and Inertia to 0 himself. Params 133-139 (`Main_Steer_StartForce*`, enable 1, strength 20, zone 10) are
  Cockpit's **Advanced Settings > Adaptive Centering Compensation** (Hands-off Detection = 132); Sub set its Effect
  Strength to 0.
- **Damage on 5.0** (Sub's fights, 2026-12-18 2:48-2:53 PM CT, recorder per frame): the HIT annunciator is NOT
  damage. 1,515 of 2,774 flashing frames had no shield or hull drop within 0.5 s, and a missile strike can come with
  the light dark. Real damage: `vehicle.state.shields.level` (+ `faces`, Front/Back/Left/Right; the Vanguard has 1)
  falls about 0.6% per gun hit; `vehicle.state.health` (hull, all items) falls 0.03-2% per gun hit and 13-18% per frame
  in a missile strike (Gladius: 82 -> 67 -> 54%, light dark; the light-based check logged "missile dodged"). The
  Vanguard blew up near 60% hull and the Gladius near 3%. So on 5.0 hits are felt from these drops, a 5%+ hull drop in
  one frame is a missile strike, and the HIT light is ignored. 4.10 keeps the light.
- **Decoupled on 5.0** (`flight.settings.ifcs_coupled`): toggles in the feed (Gladius, 2026-12-18 3:32 PM CT); the two
  clicks + looser stick, wired from the 4.10 schema but never seen before, felt right to Sub. Boost running dry too.
- **Durations** count from START; a parameter update does not extend them. Refresh + re-START every 250 ms with a
  600 ms lifetime (dead-man switch).
- Torque readouts (params 95/96) are unreliable for spring/damper; read stick position instead.
- Short kicks: 45 ms was not felt (that test was on the wrong axis, so it is not conclusive); 100-120 ms at 81%
  shoved Sub's aim; 50-60 ms at ~40% felt right on the Avenger Titan.
- **Effect slots**: 1-13 and 15-24 are confirmed working. v0.7 adds 14, 25 and 26, never tried on the base yet.
  If the base refuses one, the bridge logs it and that effect borrows another slot (bridge.py `SHARE`).
- **Switching the base off** while the bridge runs gives `DEVICE_NOT_OPEN`. v0.7 drops the base and looks for it
  every 3 s. With the base off, `Moza_DeviceGetList` can also return `BUFFER_TOO_SMALL` once (the count and the
  list disagree). The SDK prints `未处理消息 MsgType: 36864` to stdout on every look. It is harmless.

## Star Citizen telemetry on LIVE 4.10: which fields move (2026-12-02 recording, 6 h, 7 ships)

| Field | Moves? | What it showed |
|---|---|---|
| `flight.state.is_landed` | yes | flips on touchdown; ships spawn landed |
| `flight.state.gear` | yes | RETRACTED -> DEPLOYING -> DEPLOYED, ~3 s each way |
| `vertical_speed_indicator` | yes | -5.4 m/s the frame before an Avenger touchdown |
| `annunciators.thr` | yes | MINOR_ON for tens of seconds to minutes after hits (damaged). MAJOR_ON = thrusters locked, not damage: 0.1-0.2 s on every engine start (lamp test), and held through quantum travel |
| `annunciators.misl` | yes | MAJOR = a missile in the air at you (solid). MINOR is assumed to mean "lock" but is NOT verified: on 2026-12-03 it flickered on and off within a second, several times. It may be a plain target lock rather than a missile lock. Struck vs dodged can't always be told: at 13:16:14 Sub was hit, but the warning dropped with no HIT light, no G or acceleration spike and no new damage light (thr was already MINOR). The hit was real: per Sub, missile splash always gets through the shields to the hull, even when the ship survives. LIVE simply has no shield or hull reading, so the feed showed nothing. In 5.0, a missile should show as one sudden drop in shield AND hull, where gunfire chips away a little at a time |
| `boost.reserves` / `boost.critical` | yes | critical = under 25%; at 0 the game cuts the boost |
| `hydrogen_fuel` | yes | reads low for a moment while a ship powers up, and 0 on a destroyed ship |
| `radar_altitude` | yes | |
| `annunciators.qdrv` | yes | OFF / NOMINAL only: NOMINAL = drive armed (nav mode), not travelling |
| `annunciators.prox`, `radr`, `shld`, `wpn` | yes | not used yet |
| `ifcs_coupled` | yes | follows the pilot's coupled / decoupled toggle, with the VTOL stowed and deployed (Constellation Mk V, 2026-12-13: `{active, enabled}` when coupled, empty when decoupled) |
| `vtol` | yes | same states as `gear`. Constellation Mk V ~1.6 s each way, Prowler Utility ~1.5 s, Aurora Mk II ~1.9 s. VTOL effects only run once a ship's VTOL has actually moved |
| `annunciators.cool`, `pwr` | never | cool was OFF the whole time, pwr NOMINAL |
| `doors.open_state` / `lock_state` | never | UNSPECIFIED on C2, Starfarer and Galaxy. Doors and ramp are not in the LIVE feed |
| `lights_enabled` | never | always false |
| `quantum_fuel` | never | always 0, even through a jump |
| `force_feedback` frame | never | not present at all |

## Star Citizen 5.0: CIG's official Telemetry (2026-12-18, PTU 5.0.205.26720, changelist 13461600)

CIG launched Telemetry + StarDeck with a public SDK (`github.com/cig-oss/starcitizen-sdk`, release `sc-5.0.4`;
docs at `developers.robertsspaceindustries.com/sc/sdk/5.0.0/telemetry/`). On 5.0.205 the feed is on:
`GameTelemetryService registered`, `127.0.0.1:2942 [Insecure]`, `New telemetry passphrase made`.

- **Switch:** Options > Comms, FOIP, VR & Head Tracking: **Game Telemetry** Yes. **Game Telemetry Actions** lets apps
  send game actions (SC FFB doesn't). **Game Telemetry Debug Info** adds `game.debug` (fps, ping, VRAM, server fps,
  shard), refreshed once a second. **Local Services Access**: Local Only = 127.0.0.1, External = every interface
  (unencrypted; the docs warn against it on untrusted networks).
- **Passphrase:** every call sends gRPC metadata `authorization: Bearer <passphrase>`. Without it the game ends the
  call at once with UNAUTHENTICATED, "Missing or wrong telemetry passphrase" (measured). A burst of wrong ones makes
  the game refuse every client for up to 1 s (RESOURCE_EXHAUSTED); UNAVAILABLE = no passphrase made yet; Regenerate
  closes open streams with UNAUTHENTICATED. So v0.7.0, which sends no passphrase, cannot read 5.0.
- **Schema:** the SDK's `api.proto` / `types.proto` match the descriptors embedded in the 5.0.205 exe field for field.
  4.10 to 5.0 only ADDS: every field the bridge reads keeps its name and number. New: `header` (sequence,
  game_time), `game` (state, menu_open, game_mode, debug), `vehicle.state.shields` (level, faces), `.health`,
  `.master_mode` (NAV/SCM/STEALTH, spooled), `.quantum_travel` (state, spool, calibration, eta, distance),
  `actor.state` crew role, operator mode, location, contract, CrimeStat, and the TriggerGameAction RPCs.
  5.0.203 and 5.0.205 schemas are identical. The SDK license allows shipping the protos (Star Citizen only, free,
  with CIG's license attached), but SC FFB keeps reading them from the player's own exe: exactly the player's build,
  and no CIG-licensed files inside a GPL app.
- **Frames** (live, on foot in the pause menu): ~19 per second. Every frame differs (header.sequence goes up, with
  gaps; 2 repeats in 387), so 4.10's "same bytes for 3 s = menu" test never fires on 5.0. `game.menu_open` was true
  and `game.state` IN_GAME. The bridge now treats menu_open (or FRONT_END / LOADING) as not flying, and a sequence
  unchanged for 3 s as a frozen feed; 4.10 frames (no header) still use the byte test.
- **Replacing 4.10 guesses:** quantum travel = `quantum_travel.state` TRAVELING when the ship reports it (the speed /
  G heuristic stays for 4.10); NAV mode = `master_mode` NAVIGATION (4.10: shield generators off).
- **Seated and flying** (Vanguard Warden, Arena Commander Free Flight, 2 x 30-60 s reads): the vehicle frame has
  everything the bridge reads, same names and shapes as 4.10 (gun names are still `<class>_<entity id>`, so
  weapons.json still matches). `force_feedback` was **never sent** (0 of 1,160 frames, flying, boosting, firing):
  the game gives no stick forces of its own, same as 4.10. `master_mode` flips SCM/NAVIGATION; in NAV the shield
  level drains to ~0 (the ship's own doing, not damage: `damage` ignores shield drops in NAV and while powered down)
  and `quantum_travel.state` goes OFF -> IDLE with `spool_ratio` rising. `vehicle.state.health`
  read 1.0 throughout. `radar_altitude` reads 3.4e38 (FLT_MAX) with no ground below. Gear reports all four states.
- **`g_meter.max` changed meaning.** On 4.10 it is a steady per-ship gauge top (C2 7.1 even through its 1,143 G
  crash; Gladius 19-20; Galaxy 6.0). On 5.0 it is the **peak G since the last reset** (the proto says so): 9.2 ->
  52.1 in one minute of flying. The bridge used it as the ship's limit (G load full strength at it, impact knock at
  2x it), which would weaken G load and hide crashes after the first spike. On 5.0 the bridge now ignores it: G load
  is full at 15 G, impacts start at 30 G. Ship-specific G scaling (big ships feeling their lower limit) is lost on
  5.0 until something else gives the ship's limit.
- **Engine on the live game** (`--fake`, seated, ship parked): connected, ship, FLIGHT READY, spring and hum, no
  false impact or gun events in 95 s.
- **First real 5.0 flight with the base** (2026-12-18 1:42-1:44 PM CT, Vanguard, master 50%, SCM only): base
  connected, gun kicks (Deadbolt V + MVSA cannons, "kick every 600 ms"), boost rumble, G load against the fixed
  15 G top. Peak G 13.8 while boosting; no false impact. The 52 G peak of the earlier probe flight (Sub: no bump;
  that flight did switch NAV -> SCM at ~830 m/s) was not reproduced: this flight stayed in SCM. `g_meter.max`
  still read 52.09, so it does not reset by itself.
- **Second real flight** (1:47-1:50 PM CT, Vanguard then Gladius after a crash; Sub felt the forces; recorder
  logged every frame). NAV -> SCM at 416 m/s: ~7 G, NOT a spike. The crash (Vanguard, 13:48:06): 89, 166, 63 G on
  three frames in a row, then the vehicle left the feed; the bridge logged IMPACT 46 G and DESTROYED. But 5.0's G
  reading also has **one-frame spikes in plain flight** (4.1 -> 20.7 -> 4.2) and the peak marker jumped 20.6 ->
  51.6 between two frames with nothing visible: the "no bump" 52 G. So on 5.0 an impact needs two frames in a row
  over the threshold (`g_impact` = lower of the last two); 4.10 replays unchanged. `g_meter.max` resets to 0 on a
  new ship (respawn); spawning read 11.7 G. Flares and chaff felt and logged.

### G-LOC on 5.0 (2026-12-18, three Arena Commander flights with screen video, synced by flares)

- **No blackout field.** Nothing in the feed says the pilot is graying, blacked out or redded out. `actor.vitals.heart_rate`
  stays at 59-61 bpm even at 20 G; health, oxygen and body temperature never move. The only mention is `ifcs_g_safe`'s
  comment ("limited to prevent pilot blackout/redout"). So SC FFB's heartbeat runs on a model.
- **No orientation.** `types.proto` (SDK 5.0.4) has no attitude, quaternion, angular rate or acceleration vector.
  `heading` and `vertical_speed_indicator` don't move in space. So the feed can't tell a pull (black) from a push (red),
  or a retro-thrust stop from a flip-and-burn. The player's own inputs can: see Flight inputs in the README.
- **`g_meter.current`** is the same number as the HUD's G readout, and it tops out at **20.6** (the HUD shows 20.6 too).
  During a 20.6 G boost the speed slope read 11-15 G, so the meter is not pure fore-aft G.
- **G-safe doesn't keep you awake.** It held through 30 s of 8.4-13.3 G (5:47:40-5:48:13 PM CT) and Sub blacked out.
  Holding boost switches G-safe off, which is why boost looked like it mattered: it lets the ship pull more G
  (space brake: 4.1 G held, 5.8 G boosted).
- **What blacks you out** (video measured frame by frame; black = RGB ~1,1,1, each black is grayed first and lasts
  4.0-5.75 s): G across the flight path over ~10.5 G, forward G over ~11 G, braking over ~3.5 G (slow: red first, black
  after ~17 s at 5.8 G). They add into one pool. Strain carries over: it drains fastest at 0 G and barely at 10 G, and
  pulling hard right after waking blacks you out again in 1-2 s (seen three times).
- **Model** (systems.cjs `_strain`): fitted to all three flights, it catches 14 of 16 blackouts with 1 false call (the first
  model: 8 of 16, 9 false). What it can't get: two 5:45 PM pulls with nearly the same G, one black and one gray only.
  Full fit, per-event table and sync notes: the gloc-fit write-up in the session notes, and the data in
  `.recycle/2026-12-18/sc-ffb-gloc/` (temporary).

### Reading the pilot's inputs (2026-12-18, Sub's PC: Joystick Gremlin into vJoy, real devices behind HidHide)

- **winmm** (`joyGetPosEx`) sees only 32 buttons and 6 axes. vJoy has 128 buttons and 8 axes, so JG grip buttons above
  32 (boost on button 62) are invisible to it. The engine reads flight inputs through **hid.dll** instead; the fire
  buttons still use winmm.
- **Star Citizen flies by vJoy only** (StarCitizen.exe isn't on HidHide's list), so read vJoy, not the real stick. The
  AB6 and the VKB throttle are hidden from SC FFB anyway.
- **vJoy only reports on change** (`HidD_GetInputReport` fails, error 50), so a device reads blank until something on it
  moves. A moving stick sends ~1,000 reports/s. JG toggles (31 and 49) stay held all the time.
- **Electron refuses `koffi.view` buffers** ("This runtime does not support external buffers"); plain Node allows them.
  Read HID reports into Node Buffers.
- **A force-killed app (Stop-Process -Force) left its engine stuck exiting** four times on Sub's PC (one thread, ~440
  handles, vJoy handles open, no CPU, unkillable until reboot). It couldn't be reproduced with `--fake`, so the MOZA SDK
  side is the suspect. Quit the app from the tray (or `electron . --quit`) instead.

### Before 5.0.205

**5.0 PTU serves no feed** (2026-12-03, builds 5.0.203.36261 and .46557). With `GRPC_CLIENT_SERVER_ENABLED=true`
the log says `No Star Engine services started` and nothing listens on 2942; LIVE 4.10 logs `GameTelemetryService
registered` at the same point. PTU loads a remote `/cvars/environment:PTU/...` config that LIVE doesn't, the likely
switch. Both exes carry the same flags, including a new `SERVER_GAME_TELEMETRY_ENABLED` (`server.game.telemetry.enabled`,
"Turning it on starts that server"); setting it as a user env var, typing it in the console, and putting `server.game.telemetry.enabled = 1` in
`user.cfg` changed nothing. The `user.cfg` line IS accepted (listed under `Startup Settings` as `[User CFG ]`, no
"Not Whitelisted"), and the player's telemetry component still initialises on load-in, but no server ever starts. The
5.0 schema is unchanged between the two builds. 5.0 telemetry has to wait for CIG to switch it on.

The bridge wires the cool / pwr warnings anyway (systems.py). Each logs when it changes, so one flight that overheats
will show whether they are real. Decoupled is confirmed (see the table). Doors are not wired: not in the feed.

**Landing gear travel times** (hub recordings, clean cycles only, median): Prowler Utility 1.67 s, Constellation Mk V
Centaurus 4.34 s (49 cycles), Perseus 5.02 s, Aurora Mk II 5.85 s. Too different for one guess, so the bridge learns
them per ship (`ship-timings.json`). **Radar altitude** on the Constellation Mk V reads ~14 m while landed and drops to
~1.3-1.6 m the moment it lifts off; a typical VTOL hover reads ~16 m.

**Quantum travel** (Galaxy, earlier recording, 15:45:27-15:48:19): ESP and G-safe both go off, the speed FREEZES
(575.39 m/s for 3 minutes), the G meter reads exactly 0, hydrogen keeps draining, and thr goes MAJOR_ON. On exit
the flags come back and the speed drops to 0 in one frame. The 2-3 s before entry show a steady ~38 m/s2 at 4.0 G.
Boosting also turns G-safe (and sometimes ESP) off, but its G is never 0. A jump from a standstill would look like
the Galaxy's 4-minute hold at 17:17 (both flags off, speed 0, but no fuel used), so the bridge only detects a jump
while moving.
