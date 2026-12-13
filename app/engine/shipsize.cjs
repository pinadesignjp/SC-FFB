"use strict";
// Ship size: big ships shake less and slower than small ones. Port of shipsize.py (see there for the numbers).
//
// The vibrations that come from the ship itself - thruster rumble, boost rumble and the atmosphere buffet - are scaled
// by the ship's length from ships.json (class name -> metres):
//   strength x  sqrt(REF_M / length)          clamped to STRENGTH_RANGE
//   period   x  (length / REF_M) ** 0.25      clamped to PERIOD_RANGE (longer period = lower, slower rumble)
// --size-scale blends it in: 0 = off (every ship the same, the old behaviour), 1 = full.
const fs = require("fs");
const path = require("path");
const { clamp, log } = require("./common.cjs");
const { fixed } = require("./py.cjs");

const REF_M = 25.0;                    // a light fighter: no change at this length
const STRENGTH_RANGE = [0.45, 1.15];
const PERIOD_RANGE = [0.85, 1.6];

/** ships.json lives at the repo root (shared with the Python bridge); the installer puts it in resources/. */
function shipsPath() {
  const candidates = [path.join(__dirname, "..", "..", "ships.json")];
  if (process.resourcesPath) candidates.unshift(path.join(process.resourcesPath, "ships.json"));
  return candidates.find((p) => fs.existsSync(p)) || candidates[candidates.length - 1];
}

/** {class_name: length m}. Accepts the bundled file ({"ships": {name: m}}) or a full ilus.app catalog
 *  ({"ships": {name: {"length": m, ...}}}). */
function load(file = shipsPath()) {
  let ships;
  try {
    ships = JSON.parse(fs.readFileSync(file, "utf8")).ships || {};
  } catch (e) {
    log(`ship sizes: can't read ${file} (${e.message}) - no size scaling`);
    return new Map();
  }
  const out = new Map();
  for (const [name, v] of Object.entries(ships)) {
    const length = v !== null && typeof v === "object" ? v.length : v;
    if (typeof length === "number" && length > 0) out.set(name, length);
  }
  return out;
}

/** Python f"{x:g}" for the lengths in ships.json (a few significant digits, no exponent). */
const g = (x) => String(Number(x.toPrecision(6)));

class ShipSize {
  constructor(scale, file) {
    this.scale = clamp(scale);
    this.lengths = this.scale > 0 ? load(file) : new Map();
    this.ship = null; this.k = 1.0; this.p = 1.0;
  }

  /** [strength factor, period factor] for this ship class; logged once per change of ship. */
  factors(ship) {
    if (ship !== this.ship) {
      this.ship = ship;
      const length = this.lengths.get(ship);
      if (length === undefined) {
        this.k = this.p = 1.0;
        if (ship && this.scale > 0) log(`ship size: ${ship} not in ships.json - no size scaling`);
      } else {
        const k = clamp((REF_M / length) ** 0.5, ...STRENGTH_RANGE);
        const p = clamp((length / REF_M) ** 0.25, ...PERIOD_RANGE);
        this.k = 1.0 + this.scale * (k - 1.0);
        this.p = 1.0 + this.scale * (p - 1.0);
        log(`ship size: ${ship} ${g(length)} m -> rumble x${fixed(this.k, 2)}, period x${fixed(this.p, 2)}`);
      }
    }
    return [this.k, this.p];
  }
}

module.exports = { ShipSize, load, shipsPath };
