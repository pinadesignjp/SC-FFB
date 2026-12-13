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
