"""
Logic. Ranks are the only progression: what you can gather, craft or fight depends on the
ranks you own, never on gear stats, shop upgrades or buffs (those only make things faster).

The one exception is survival in combat, which comes from armor: a zone's first creatures
expect the previous zone's armor and its boss expects the zone's own armor, so fighting
needs the ranks that make that armor (Leatherworking and Tailoring, plus their materials).

A recipe needs its own rank and the materials of each of its reagents. Enchanting materials come
from disenchanting crafted gear of that rank: Dust from any piece, Essences from weapons, Shards
from tools.
"""
from __future__ import annotations

from BaseClasses import CollectionState

from .data import ARMOR_PROFS, MATERIAL, MOLTEN_CORE, PROF, RAGNAROS_CRAFTS, RECIPE, Thing


class SkillUpLogic:
    def __init__(self, player: int):
        self.player = player

    def has_rank(self, state: CollectionState, prof: str, ranks: int) -> bool:
        return ranks <= 0 or state.has(PROF[prof].item, self.player, ranks)

    def armor(self, state: CollectionState, ranks: int) -> bool:
        """Can make the full armor set of rank index ranks-1 (0 = no armor needed)."""
        if ranks <= 0:
            return True
        return (all(self.has_rank(state, p, ranks) for p in ARMOR_PROFS)
                and self.has_rank(state, "skinning", ranks)     # leather
                and self.fight(state, ranks - 1))               # cloth drops from that zone

    def fight(self, state: CollectionState, rank: int) -> bool:
        """Can fight the regular creatures of zone `rank` (0 = Elwynn ... 3 = Un'Goro)."""
        return self.has_rank(state, "combat", rank + 1) and self.armor(state, rank)

    def crafts(self, state: CollectionState, prof: str, source: str, rank: int) -> bool:
        return self.has_rank(state, prof, rank + 1) and (
            self.fight(state, rank) if source == "combat" else self.has_rank(state, source, rank + 1))

    def gear(self, state: CollectionState, rank: int, kind: str = "any") -> bool:
        """Can craft gear of this rank to disenchant: weapons, tools, or any piece (armor too)."""
        weapon = self.crafts(state, "blacksmithing", "mining", rank)
        tool = self.crafts(state, "engineering", "mining", rank)
        if kind != "any":
            return weapon if kind == "weapon" else tool
        return (weapon or tool or self.crafts(state, "leatherworking", "skinning", rank)
                or self.crafts(state, "tailoring", "combat", rank))

    def material(self, state: CollectionState, name: str) -> bool:
        m = MATERIAL[name]
        if m["profession"] == "combat":
            return self.fight(state, m["rank"])
        if m["profession"] == "enchanting":
            return self.gear(state, m["rank"], m["from"])
        return self.has_rank(state, m["profession"], m["rank"] + 1)

    def recipe(self, state: CollectionState, prof: str, rank: int, slot: int) -> bool:
        r = RECIPE[(prof, rank, slot)]
        if not self.has_rank(state, prof, rank + 1):
            return False
        if r.get("role") == "Disenchant":
            return self.gear(state, rank)
        return all(self.material(state, n) for n in r["reagents"])

    def thing(self, state: CollectionState, t: Thing) -> bool:
        p = PROF[t.profession]
        if p.kind == "gathering":
            return self.has_rank(state, p.key, t.rank + 1)
        if p.kind == "combat":
            return self.fight(state, t.rank) and (not t.boss or self.armor(state, t.rank + 1))
        return self.recipe(state, p.key, t.rank, t.slot)

    def reach_cap(self, state: CollectionState, prof: str, rank: int) -> bool:
        """Can level a profession to the cap of this rank (75/150/225/300)."""
        p = PROF[prof]
        if p.kind == "gathering":
            return self.has_rank(state, prof, rank + 1)
        if p.kind == "combat":
            return self.fight(state, rank)
        # the recipes at +0 and +40 are enough to level a whole rank
        return self.recipe(state, prof, rank, 0) and self.recipe(state, prof, rank, 2)

    def ragnaros(self, state: CollectionState) -> bool:
        """Molten Core, Artisan armor, and every Artisan profession that makes the Fire Resistance
        set (gear, potion and food), a good weapon, and First Aid healing. Combat skill counts too; Artisan
        Combat comes in with Runecloth (Tailoring). The set also needs Star Ruby (Mining) and
        Firefin Snapper (Fishing)."""
        return (state.has(MOLTEN_CORE, self.player)
                and self.armor(state, 4)
                and all(self.reach_cap(state, c, 3) for c in RAGNAROS_CRAFTS)
                and self.has_rank(state, "mining", 4))

    def mastered(self, state: CollectionState, count: int) -> bool:
        return sum(self.reach_cap(state, p, 3) for p in PROF) >= count
