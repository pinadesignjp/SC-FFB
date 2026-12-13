"""Ship size: big ships shake less and slower than small ones.

The same rumble on an 80 m Constellation and a 21 m Gladius felt wrong (a big hull doesn't buzz like a fighter), so
the vibrations that come from the ship itself - thruster rumble, boost rumble and the atmosphere buffet - are scaled
by the ship's length from ships.json (class name -> metres):

    strength x  sqrt(REF_M / length)          clamped to STRENGTH_RANGE
    period   x  (length / REF_M) ** 0.25      clamped to PERIOD_RANGE (longer period = lower, slower rumble)

REF_M is a light fighter, so ships around that size feel exactly as before. --size-scale blends it in: 0 = off (every
ship the same, the old behaviour), 1 = full. Ships missing from ships.json (and anything not a ship) are not scaled.

    ship                    length   strength   period
    Gladius                 21.0 m     1.09      0.96
    315p                    27.0 m     0.96      1.02
    Cutlass Black           37.5 m     0.82      1.11
    Constellation Mk V      82.5 m     0.55      1.35
    Perseus                100.0 m     0.50      1.41
    Idris                  243.0 m     0.45      1.60
"""
import json
import os

from common import clamp, log

HERE = os.path.dirname(os.path.abspath(__file__))
SHIPS = os.path.join(HERE, "ships.json")
REF_M = 25.0                       # a light fighter: no change at this length
STRENGTH_RANGE = (0.45, 1.15)
PERIOD_RANGE = (0.85, 1.6)


def load(path=SHIPS):
    """{class_name: length m}. Accepts the bundled file ({"ships": {name: m}}) or a full ilus.app catalog
    ({"ships": {name: {"length": m, ...}}})."""
    try:
        with open(path, encoding="utf-8") as f:
            ships = json.load(f).get("ships") or {}
    except (OSError, ValueError, AttributeError) as e:
        log(f"ship sizes: can't read {path} ({e}) - no size scaling")
        return {}
    out = {}
    for name, v in ships.items():
        length = v.get("length") if isinstance(v, dict) else v
        if isinstance(length, (int, float)) and length > 0:
            out[name] = float(length)
    return out


class ShipSize:
    def __init__(self, scale, path=SHIPS):
        self.scale = clamp(scale)
        self.lengths = load(path) if self.scale > 0 else {}
        self.ship, self.k, self.p = None, 1.0, 1.0

    def factors(self, ship):
        """(strength factor, period factor) for this ship class; logged once per change of ship."""
        if ship != self.ship:
            self.ship = ship
            length = self.lengths.get(ship)
            if length is None:
                self.k = self.p = 1.0
                if ship and self.scale > 0:
                    log(f"ship size: {ship} not in ships.json - no size scaling")
            else:
                k = clamp((REF_M / length) ** 0.5, *STRENGTH_RANGE)
                p = clamp((length / REF_M) ** 0.25, *PERIOD_RANGE)
                self.k = 1.0 + self.scale * (k - 1.0)
                self.p = 1.0 + self.scale * (p - 1.0)
                log(f"ship size: {ship} {length:g} m -> rumble x{self.k:.2f}, period x{self.p:.2f}")
        return self.k, self.p
