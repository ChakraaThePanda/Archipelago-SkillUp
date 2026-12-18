"""
Balance simulator for SkillUp.

Plays the game the way a typical player would, using data/game_data.json (content) and
data/balance.json (every tunable number), and reports how long everything takes.

Usage:
    python tools/simulate.py                  # Normal speed summary
    python tools/simulate.py --speed Sync
    python tools/simulate.py --write          # full report of every test -> docs/BALANCE.md

How the simulated player plays (gathering or combat, and crafting, run at the same time):
- Crafting: works on the lowest-level crafting profession that has something useful to
  craft, picking the recipe with the best XP per second. If it lacks materials, it asks the
  gathering slot for them.
- Gathering: first gathers whatever crafting is waiting on, then disenchants gear for
  Enchanting (crafting hands it over and keeps going); otherwise levels the
  lowest-level gathering profession or Combat, picking the best XP per second.
- Spends gold right away on the cheapest trainer upgrade (speed or XP), while playing.
- Equips the best gear, swaps weapons for mob traits, uses potions and food automatically,
  keeps a few of each and sells everything else. Never gambles on red.
- Default start: Mining + Blacksmithing and Combat at Apprentice. Every other rank is an
  item from other players: it arrives `delay` minutes after it's needed (0 = on time).
- Solo (solo=<seed>): the game places its own items like the real solo mode does, each check
  hands out the item placed there, and the player picks up open checks as they go.
- Offline (when a play schedule is given): while the page is closed, both slots keep
  repeating what they were doing, up to the offline cap; time past the cap is lost. Rested XP
  found while the page is closed waits and starts when the player comes back.
- Ragnaros: each Fire Resistance piece, the potion and the chili are crafted as soon as they
  unlock (280), and the best Axe as Blacksmithing allows (Ragnaros is Tough). The player fights
  once the game's own win chance reaches RAG_FIGHT_AT; the expected tries and deaths are added.
"""
from __future__ import annotations

import argparse
import json
import math
import pathlib
import random
from collections import defaultdict

ROOT = pathlib.Path(__file__).resolve().parent.parent
DATA = json.loads((ROOT / "data" / "game_data.json").read_text(encoding="utf-8"))
BAL = json.loads((ROOT / "data" / "balance.json").read_text(encoding="utf-8"))

RANK_CAPS = [r["cap"] for r in DATA["ranks"]]
PROFS = {p["key"]: p for p in DATA["professions"]}
GATHER_COMBAT = [k for k, p in PROFS.items() if p["kind"] in ("gathering", "combat")]
GATHER = [k for k, p in PROFS.items() if p["kind"] == "gathering"]
CRAFT = [k for k, p in PROFS.items() if p["kind"] == "crafting"]
START = ["mining", "blacksmithing", "combat"]
ARMOR_SLOTS = {"Head", "Shoulder", "Back", "Chest", "Hands", "Legs", "Feet"}
WEAPONS = {"Dagger", "Sword", "Mace", "Axe"}
TOOL_FOR = {"Mining tool": "mining", "Skinning tool": "skinning", "Fishing tool": "fishing",
            "Herbalism tool": "herbalism"}
BUFF_ROLES = set(BAL["buffs"]["effects"])
GROUPS = {"elixir": BAL["buffs"]["elixirs"], "food": BAL["buffs"]["foods"]}
CLEANSE = "Cleansing potion"
SUPPLIES = BUFF_ROLES | {"Healing", CLEANSE}
BANDAGES = {"Bandage", "Heavy bandage"}
ENCHANTS = set(BAL["enchanting"]["effects"])


def gear_kind(role):
    """Crafted gear by kind, for disenchanting: weapons give an Essence, tools a Shard, armor more Dust."""
    return "weapon" if role in WEAPONS else "tool" if role in TOOL_FOR else "armor" if role in ARMOR_SLOTS else None


def heal_of(r):
    """HP a bandage or Healing Potion recipe heals (balance.json first_aid)."""
    fa = BAL["first_aid"]
    if r["role"] == "Healing":
        return fa["potion_hp"][r["rank"]][1 if r["slot"] == 3 else 0]
    return fa["bandage_hp"][r["rank"]][0 if r["role"] == "Bandage" else 1]


RECIPE_NAME = {r["name"]: r for r in DATA["recipes"]}
RECIPE_BY_ROLE = {(r["role"], r["rank"]): r for r in DATA["recipes"]}
ENCHANT_MAT = {(m["from"], m["rank"]): m["name"] for m in DATA["materials"] if m["profession"] == "enchanting"}
BANDAGE_RECIPES = [r for r in DATA["recipes"] if r["role"] in BANDAGES]
BANDAGE_NAMES = {r["name"] for r in BANDAGE_RECIPES}
H = 3600.0
# Minutes between check-ins per game speed, early in a run -> near the end. The play-time targets are
# for the engaged player (PLAYERS), who also keeps food, potions and Shop upgrades going; CASUAL looks
# away longer and should take longer.
PLAYERS = {"Long": (1, 2), "Normal": (1, 2), "Sync": (1, 2)}
CASUAL = {"Long": (2, 5), "Normal": (2, 5), "Sync": (1, 3)}
RAMPS = {"ramp": PLAYERS, "casual": CASUAL}
# A player takes on Ragnaros once their gear gives at least this win chance (the game's own formula).
RAG_FIGHT_AT = 0.5
PAIRS = {"mining": "blacksmithing", "herbalism": "alchemy", "skinning": "leatherworking", "fishing": "cooking"}
FR_SET = DATA["fire_resistance_set"]
TF = BAL["thunderfury"]


def fmt_t(sec: float | None) -> str:
    if sec is None:
        return "not reached"
    h, m = divmod(int(round(sec / 60)), 60)
    return f"{h}h{m:02d}" if h else f"{m}m"


class Sim:
    def __init__(self, speed="Normal", pool=None, delay=30.0, schedule=None, buffs=True,
                 traps=None, offline_cap_h=None, offline_mode=None, start=None, combat_delay=None,
                 goal="ragnaros", master_n=4, trinket_at=None, attention=None, solo=None):
        """start: professions you start with (default: Mining + Blacksmithing + Combat).
        combat_delay: minutes until Apprentice Combat arrives when it isn't a starting item.
        goal: "ragnaros" or "master" (master_n professions at 300).
        trinket_at: the skill point (counting every profession) on which the Darkmoon Card is found,
        or None for never. Its extra points are given on average (bonus_chance per point).
        attention: minutes between the player's check-ins (None = a perfect player who reacts
        instantly), "ramp" for the engaged player of this speed (see PLAYERS) or "casual" (CASUAL):
        checking in often at the start of a run, less often as skills near 300. Between check-ins
        both slots keep repeating what they were doing (selling
        overflow as usual); at a check-in the player picks the best thing for each slot and
        spends gold in the Shop.
        solo: a random seed number for a solo game. Items are placed like the game does it (every rank
        and Molten Core where it can be reached), each check hands out the item placed there, and the
        player picks up open checks as they go. The starting pair is random, like the game's default."""
        self.rng = random.Random(solo) if solo is not None else None
        if solo is not None and start is None:
            pair = self.rng.choice(list(PAIRS))
            start = [pair, PAIRS[pair], "combat"]
        start = START if start is None else start
        self.goal, self.master_n, self.goal_time = goal, master_n, None
        # A player going for "master N professions" levels N of them first: the starting ones,
        # then gathering (fastest), then crafting, then Combat (it needs armor from crafting).
        order = list(dict.fromkeys([p for p in start if p != "combat"] + GATHER + CRAFT + ["combat"]))
        self.focus = set(order[:master_n]) if goal == "master" else None
        self.xpb, self.act, self.rec = BAL["xp"], BAL["actions"], BAL["recipes"]
        self.gold_cfg, self.cmb, self.buff_cfg = BAL["gold"], BAL["combat"], BAL["buffs"]
        self.game_speed = BAL["xp"]["game_speed"][speed]
        self.speed_name = speed
        self.delay = delay * 60
        self.schedule = schedule            # {"active_hours": A} or None (page always open)
        self.use_buffs = buffs
        self.offline_cap = (BAL["offline"]["cap_hours"] if offline_cap_h is None else offline_cap_h) * H
        self.t = 0.0
        self.attention = attention if attention in RAMPS else attention * 60 if attention else None
        self.next_check = 0.0
        self.decide = {"gathering": True, "crafting": True}
        self.points = 0                     # skill points gained so far, every profession
        self.trinket_at, self.trinket_acc, self.trinket_bonus = trinket_at, 0.0, 0
        self.level = {k: 1 for k in PROFS}
        self.xp = {k: 0.0 for k in PROFS}
        self.ranks = {k: (1 if k in start else 0) for k in PROFS}
        self.solo = solo is not None
        self.arrivals = [] if self.solo else [((combat_delay * 60 if k == "combat" and combat_delay is not None else self.delay), k)
                                              for k in PROFS if k not in start]
        self.checked = set()
        self.placement = solo_placement(self.rng, start, goal) if self.solo else {}
        self.molten_core = not self.solo or goal == "master"
        self.fr_need = self.check_need = None
        self.rag_won_at = self.at_300_on_kill = self.rag_win = None
        self.requested = {k: 1 for k in PROFS}
        self.speed_up = {k: 0 for k in PROFS}
        self.xp_up = {k: 0 for k in PROFS}
        self.stock = defaultdict(float)
        self.gold = self.gold_earned = self.gold_spent = 0.0
        self.earned_by = defaultdict(float)
        self.hourly = []
        self.pool = sorted(pool or [], key=lambda e: e[0])
        self.traps = sorted(traps or [], key=lambda e: e[0])
        self.storage_bonus = self.sell_bonus = self.rested = self.rested_held = 0.0
        self.crafted = set()
        self.bags = 0
        self.tools, self.weapons, self.armor = {}, {}, {}
        self.consumables = defaultdict(list)        # role -> list of ranks in stock (Healing: HP healed)
        self.enchants = {}                          # enchant kind -> best rank cast
        self.gear = defaultdict(float)              # recipe name -> spare gear in the bags, to disenchant
        self.potion_acc = self.extra_acc = 0.0
        self.buff = {}                              # role -> (until, rank)
        self.pick = {"elixir": None, "food": None}  # the elixir and the food the player runs
        self.paused = {}                            # role -> (time left, rank) of a switched-out buff
        self.ward = self.cleanse_ready = 0.0
        self.debuff = {}                            # name -> until
        self.fr_done = set()
        self.thunderfury = False
        self.need = None
        self.milestones = {k: {} for k in PROFS}
        self.idle_crafting = self.gather_feeding = self.deaths = 0.0
        self.waiting_ranks = 0.0
        self.mat_by_name = {m["name"]: m for m in DATA["materials"]}
        self.ragnaros_ready = self.fr_finished = None
        self.last_gather = self.last_recipe = None
        self.de_need = None                         # (rank, kind) of gear the gathering slot should disenchant
        self.offline = False
        self.was_idle = False
        self.idle_spans = {"gathering": [], "crafting": []}   # [start, end] of each stretch a slot sat idle
        self.offline_mode = offline_mode or BAL["offline"]["mode"]
        self.unsold_crafts = 0.0
        self.sell_value = {e["name"]: max(self.gold_cfg["min_sell"], e["sell"] * self.gold_cfg["sell_mult"])
                           for e in DATA["materials"] + DATA["recipes"] + DATA["fire_resistance_set"]}
        for (_, rank), name in ENCHANT_MAT.items():   # vendors pay nothing: a share of that rank's Sword
            sword = next(r for r in DATA["recipes"] if r["role"] == "Sword" and r["rank"] == rank)
            self.sell_value[name] = max(self.gold_cfg["min_sell"], self.craft_price(sword) * BAL["enchanting"]["mat_value"])

    # ---- ranks and leveling --------------------------------------------------------------
    def cap(self, prof):
        return RANK_CAPS[self.ranks[prof] - 1] if self.ranks[prof] else 0

    def open(self, prof):
        return self.ranks[prof] > 0 and self.level[prof] < self.cap(prof)

    def color_mult(self, prof, unlock):
        gap = self.level[prof] - unlock
        if gap < 0:
            return 0.0
        for upto, mult in self.xpb["colors"].values():
            if gap < upto:
                return mult
        return 0.0

    def xp_needed(self, level):
        return self.xpb["base"] * (1 + level / self.xpb["per_level"])

    def add_xp(self, prof, amount, gather: bool):
        if not self.open(prof):
            return
        amount *= self.game_speed * (1 + self.xp_up[prof] * self.gold_cfg["xp_step"])
        amount *= (1 + self.buff_value("Combat XP food" if prof == "combat" else "Gathering XP food" if gather else "Crafting XP food")
                   + self.buff_value("Feast"))
        if self.rested > 0:
            amount *= 2
        self.xp[prof] += amount
        while self.level[prof] < self.cap(prof) and self.xp[prof] >= self.xp_needed(self.level[prof]):
            self.xp[prof] -= self.xp_needed(self.level[prof])
            self.level_up(prof)
            self.points += 1
            if self.trinket_at is not None and self.points > self.trinket_at and self.level[prof] < self.cap(prof):
                self.trinket_acc += BAL["trinket"]["bonus_chance"]
                if self.trinket_acc >= 1:
                    self.trinket_acc -= 1
                    self.trinket_bonus += 1
                    self.level_up(prof)
        if self.level[prof] >= self.cap(prof):
            self.xp[prof] = 0
            if not self.solo and self.ranks[prof] < 4 and self.requested[prof] == self.ranks[prof]:
                self.requested[prof] += 1
                self.arrivals.append((self.t + self.delay, prof))

    def level_up(self, prof):
        self.level[prof] += 1
        if self.level[prof] in RANK_CAPS:
            self.milestones[prof][self.level[prof]] = self.t
            self.check(("rank", prof, RANK_CAPS.index(self.level[prof])))

    # ---- solo: checks hand out this game's own items ---------------------------------------
    def check(self, loc):
        if not self.solo or loc in self.checked:
            return
        self.checked.add(loc)
        item = self.placement.get(loc)
        if item is None:
            return
        if item == "Molten Core":
            self.molten_core = True
        elif item.startswith("Progressive "):
            k = PROG_KEY[item]
            self.ranks[k] = min(4, self.ranks[k] + 1)
        else:
            self.receive(item, {**BAL["pool"]["useful"], **BAL["pool"]["filler"]}[item])

    def open_check(self, prof):
        """A gathering or combat action for an open check in this profession that can be done right now, if any."""
        if not self.solo:
            return None
        for o in self.gather_options(prof, checks=True):
            e = o[2]
            if (prof, e["name"]) not in self.checked and (o[1] == "mob" or e.get("slot") is not None):
                return o
        return None

    def speed(self, prof):
        s = 1 + self.speed_up[prof] * self.gold_cfg["speed_step"]
        if prof in self.tools and self.debuff.get("Broken Tool", 0) <= self.t:
            s *= 1 + (self.tools[prof] + 1) * BAL["tools"]["step"]
        if prof in GATHER:
            s *= 1 + self.buff_value("Gathering elixir")
        if prof == "combat" and self.debuff.get("Resurrection Sickness", 0) > self.t:
            s *= BAL["traps"]["Resurrection Sickness"]["combat_slow"]
        return s

    def base_time(self, kind, rank, slot):
        return self.act[kind] * self.act["rank_growth"] ** rank * (1 + self.act["slot_growth"] * slot)

    # ---- buffs and enchants --------------------------------------------------------------
    def enchant_value(self, kind):
        if kind not in self.enchants:
            return 0.0
        e = BAL["enchanting"]
        return e["effects"][kind] * (1 + e["rank_scale"] * self.enchants[kind])

    def buff_value(self, role):
        if role not in self.buff or self.buff[role][0] <= self.t:
            return 0.0
        return self.buff_cfg["effects"][role] * (1 + self.buff_cfg["rank_scale"] * self.buff[role][1])

    def refresh_buffs(self):
        """Like the game: the picked elixir and food keep going from the bags, best rank first."""
        if not self.use_buffs:
            return
        for group, kinds in GROUPS.items():
            if self.pick[group] is None:
                self.choose_buff(group)
            role = self.pick[group]
            if not role or not self.consumables[role]:
                continue
            running = role in self.buff and self.buff[role][0] > self.t
            if not running or max(self.consumables[role]) > self.buff[role][1]:
                rank = max(self.consumables[role])
                self.consumables[role].remove(rank)
                self.buff[role] = (self.t + self.buff_cfg["minutes"] * 60, rank)

    def choose_buff(self, group):
        """When the player looks: the elixir and the food that fit what the gathering slot is doing (the
        Crafting elixir while the gathering slot waits on nothing), the Feast when it beats one food; only
        kinds in the bags (or paused)."""
        doing = self.last_gather[1] if self.last_gather else None
        if group == "elixir":
            want = ["Damage elixir" if doing == "mob" else "Gathering elixir", "Crafting elixir"]
        else:
            own = "Combat XP food" if doing == "mob" else "Gathering XP food"
            fx = self.buff_cfg["effects"]
            want = ["Feast", own, "Crafting XP food"] if 2 * fx["Feast"] > fx[own] else [own, "Feast", "Crafting XP food"]
        role = next((k for k in want if self.consumables[k] or k in self.paused or (k in self.buff and self.buff[k][0] > self.t)), None)
        if role and role != self.pick[group]:        # like the game: the one running pauses, and resumes later
            was = self.pick[group]
            if was in self.buff and self.buff[was][0] > self.t:
                self.paused[was] = (self.buff[was][0] - self.t, self.buff[was][1])
            for k in GROUPS[group]:
                self.buff.pop(k, None)
            if role in self.paused:
                left, rank = self.paused.pop(role)
                self.buff[role] = (self.t + left, rank)
            self.pick[group] = role

    def cleanse(self):
        """At a check-in, with a trap effect on: drink a Cleansing potion."""
        if (not self.consumables[CLEANSE] or self.t < self.cleanse_ready
                or not any(u > self.t for u in self.debuff.values())):
            return
        rank = max(self.consumables[CLEANSE])
        self.consumables[CLEANSE].remove(rank)
        self.cleanse_ready = self.t + self.buff_cfg["cleansing_cooldown"][rank] * 60
        self.debuff = {}
        self.ward = max(self.ward, self.t + self.buff_cfg["cleansing_ward"][rank] * 60)

    # ---- gold ----------------------------------------------------------------------------
    def earn(self, copper, source="selling materials"):
        self.gold += copper
        self.gold_earned += copper
        self.earned_by[source] += copper

    def storage_cap(self):
        return BAL["storage"]["by_bags_by_speed"].get(self.speed_name, BAL["storage"]["by_bags"])[self.bags] + self.storage_bonus

    def store(self, name, qty):
        cap = self.buff_cfg["keep"] if name in BANDAGE_NAMES else self.storage_cap()   # bandages: kept like potions
        kept = min(qty, max(0.0, cap - self.stock[name]))
        self.stock[name] += kept
        if qty > kept and not self.offline:      # nothing sells while the page is closed
            self.earn((qty - kept) * self.sell_value[name] * (1 + self.sell_bonus))

    def buy_upgrades(self):
        g = self.gold_cfg
        while True:
            options = []
            for k in PROFS:
                if self.level[k] >= 300:
                    continue
                top = g["steps_by_rank"][self.ranks[k] - 1] if self.ranks[k] else 0
                if self.speed_up[k] < top:
                    options.append((g["cost_base"] * g["cost_growth"] ** self.speed_up[k], k, "speed"))
                if self.xp_up[k] < top:
                    options.append((g["cost_base"] * g["cost_growth"] ** self.xp_up[k], k, "xp"))
            if not options:
                return
            cost, k, kind = min(options)
            if cost > self.gold:
                return
            self.gold -= cost
            self.gold_spent += cost
            (self.speed_up if kind == "speed" else self.xp_up)[k] += 1

    # ---- combat --------------------------------------------------------------------------
    def weapon_dps(self, trait):
        """Best weapon for this trait (always picked automatically), before buffs."""
        c = self.cmb
        best = c["fists_dps"]
        for wtype, r in self.weapons.items():
            d = c["weapon_dps"] * c["rank_growth"] ** r
            if trait and DATA["traits"][trait]["weapon"] == wtype:
                d *= c["trait_match"]
            elif not trait and wtype == "Sword":
                d *= c["sword_bonus"]
            elif trait and wtype != "Sword":    # the wrong weapon for this trait
                d *= c["trait_miss"]
            best = max(best, d)
        if self.thunderfury:    # hits like a weapon of dps_rank, and counts as the right one for every trait
            best = max(best, c["weapon_dps"] * c["rank_growth"] ** TF["dps_rank"] * (c["trait_match"] if trait else c["sword_bonus"]))
        return best * (1 + self.enchant_value("Weapon enchant"))

    def armor_hp(self, ranks):
        c = self.cmb
        return c["base_hp"] + sum(c["armor_hp"] * c["rank_growth"] ** r for r in ranks)

    def max_hp(self):
        return self.armor_hp(self.armor.values()) * (1 + self.enchant_value("Armor enchant"))

    def mob_base_time(self, mob, boss=True):
        return self.base_time("combat_time", mob["rank"], mob["slot"]) * (self.act["boss_time_mult"] if boss and mob["boss"] else 1)

    def need_dps(self, mob):
        c = self.cmb
        need = c["weapon_dps"] * c["rank_growth"] ** mob["rank"] * (1 + c["slot_growth"] * mob["slot"])
        return need * (c["boss_dps_mult"] if mob["boss"] else 1)

    def gear_fight_time(self, mob):
        """Fight length from gear alone (weapon + combat elixir). Shop speed shortens the real
        time but not the damage you take: survival comes from gear, speed from the Shop."""
        c = self.cmb
        dps = self.weapon_dps(mob["trait"]) * (1 + self.buff_value("Damage elixir"))
        return self.mob_base_time(mob) * min(max(self.need_dps(mob) / dps, c["ratio_min"]), c["ratio_max"]) / (1 + self.outclassed(mob))

    def outclassed(self, mob):
        """Kill-speed bonus against creatures you've outleveled (green or grey to your Combat skill)."""
        gap = self.level["combat"] - mob["unlock"]
        color = next((name for name, (upto, _) in self.xpb["colors"].items() if gap < upto), "grey") if gap >= 0 else "red"
        return self.cmb["outclassed"].get(color, 0)

    def best_bandage(self):
        have = [r for r in BANDAGE_RECIPES if self.stock[r["name"]] >= 1]
        return max(have, key=heal_of) if have and self.use_buffs else None

    def heals(self, mob):
        """(bandage recipe, its HP, best potion HP) used in a risky fight against this creature."""
        if self.death_chance(mob) <= 0:
            return None, 0.0, 0.0
        b = self.best_bandage()
        potion = max(self.consumables["Healing"], default=0.0) if self.use_buffs else 0.0
        return b, heal_of(b) if b else 0.0, potion

    def fight(self, mob):
        """(real fight time, expected XP, expected time lost to deaths, death chance) for one fight,
        with the bandage and Healing Potion in the bags."""
        c = self.cmb
        t = max(self.gear_fight_time(mob) / self.speed("combat"), self.act["min_action_time"])
        _, bandage, potion = self.heals(mob)
        p_death = self.death_chance(mob, bandage + potion)
        return t, self.mob_base_time(mob) * self.act["xp_per_second"] * (1 - p_death), p_death * (c["death_time"] + t), p_death

    def loot(self, mob, p_death):
        """Cloth and gold of a win (none on a death), and the death count."""
        self.store(mob["cloth"], self.cmb["cloth_per_kill"] * (1 - p_death))
        self.earn(self.cmb["gold_per_kill"] * self.cmb["rank_growth"] ** mob["rank"] * (1 - p_death), "combat loot")
        self.deaths += p_death

    def mob_damage(self, mob):
        """Damage one fight against this creature deals: fixed per creature, so only armor (HP)
        decides survival. Set so gear of the creature's own rank takes `danger` of its HP."""
        c = self.cmb
        # Armor each creature expects: the previous zone's gear for the 1st creature (no armor at
        # all in Elwynn), rising to the zone's own gear at the boss.
        e = mob["rank"] - 1 + mob["slot"] / 3
        expected = c["base_hp"] + 7 * c["armor_hp"] * c["rank_growth"] ** e * (min(1.0, 1 + e) if e < 0 else 1)
        return c["danger"] * expected * (c["boss_damage_mult"] if mob["boss"] else 1)

    def death_chance(self, mob, extra_hp=0.0):
        c = self.cmb
        taken = self.mob_damage(mob) / (self.max_hp() + extra_hp)
        return min(1.0, max(0.0, (taken - c["death_start"]) / c["death_span"]))

    # ---- gathering and combat ------------------------------------------------------------
    def gather_options(self, prof, checks=False):
        out = []
        if self.ranks[prof] == 0:
            return out
        if prof == "combat":
            for m in DATA["mobs"]:
                if self.level["combat"] < m["unlock"] or m["rank"] >= self.ranks["combat"]:
                    continue
                t, xp, death, _ = self.fight(m)
                if checks and death > t:      # not worth a check while it keeps killing you
                    continue
                out.append((xp * self.color_mult("combat", m["unlock"]) / (t + death), "mob", m))
        else:
            for m in DATA["materials"]:
                if m["profession"] != prof or self.level[prof] < m["unlock"]:
                    continue
                t = max(self.base_time("gather_time", m["rank"], m["slot"]) / self.speed(prof), self.act["min_action_time"])
                xp = self.base_time("gather_time", m["rank"], m["slot"]) * self.act["xp_per_second"]
                out.append((xp * self.color_mult(prof, m["unlock"]) / t, "gather", m))
        return out

    def check_interval(self):
        """Seconds until the player looks at the game again."""
        if self.attention not in RAMPS:
            return self.attention
        start, end = RAMPS[self.attention][self.speed_name]
        progress = sum(self.level.values()) / (300 * len(PROFS))
        return (start + (end - start) * progress) * 60

    def idle(self):
        """A slot with nothing to do waits 5 s (counted for active_time)."""
        self.was_idle = True
        return 5.0

    def active_time(self, until=None):
        """Seconds up to `until` (default: the goal) with at least one slot doing something: time
        with both slots idle (waiting for rank items, say) doesn't count."""
        until = self.goal_time or self.end if until is None else until
        a, b, i, j, both = self.idle_spans["gathering"], self.idle_spans["crafting"], 0, 0, 0.0
        while i < len(a) and j < len(b):
            lo, hi = max(a[i][0], b[j][0]), min(a[i][1], b[j][1], until)
            both += max(0.0, hi - lo)
            if a[i][1] < b[j][1]:
                i += 1
            else:
                j += 1
        return until - both

    def on_autopilot(self, slot):
        """True when this slot just repeats its last action: the page is closed (repeat mode),
        or the player isn't looking right now (between check-ins)."""
        if self.offline and self.offline_mode == "repeat":
            return True
        if not self.attention or self.ragnaros_ready is not None:
            return False
        if self.decide[slot]:
            self.decide[slot] = False
            return False
        return True

    def do_gathering(self):
        if self.on_autopilot("gathering"):
            if not self.last_gather or (self.last_gather[1] == "de" and not self.spare_gear(*self.last_gather[2])):
                return self.idle()
            return self.run_gather(self.last_gather)   # storage full: still gains skill, extras are lost
        # A player who isn't watching every second gathers what levels their skills while crafting
        # still has materials in the bags, and stocks up for crafting once the bags run dry.
        if self.fr_need:                      # Fire Resistance materials come first
            dt = self.fetch(self.fr_need)
            if dt:
                return dt
        if self.need and (not self.attention or not self.focused([p for p in GATHER_COMBAT if self.open(p)])
                          or self.sustainable_recipe(self.check_interval()) is None):
            dt = self.fetch(self.need)
            if dt:
                return dt
        if self.de_need:                      # Enchanting waits on a disenchant: like gathering for it
            rank, kind = self.de_need
            self.de_need = None
            if self.spare_gear(rank, kind):
                return self.feed((0, "de", (rank, kind)))
        todo = self.focused([p for p in GATHER_COMBAT if self.open(p)])
        if not todo:
            for p in GATHER_COMBAT:           # solo: nothing to level, so go find checks
                o = self.open_check(p)
                if o:
                    return self.grab_gather(o)
            if self.check_need:               # ...or fetch materials for a crafting check
                dt = self.fetch(self.check_need)
                if dt:
                    return dt
            self.waiting_ranks += 5
            return self.idle()
        prof = min(todo, key=lambda p: self.level[p])
        if self.solo and len(todo) > 1:
            # solo: ranks only come from checks, so don't grind a profession that has stalled
            # (e.g. Combat dying without armor) while another one levels several times faster
            best = {p: max((o[0] for o in self.gather_options(p)), default=0) for p in todo}
            if best[prof] < 0.25 * max(best.values()):
                prof = min((p for p in todo if best[p] >= 0.25 * max(best.values())), key=lambda p: self.level[p])
        o = self.open_check(prof)             # solo: grab an open check on the way
        if o:
            return self.grab_gather(o)
        opts = [o for o in self.gather_options(prof) if o[0] > 0] or self.gather_options(prof)
        return self.run_gather(max(opts, key=lambda o: (o[0], o[2]["slot"])))

    def grab_gather(self, opt):
        """A player who goes for a check switches back right after it (they're watching for it)."""
        dt = self.run_gather(opt)
        self.decide["gathering"] = True
        return dt

    def can_fetch(self, name):
        """Whether the gathering slot can gather (or fight for) this material right now, skill cap or not."""
        mat = self.mat_by_name.get(name)
        if not mat or mat["profession"] == "enchanting":     # from disenchanting, not gathering
            return False
        prof = mat["profession"]
        if prof == "combat":
            return any(o[2]["rank"] == mat["rank"] for o in self.gather_options("combat"))
        return bool(self.ranks[prof]) and self.level[prof] >= mat["unlock"]

    def fetch(self, name):
        """Gather (or fight for) one batch of a material, if it can be had right now."""
        mat = self.mat_by_name[name]
        prof = mat["profession"]
        if prof == "combat":
            mobs = [o for o in self.gather_options("combat") if o[2]["rank"] == mat["rank"]]
            if mobs:
                return self.feed(max(mobs, key=lambda o: o[0]))
        elif self.ranks[prof] and self.level[prof] >= mat["unlock"]:
            return self.feed(next(o for o in self.gather_options(prof) if o[2]["name"] == name))
        return None

    def feed(self, opt):
        dt = self.run_gather(opt)
        self.gather_feeding += dt
        return dt

    def run_gather(self, opt):
        self.last_gather = opt
        _, kind, e = opt
        if kind == "de":                            # disenchanting runs in the gathering slot, at craft speed
            de = RECIPE_AT[("enchanting", e[0], 0)]
            xp, t = self.recipe_xp(de)
            self.make(de, e[1])
            self.add_xp("enchanting", xp, False)
            return t
        if kind == "mob":
            b, bandage, potion = self.heals(e)
            t, xp, death, p = self.fight(e)
            if b:                                   # a bandage as the risky fight starts
                self.stock[b["name"]] -= 1
            if potion:                              # a potion whenever you'd die without it (on average)
                self.potion_acc += self.death_chance(e, bandage)
                while self.potion_acc >= 1 and self.consumables["Healing"]:
                    self.potion_acc -= 1
                    self.consumables["Healing"].remove(max(self.consumables["Healing"]))
            self.check(("combat", e["name"]))
            self.add_xp("combat", xp * self.color_mult("combat", e["unlock"]), True)
            self.loot(e, p)
            return t + death
        prof = e["profession"]
        base = self.base_time("gather_time", e["rank"], e["slot"])
        self.check((prof, e["name"]))
        self.add_xp(prof, base * self.act["xp_per_second"] * self.color_mult(prof, e["unlock"]), True)
        self.store(e["name"], sum(self.act["gather_yield"]) / 2 * (1 + self.enchant_value("Tool enchant")))   # the average of the random amount
        return max(base / self.speed(prof), self.act["min_action_time"])

    # ---- crafting ------------------------------------------------------------------------
    def qty(self, recipe):
        return math.ceil(self.rec["reagent_qty"] * self.rec["role_qty_mult"].get(recipe["role"], 1))  # whole items, like the game

    def missing(self, r):
        if r["role"] == "Disenchant":
            return None if self.de_kind(r["rank"]) else "spare gear"
        return next((n for n in r["reagents"] if self.stock[n] < self.qty(r) - 1e-9), None)

    def de_kind(self, rank):
        """The gear the player disenchants: of the kinds in the bags, the one whose material is scarcest."""
        mat = {"armor": ENCHANT_MAT[("any", rank)], "weapon": ENCHANT_MAT[("weapon", rank)], "tool": ENCHANT_MAT[("tool", rank)]}
        kinds = [k for k in mat if self.spare_gear(rank, k)]
        return min(kinds, key=lambda k: self.stock[mat[k]] / (2 if k == "armor" else 1)) if kinds else None

    def want_de(self, rank, kind=None, replace=False):
        """Hand a disenchant to the gathering slot (it runs there, so crafting keeps going). One
        Enchanting asks for (replace) takes the place of one that's only for levelling."""
        kind = kind or self.de_kind(rank)
        if kind and (replace or not self.de_need):
            self.de_need = (rank, kind)

    def runs(self, r):
        """How many times this crafting recipe can be made from the bags."""
        return min(self.stock[n] for n in r["reagents"]) // self.qty(r)

    def recipe_xp(self, r):
        prof = r["profession"]
        col = self.color_mult(prof, r["unlock"]) * self.rec["role_xp_mult"].get(r["role"], 1)
        t = max(self.base_time("craft_time", r["rank"], r["slot"]) / self.speed(prof), self.act["min_action_time"])
        return self.base_time("craft_time", r["rank"], r["slot"]) * self.act["xp_per_second"] * col, t

    def do_crafting(self):
        if self.on_autopilot("crafting"):
            r = self.last_recipe
            if r and self.missing(r) is None:
                xp, t = self.recipe_xp(r)
                self.craft(r)
                self.add_xp(r["profession"], xp, False)
                return t
            self.idle_crafting += 5
            return self.idle()
        # each Fire Resistance piece is crafted (and worn) as soon as it unlocks, if the goal needs Ragnaros
        if self.goal != "master":
            dt = self.fr_step()
            if dt:
                return dt
        if self.solo:           # grab an open crafting check if the bags allow it
            self.check_need = None
            for r in DATA["recipes"]:
                prof = r["profession"]
                if (prof, r["name"]) in self.checked or not self.ranks[prof]:
                    continue
                if self.level[prof] < r["unlock"] or r["rank"] >= self.ranks[prof]:
                    continue
                if r["role"] == "Disenchant":       # done in the gathering slot, when it has the gear
                    self.want_de(r["rank"])
                    continue
                miss = self.missing(r)
                if miss is None:
                    xp, t = self.recipe_xp(r)
                    self.craft(r)
                    self.add_xp(prof, xp, False)
                    self.decide["crafting"] = True      # one craft for the check, then back to levelling
                    return t
                if prof == "enchanting":        # its materials come from disenchanting gear
                    need, self.need = self.need, None
                    dt = self.feed_enchant(r, miss)
                    if dt:
                        self.decide["crafting"] = True
                        return dt
                    miss, self.need = self.need or miss, need
                if not self.check_need and self.can_fetch(miss):   # the gathering slot fetches it when it has nothing better to do
                    self.check_need = miss
        dt = self.enchant_chain()
        if dt:
            return dt
        if self.attention:      # checking in: craft what the bags can keep going until the next check-in
            r = self.sustainable_recipe(self.check_interval())
            if r:
                xp, t = self.recipe_xp(r)
                self.need, self.last_recipe = None, r
                self.craft(r)
                self.add_xp(r["profession"], xp, False)
                return t
        first_missing = waiting_on = None
        for prof in sorted(self.focused([p for p in CRAFT if self.open(p)]), key=lambda p: self.level[p]):
            cands = []
            for r in DATA["recipes"]:
                if r["profession"] != prof or self.level[prof] < r["unlock"]:
                    continue
                xp, t = self.recipe_xp(r)
                if xp > 0:
                    cands.append((xp / t, r, t, xp))
            for _, r, t, xp in sorted(cands, key=lambda c: -c[0]):
                miss = self.missing(r)
                if r["role"] == "Disenchant":     # the gathering slot does it; crafting moves on
                    if miss is None:
                        self.want_de(r["rank"])
                    continue
                if miss is None:
                    self.need = None
                    self.last_recipe = r
                    self.craft(r)
                    self.add_xp(prof, xp, False)
                    return t
                if not first_missing and self.can_fetch(miss):
                    first_missing, waiting_on = miss, r
        dt = self.restock()     # nothing to level: top up potions and food from the best recipe you know
        if dt:
            return dt
        self.need = first_missing
        if waiting_on:          # like the game: the recipe stays set and starts once its materials arrive
            self.last_recipe = waiting_on
        elif self.solo:         # nothing left worth crafting: the player stops the slot instead of
            self.last_recipe = None   # letting it eat materials the Fire Resistance set still needs
        self.idle_crafting += 5
        return self.idle()

    def restock(self):
        """Potions and food running low: craft the best one of that kind you know, skill or not."""
        if not self.use_buffs or self.offline:
            return None
        for role in sorted({r for r in self.pick.values() if r} | {"Healing"}, key=lambda k: (len(self.consumables[k]), k)):
            if len(self.consumables[role]) >= self.buff_cfg["keep"]:
                continue
            known = [r for r in DATA["recipes"] if r["role"] == role and self.ranks[r["profession"]] > r["rank"]
                     and self.level[r["profession"]] >= r["unlock"]]
            if not known:
                continue
            r = max(known, key=lambda r: heal_of(r) if role == "Healing" else r["rank"])
            if self.missing(r) is None:
                return self.do_craft(r, *self.recipe_xp(r))
        # bandages too: the best one known, kept topped up like potions
        known = [r for r in BANDAGE_RECIPES if self.ranks["first_aid"] > r["rank"] and self.level["first_aid"] >= r["unlock"]]
        if known:
            r = max(known, key=heal_of)
            if self.stock[r["name"]] < self.buff_cfg["keep"] and self.missing(r) is None:
                return self.do_craft(r, *self.recipe_xp(r))
        return None

    def enchant_chain(self):
        """When Enchanting lags behind every other open crafting profession, the player feeds it: the
        best enchant if the bags allow, else has the gathering slot disenchant the gear it needs, else craft
        that gear (any recipe of the rank, even one that no longer gives skill). Returns the time, or None."""
        open_crafts = self.focused([p for p in CRAFT if self.open(p)])
        if "enchanting" not in open_crafts or min(open_crafts, key=lambda p: self.level[p]) != "enchanting":
            return None
        cands = [(xp / t, r, xp, t) for r in DATA["recipes"] if r["profession"] == "enchanting"
                 and self.level["enchanting"] >= r["unlock"] for xp, t in [self.recipe_xp(r)] if xp > 0]
        for _, r, xp, t in sorted(cands, key=lambda c: -c[0]):
            miss = self.missing(r)
            if miss is None and r["role"] == "Disenchant":   # the gathering slot disenchants; crafting keeps going
                self.want_de(r["rank"], replace=True)
                return None
            if miss is None:
                return self.do_craft(r, xp, t)
            dt = self.feed_enchant(r, miss)
            if dt or self.need or self.de_need:
                return dt
        return None

    def feed_enchant(self, r, miss):
        """Get what an Enchanting recipe is missing: have the gathering slot disenchant the spare gear that
        gives it (self.de_need), else craft that gear (any recipe of the rank, even one that no longer
        gives skill). Returns the time, or None (with self.need set if the gathering slot must fetch something first)."""
        if miss == "spare gear":            # a Disenchant recipe: any gear of its rank
            rank, kind = r["rank"], "armor"
        else:
            m = MATERIAL[miss]
            rank, kind = m["rank"], "armor" if m["from"] == "any" else m["from"]
            de = RECIPE_AT[("enchanting", rank, 0)]
            if self.spare_gear(rank, kind) and self.level["enchanting"] >= de["unlock"]:
                self.want_de(rank, kind, replace=True)
                return None
        makers = [g for g in DATA["recipes"] if g["rank"] == rank and gear_kind(g["role"]) == kind
                  and self.ranks[g["profession"]] > g["rank"] and self.level[g["profession"]] >= g["unlock"]]
        for g in sorted(makers, key=lambda g: (self.missing(g) is not None, self.qty(g) * len(g["reagents"]))):
            gm = self.missing(g)
            if gm is None:
                return self.do_craft(g, *self.recipe_xp(g))
            if self.can_fetch(gm):
                self.need = gm
                return None
        return None

    def do_craft(self, r, xp, t):
        self.need, self.last_recipe = None, r
        self.craft(r)
        self.add_xp(r["profession"], xp, False)
        return t

    def spare_gear(self, rank, kind):
        return [n for n, c in self.gear.items() if c >= 1 and RECIPE_NAME[n]["rank"] == rank and gear_kind(RECIPE_NAME[n]["role"]) == kind]

    def spare(self, r):
        """Gear you don't wear: to the bags with Enchanting (a few of each, to disenchant), else sold."""
        if self.ranks["enchanting"] and self.gear[r["name"]] < BAL["enchanting"]["gear_cap"] + BAL["enchanting"]["gear_per_bag"] * self.bags:
            self.gear[r["name"]] += 1
        elif self.offline:
            self.unsold_crafts += self.craft_price(r)
        else:
            self.earn(self.craft_price(r) * (1 + self.sell_bonus), "selling crafts")

    def disenchant(self, rank, kind=None):
        kind = kind if kind and self.spare_gear(rank, kind) else self.de_kind(rank)
        self.gear[max(self.spare_gear(rank, kind), key=lambda n: self.gear[n])] -= 1
        self.store(ENCHANT_MAT[("any", rank)], 2 if kind == "armor" else 1)
        if kind != "armor":
            self.store(ENCHANT_MAT[(kind, rank)], 1)

    def craft(self, r):
        """A craft in the crafting slot (disenchanting runs in the gathering slot, see run_gather)."""
        for name in r["reagents"]:
            self.stock[name] -= self.qty(r)
        # the Crafting elixir: a chance to make one more for free, skill included (counted on average)
        self.extra_acc += self.buff_value("Crafting elixir")
        if self.extra_acc >= 1:
            self.extra_acc -= 1
            self.add_xp(r["profession"], self.recipe_xp(r)[0], False)
            self.make(r)
        return self.make(r)

    def make(self, r, kind=None):
        """What a craft gives: worn, kept, or sold."""
        first = r["name"] not in self.crafted
        self.crafted.add(r["name"])
        self.check((r["profession"], r["name"]))
        role, keep = r["role"], False
        if role == "Disenchant":
            return self.disenchant(r["rank"], kind)
        kind = gear_kind(role)
        slot = {"weapon": self.weapons, "armor": self.armor, "tool": self.tools}.get(kind)
        key = TOOL_FOR.get(role, role)
        if kind and slot.get(key, -1) < r["rank"]:
            old = RECIPE_BY_ROLE.get((role, slot.get(key)))
            if old:                               # what the upgrade replaces
                self.spare(old)
            slot[key], keep = r["rank"], True
        elif kind:
            return self.spare(r)
        elif role == "Bag" and first:
            self.bags, keep = self.bags + 1, True
        elif role in BANDAGES:
            return self.store(r["name"], 1)
        elif role in ENCHANTS and self.enchants.get(role, -1) < r["rank"]:
            self.enchants[role], keep = r["rank"], True
        elif role in SUPPLIES and self.use_buffs:
            # like the game: only the best of each kind is kept (lower ones are sold; their few
            # coins aren't counted here). Healing Potions count by HP (two per rank)
            v = heal_of(r) if role == "Healing" else r["rank"]
            if v >= max(self.consumables[role], default=-1):
                if v > max(self.consumables[role], default=-1):
                    self.consumables[role].clear()
                if len(self.consumables[role]) < self.buff_cfg["keep"]:
                    self.consumables[role].append(v)
                    keep = True
        if not keep and self.offline:
            self.unsold_crafts += self.craft_price(r)
        elif not keep:
            self.earn(self.craft_price(r) * (1 + self.sell_bonus), "selling crafts")

    def craft_price(self, r):
        """A crafted item sells for the value of its materials, marked up."""
        return sum(self.sell_value[n] * self.qty(r) for n in r["reagents"]) * self.gold_cfg["crafted_markup"]

    def fr_step(self):
        """Craft the next Fire Resistance item that is unlocked and has its materials; remember the
        first missing material so the gathering slot fetches it. Returns the craft time, or None."""
        q, self.fr_need = self.rec["fr_qty"], None
        # Ragnaros is Tough: the best Axe is worth making for him, and the best armor in every slot
        known = lambda r: self.ranks[r["profession"]] > r["rank"] and self.level[r["profession"]] >= r["unlock"]
        tough = DATA["traits"]["Tough"]["weapon"]
        wants = [(tough, self.weapons)] + [(slot, self.armor) for slot in sorted(ARMOR_SLOTS)]
        for role, worn in wants:
            better = [r for r in DATA["recipes"] if r["role"] == role and known(r) and r["rank"] > worn.get(role, -1)]
            if better:
                r = max(better, key=lambda r: (r["rank"], r["slot"]))
                miss = self.missing(r)
                if miss is None:
                    return self.do_craft(r, *self.recipe_xp(r))
                self.fr_need = self.fr_need or miss
        # and a bandage and a Healing Potion for each attempt
        if self.molten_core and self.use_buffs:
            heals = [(not self.consumables["Healing"], "Healing"), (self.best_bandage() is None, "Heavy bandage")]
            for empty, role in heals:
                options = [r for r in DATA["recipes"] if r["role"] == role and known(r)]
                if empty and options:
                    r = max(options, key=heal_of)
                    miss = self.missing(r)
                    if miss is None:
                        return self.do_craft(r, *self.recipe_xp(r))
                    self.fr_need = self.fr_need or miss
        if (not self.thunderfury and self.molten_core and self.ranks[TF["profession"]]
                and self.level[TF["profession"]] >= TF["unlock"]):   # the legendary sword, made as soon as it can be
            miss = next((n for n in TF["reagents"] if self.stock[n] < q), None)
            if miss is None:
                for n in TF["reagents"]:
                    self.stock[n] -= q
                self.thunderfury = True
                return max(self.base_time("craft_time", 3, 3) / self.speed(TF["profession"]), self.act["min_action_time"])
            self.fr_need = self.fr_need or miss
        for f in FR_SET:
            prof = f["profession"]
            if f["name"] in self.fr_done or self.level[prof] < f["unlock"]:
                continue
            miss = next((n for n in f["reagents"] if self.stock[n] < q), None)
            if miss:
                self.fr_need = self.fr_need or miss
                continue
            for n in f["reagents"]:
                self.stock[n] -= q
            self.fr_done.add(f["name"])
            if len(self.fr_done) == len(FR_SET):
                self.fr_finished = self.t
            return max(self.base_time("craft_time", 3, 3) / self.speed(prof), self.act["min_action_time"])
        return None

    def ragnaros_win(self):
        """The game's win chance against Ragnaros with the gear and consumables in hand."""
        r = BAL["ragnaros"]
        fr = sum(f.get("fire_resistance") or 0 for f in FR_SET if f["name"] in self.fr_done)
        fr += r["potion_fr"] if "Greater Fire Protection Potion" in self.fr_done else 0
        fr += r["food_fr"] if "Dragonbreath Chili" in self.fr_done else 0
        if not any(rank >= 3 for rank in self.armor.values()):   # no chance at all without epic gear
            return 0.0
        dps, hp = self.weapon_dps("Tough") * (1 + self.buff_value("Damage elixir")), self.max_hp()
        b = self.best_bandage()      # the best bandage and Healing Potion, used up by each attempt
        hp += (heal_of(b) if b else 0) + (max(self.consumables["Healing"], default=0.0) if self.use_buffs else 0)
        skill = r["combat_floor"] + (1 - r["combat_floor"]) * min(1, max(0, (self.level["combat"] - r["combat_from"]) / (300 - r["combat_from"]))) ** 2
        return (r["max_win"] * min(1, dps / r["dps_need"]) ** 2 * min(1, hp / r["hp_need"])
                * (r["fr_floor"] + (1 - r["fr_floor"]) * min(1, fr / r["fr_need"]) ** 2) * skill)

    # ---- items from other players --------------------------------------------------------
    def receive(self, name, spec):
        open_profs = [k for k in PROFS if self.ranks[k] and self.level[k] < 300] or list(PROFS)
        target = min(open_profs, key=lambda k: self.level[k])
        top_rank = max((self.level[k] - 1) // 75 for k in PROFS)
        if "shop" in spec:  # a free Shop level for the profession with the fewest of that kind
            levels = self.speed_up if spec["shop"] == "speed" else self.xp_up
            open_shop = [k for k in open_profs if levels[k] < self.gold_cfg["steps"]]
            if open_shop:
                levels[min(open_shop, key=lambda k: (levels[k], self.level[k]))] += 1
        if "storage" in spec:
            self.storage_bonus += spec["storage"]
        if "sell" in spec:
            self.sell_bonus += spec["sell"]
        if "gold" in spec:
            self.earn(spec["gold"] * self.cmb["rank_growth"] ** top_rank, "coin pouches")
        if "rested_min" in spec:
            if self.offline:        # found while away: starts when the player comes back
                self.rested_held += spec["rested_min"] * 60
            else:
                self.rested = min(self.rested + spec["rested_min"] * 60, spec["cap_min"] * 60)
        if "levels" in spec:
            self.add_xp(target, spec["levels"] * self.xp_needed(self.level[target]) / self.game_speed, True)

    def spring_trap(self, name):
        cfg = BAL["traps"][name]
        if self.ward > self.t:
            return 0.0
        if name in ("Resurrection Sickness", "Broken Tool"):
            self.debuff[name] = self.t + cfg["minutes"] * 60
        elif name == "Repair Bill":
            lost = self.gold * cfg["gold_percent"] / 100
            self.gold -= lost
            self.trap_gold_lost = getattr(self, "trap_gold_lost", 0) + lost
        elif name == "Murloc Ambush" and self.ranks["combat"]:
            # like the game: the first creature your gear doesn't always beat (no check, but XP and loot)
            m = next((m for m in DATA["mobs"] if self.death_chance(m) > .005), DATA["mobs"][-1])
            t, xp, death, p = self.fight(m)
            for _ in range(cfg["fights"]):
                self.add_xp("combat", xp * self.color_mult("combat", m["unlock"]), True)
                self.loot(m, p)
            return (t + death) * cfg["fights"]
        return 0.0

    def sustainable_recipe(self, horizon):
        """The recipe that earns the most skill over `horizon` seconds from what's in the bags
        (what a player picks before looking away), or None if nothing can be crafted."""
        best = None
        for r in DATA["recipes"]:
            if r["role"] == "Disenchant" or not self.focused_open(r["profession"]) or self.level[r["profession"]] < r["unlock"]:
                continue
            xp, t = self.recipe_xp(r)
            runs = self.runs(r)
            if xp <= 0 or runs < 1:
                continue
            score = min(runs * t, horizon) * xp / t
            if best is None or score > best[0]:
                best = (score, r)
        return best[1] if best else None

    def focused_open(self, prof):
        return self.open(prof) and prof in self.focused([p for p in PROFS if self.open(p)])

    def set_up_for_offline(self):
        """Before closing the page, a player sets both slots on something worth repeating:
        gathering on the best XP action of its lowest open profession, crafting on the
        best recipe it can keep crafting from stock."""
        todo = [p for p in GATHER_COMBAT if self.open(p)]
        if todo:
            prof = min(todo, key=lambda p: self.level[p])
            opts = [o for o in self.gather_options(prof) if o[0] > 0]
            if opts:
                self.last_gather = max(opts, key=lambda o: (o[0], o[2]["slot"]))
        best = self.sustainable_recipe(self.offline_cap)
        if best:
            self.last_recipe = best
        # make room: sell the stock of the material it will gather, unless crafting needs it
        if self.last_gather and self.last_gather[1] == "gather":
            name = self.last_gather[2]["name"]
            if not (self.last_recipe and name in self.last_recipe["reagents"]):
                self.earn(self.stock[name] * self.sell_value[name] * (1 + self.sell_bonus))
                self.stock[name] = 0.0

    # ---- main loop -----------------------------------------------------------------------
    def focused(self, profs):
        """Professions to work on: the focus set first if there is one and any is open."""
        if self.focus:
            return [p for p in profs if p in self.focus] or profs
        return profs

    def goal_done(self):
        ragnaros = self.rag_won_at is not None and self.t >= self.rag_won_at
        master = sum(self.level[p] >= 300 for p in PROFS) >= self.master_n
        return {"ragnaros": ragnaros, "master": master}[self.goal]

    def come_back(self):
        """The player opens the page again: crafts made while away sell, and Rested found while away starts."""
        if self.unsold_crafts:
            self.earn(self.unsold_crafts * (1 + self.sell_bonus), "selling crafts")
            self.unsold_crafts = 0.0
        cap = BAL["pool"]["filler"]["Rested XP"]["cap_min"] * 60
        self.rested, self.rested_held = min(self.rested + self.rested_held, cap), 0.0

    def run(self, limit_h=24 * 30):
        ng = nc = 0.0
        while self.t < limit_h * H:
            if self.ragnaros_ready is None and self.goal != "master" and self.molten_core:
                win = self.ragnaros_win()
                if win >= RAG_FIGHT_AT:     # the player goes for it: expected tries, each loss costs a death too
                    tries = 1 / win
                    self.ragnaros_ready, self.rag_win = self.t, win
                    self.rag_won_at = self.t + rag_try_cost(tries)
                    self.at_300_on_kill = sum(self.level[p] >= 300 for p in PROFS)
            if self.goal_done():
                self.goal_time = self.t
                break
            for queue, fn in ((self.pool, self.receive), (self.arrivals, None)):
                queue.sort(key=lambda e: e[0])
                while queue and queue[0][0] <= self.t:
                    e = queue.pop(0)
                    if fn:
                        fn(*e[1:])
                    else:
                        self.ranks[e[1]] += 1
            while self.traps and self.traps[0][0] <= self.t:
                ng += self.spring_trap(self.traps.pop(0)[1])
            # offline handling: closed page repeats actions up to the cap, then sleeps
            if self.schedule:
                day = self.t // 86400 * 86400
                closed_at = day + self.schedule["active_hours"] * H
                was_offline = self.offline
                self.offline = self.t >= closed_at
                if self.offline and not was_offline:
                    self.set_up_for_offline()
                if was_offline and not self.offline:
                    self.come_back()
                if self.offline and self.t >= closed_at + self.offline_cap:   # nothing more until the next session
                    self.rested = max(0.0, self.rested - (day + 86400 - self.t))   # the Rested timer runs on
                    ng = nc = self.t = day + 86400
                    self.offline = False
                    self.come_back()
                    continue
            self.refresh_buffs()
            prev = self.t
            self.was_idle = False
            if ng <= nc:
                self.t, slot = ng, "gathering"
                ng += self.do_gathering()
                end = ng
            else:
                self.t, slot = nc, "crafting"
                nc += self.do_crafting()
                end = nc
            if self.was_idle:
                spans = self.idle_spans[slot]
                if spans and spans[-1][1] >= self.t - 1e-9:
                    spans[-1][1] = end
                else:
                    spans.append([self.t, end])
            self.rested = max(0.0, self.rested - (self.t - prev))   # a timer: runs out as time passes
            if self.attention and self.t >= self.next_check:      # the player looks at the game
                while self.next_check <= self.t:
                    self.next_check += self.check_interval()
                self.decide = {"gathering": True, "crafting": True}
                if not self.offline:
                    self.buy_upgrades()
                    if self.use_buffs:
                        for group in GROUPS:
                            self.choose_buff(group)
                        self.cleanse()
            elif not self.offline and not self.attention:     # the perfect player: always watching
                self.buy_upgrades()
                if self.use_buffs:
                    for group in GROUPS:
                        self.choose_buff(group)
                    self.cleanse()
            if self.t >= len(self.hourly) * H:
                n = len(PROFS)
                self.hourly.append((sum(self.speed_up.values()) / n, sum(self.xp_up.values()) / n))
        self.end = self.t
        return self


# ---- solo placement (same rules as the game's makeSoloGame / the apworld's Rules.py) ------
PROG_KEY = {f"Progressive {p['name']}": k for k, p in PROFS.items()}


def things_of(k, rank):
    kind = PROFS[k]["kind"]
    if kind == "combat":
        return [m for m in DATA["mobs"] if m["rank"] == rank]
    if kind == "crafting":
        return [r for r in DATA["recipes"] if r["profession"] == k and r["rank"] == rank]
    return [m for m in DATA["materials"] if m["profession"] == k and m["rank"] == rank and m.get("slot") is not None]


MATERIAL = {m["name"]: m for m in DATA["materials"]}
RECIPE_AT = {(r["profession"], r["rank"], r["slot"]): r for r in DATA["recipes"]}
LOCATIONS = [loc for k in PROFS for r in range(4) for loc in
             [{"key": (k, e["name"]), "k": k, "rank": r, "slot": e["slot"], "boss": bool(e.get("boss"))} for e in things_of(k, r)]
             + [{"key": ("rank", k, r), "k": k, "rank": r, "milestone": True}]]


def solo_can_reach(have, loc):
    def R(p, n):
        return n <= 0 or have.get(p, 0) >= n

    def armor(n):
        return n <= 0 or (R("leatherworking", n) and R("tailoring", n) and R("skinning", n) and fight(n - 1))

    def fight(r):
        return R("combat", r + 1) and armor(r)

    def crafts(k, src, r):
        return R(k, r + 1) and (fight(r) if src == "combat" else R(src, r + 1))

    def gear(r, kind="any"):
        weapon, tool = crafts("blacksmithing", "mining", r), crafts("engineering", "mining", r)
        if kind != "any":
            return weapon if kind == "weapon" else tool
        return weapon or tool or crafts("leatherworking", "skinning", r) or crafts("tailoring", "combat", r)

    def mat(n):
        m = MATERIAL[n]
        if m["profession"] == "combat":
            return fight(m["rank"])
        if m["profession"] == "enchanting":
            return gear(m["rank"], m["from"])
        return R(m["profession"], m["rank"] + 1)

    def recipe(k, r, slot):
        e = RECIPE_AT[(k, r, slot)]
        return R(k, r + 1) and (gear(r) if e["role"] == "Disenchant" else all(mat(n) for n in e["reagents"]))

    kind = PROFS[loc["k"]]["kind"]
    if kind == "gathering":
        return R(loc["k"], loc["rank"] + 1)
    if kind == "combat":
        if loc.get("milestone"):
            return fight(loc["rank"])
        return fight(loc["rank"]) and (not loc["boss"] or armor(loc["rank"] + 1))
    if loc.get("milestone"):
        return recipe(loc["k"], loc["rank"], 0) and recipe(loc["k"], loc["rank"], 2)
    return recipe(loc["k"], loc["rank"], loc["slot"])


def solo_placement(rng, start, goal):
    prog = [f"Progressive {PROFS[k]['name']}" for k in PROFS for _ in range(4 - (k in start))]
    if goal != "master":
        prog.append("Molten Core")
    placement = None
    for _ in range(50):
        placement, left, open_ = {}, prog[:], {loc["key"] for loc in LOCATIONS}
        rng.shuffle(left)
        while left:
            item, have = left.pop(), {k: 1 for k in start}
            for n in left:
                if n in PROG_KEY:
                    have[PROG_KEY[n]] = have.get(PROG_KEY[n], 0) + 1
            spots = [loc["key"] for loc in LOCATIONS if loc["key"] in open_ and solo_can_reach(have, loc)]
            if not spots:
                placement = None
                break
            spot = rng.choice(spots)
            placement[spot] = item
            open_.discard(spot)
        if placement is not None:
            break
    rest = [loc["key"] for loc in LOCATIONS if loc["key"] not in placement]
    rng.shuffle(rest)
    pool = BAL["pool"]
    extras = [n for n, v in pool["useful"].items() for _ in range(v["count"])]
    filler = list(pool["filler"])
    weights = [pool["filler"][n]["count"] for n in filler]
    while len(extras) < len(rest):
        extras.append(rng.choices(filler, weights)[0])
    placement.update(zip(rest, extras))
    return placement


# ---- scenarios ---------------------------------------------------------------------------
def build_pool(finish, only=None):
    """Spread the pool's items evenly between 2% and 95% of a seed, interleaving kinds."""
    cfg = BAL["pool"]
    queue = []
    for name, spec in {**cfg["useful"], **cfg["filler"]}.items():
        if only is not None and name not in only:
            continue
        for i in range(spec["count"]):
            queue.append(((i + 0.5) / spec["count"], name, spec))
    queue.sort(key=lambda q: q[0])
    n = len(queue)
    return [(finish * (0.02 + 0.93 * (j + 0.5) / n), name, spec) for j, (_, name, spec) in enumerate(queue)]


def seed(speed="Normal", pool=True, perfect=False, **kw):
    """A seed with its full item pool, spread over its own length, played by the realistic player
    of that speed (or a perfect one)."""
    kw.setdefault("attention", None if perfect else "ramp")
    base = Sim(speed, **kw).run()
    if not pool:
        return base
    sim = Sim(speed, build_pool(base.goal_time or base.end), **kw).run()
    sim.no_pool = base.ragnaros_ready
    return sim


def main_report(sim, speed, perfect=None):
    out = [f"### {speed} speed", ""]
    if perfect:
        start, end = PLAYERS[speed]
        out.append(f"- **Goal done: {fmt_t(sim.goal_time)}** for a player checking in every {start} min early, every "
                   f"{end} min late ({fmt_t(sim.active_time())} with at least one slot busy); a perfect player (reacts "
                   f"instantly) {fmt_t(perfect.goal_time)}")
    out.append(f"- **Ragnaros beaten {fmt_t(sim.rag_won_at)}**: gear gives a {sim.rag_win or 0:.0%} win chance at "
               f"{fmt_t(sim.ragnaros_ready)} (fights once it's {RAG_FIGHT_AT:.0%}+), with {sim.at_300_on_kill} of "
               f"{len(PROFS)} professions at 300; full Fire Resistance set {fmt_t(sim.fr_finished)}")
    if getattr(sim, "no_pool", None):
        out.append(f"- Same seed without the item pool: {fmt_t(sim.no_pool)}")
    out.append(f"- Crafting idle waiting for materials: {fmt_t(sim.idle_crafting)}; gathering time fetching "
               f"materials for it: {fmt_t(sim.gather_feeding)}")
    out.append(f"- Gold earned {sim.gold_earned / 10000:.0f}g, spent {sim.gold_spent / 10000:.0f}g "
               f"({', '.join(f'{k} {v / 10000:.0f}g' for k, v in sim.earned_by.items())}); deaths about {sim.deaths:.0f}")
    out.append("- Trainer upgrades owned per profession, by hour (speed/XP, out of "
               f"{BAL['gold']['steps']}): " + ", ".join(f"{h}h {a:.1f}/{b:.1f}" for h, (a, b) in enumerate(sim.hourly) if h % 2 == 0))
    out += ["", "| Profession | 75 | 150 | 225 | 300 |", "| --- | --- | --- | --- | --- |"]
    for k, p in PROFS.items():
        ms = sim.milestones[k]
        out.append(f"| {p['name']} | " + " | ".join(fmt_t(ms.get(c)) if c in ms else "-" for c in RANK_CAPS) + " |")
    return "\n".join(out)


def solo_report(speed, seeds=8):
    """Solo games: the game places its own items and each check hands one out (ranks included)."""
    import statistics
    out = [f"### {speed} speed, solo ({seeds} random seeds)", ""]
    for label, att in (("Engaged (see PLAYERS)", "ramp"), ("Casual (see CASUAL)", "casual"), ("Perfect player (reacts instantly)", None)):
        runs = [Sim(speed, solo=i, delay=0, attention=att).run() for i in range(seeds)]
        won = sorted(r.rag_won_at for r in runs if r.rag_won_at is not None)
        stuck = seeds - len(won)
        at300 = statistics.median(r.at_300_on_kill for r in runs if r.at_300_on_kill is not None) if won else 0
        out.append(f"- {label}: Ragnaros beaten in **{fmt_t(statistics.median(won)) if won else 'never'}** (median; "
                   f"{fmt_t(won[0]) if won else '-'} to {fmt_t(won[-1]) if won else '-'}), "
                   f"{at300:.0f} of {len(PROFS)} professions at 300 by then" + (f"; {stuck} seeds got stuck" if stuck else ""))
    return "\n".join(out)


def options_report():
    """Time to finish a seed for every YAML option that changes play (Normal speed unless noted).
    Rank items arrive 30 min after they're needed; full item pool; page always open."""
    pairs = {"Mining + Blacksmithing": ["mining", "blacksmithing"], "Herbalism + Alchemy": ["herbalism", "alchemy"],
             "Skinning + Leatherworking": ["skinning", "leatherworking"], "Fishing + Cooking": ["fishing", "cooking"]}
    def run(label, speed="Normal", **kw):
        s = seed(speed, **kw)
        return f"| {label} | **{fmt_t(s.goal_time)}** | {s.deaths:.0f} |"
    out = ["## Every option", "", "Time until the goal is done (Ragnaros: beaten, see the game speeds above).", "",
           "| Setting | Goal done | Deaths |", "| --- | --- | --- |"]
    for speed in BAL["xp"]["game_speed"]:
        out.append(run(f"Game speed: {speed}", speed))
    for n in (1, 4, 11):
        out.append(run(f"Goal: Master Professions, {n} to master", goal="master", master_n=n))
    for name, prof in pairs.items():
        out.append(run(f"Starting pair: {name}", start=prof + ["combat"]))
    out.append(run("Starting pairs: 4 (everything gathering + its craft)", start=[p for v in pairs.values() for p in v] + ["combat"]))
    out.append(run("Combat access: Early (arrives in ~10 min)", start=["mining", "blacksmithing"], combat_delay=10))
    out.append(run("Combat access: Anywhere (arrives in ~1 h)", start=["mining", "blacksmithing"], combat_delay=60))
    out.append(run("Combat access: Anywhere, late (arrives in ~3 h)", start=["mining", "blacksmithing"], combat_delay=180))
    return "\n".join(out)


def rag_try_cost(tries):
    """Time to beat Ragnaros in `tries` attempts: each failed one waits out the cooldown, which
    counts from the fight's start and covers the corpse run."""
    r = BAL["ragnaros"]
    return (tries - 1) * max(r["cooldown_minutes"], r["fight_minutes"]) * 60 + r["fight_minutes"] * 60


def pool_report():
    t0 = seed(pool=False, delay=0).ragnaros_ready
    full = seed(delay=0).ragnaros_ready
    cfg = BAL["pool"]
    out = ["## Item pool", "",
           f"Without the pool: {fmt_t(t0)}. With every pool item: **{fmt_t(full)}** ({(1 - full / t0) * 100:.0f}% faster).",
           "Measured with rank items arriving on time (waiting adds noise). Each row adds only that item to an "
           "empty pool. Offline items only matter with a play schedule (see below).", "",
           "| Item | Count | Time saved, all copies | Per copy |", "| --- | --- | --- | --- |"]
    for group in ("useful", "filler"):
        for name, spec in cfg[group].items():
            t = Sim("Normal", build_pool(t0, {name}), delay=0, attention="ramp").run().ragnaros_ready
            out.append(f"| {name} ({group}) | {spec['count']} | {fmt_t(max(0, t0 - t))} | {(t0 - t) / spec['count'] / 60:.1f} min |")
    return "\n".join(out)


def buffs_report():
    on, off = seed(), seed(buffs=False)
    return "\n".join(["## Potions, food and bandages", "",
                      f"With potions, food and bandages used automatically: **{fmt_t(on.ragnaros_ready)}**. "
                      f"Without any: {fmt_t(off.ragnaros_ready)} "
                      f"({(1 - on.ragnaros_ready / off.ragnaros_ready) * 100:.0f}% faster with them). "
                      f"Deaths: {on.deaths:.0f} with, {off.deaths:.0f} without."])


def delay_report():
    out = ["## Waiting for rank items", "",
           "Every rank except the starting ones comes from other players. Here each one arrives this long "
           "after you need it (the other slot keeps working meanwhile).", "",
           "| Average wait per rank | Ragnaros ready | Gathering idle (all its professions capped) |", "| --- | --- | --- |"]
    for d in (0, 15, 30, 60, 120):
        s = seed(delay=d)
        out.append(f"| {d} min | {fmt_t(s.ragnaros_ready)} | {fmt_t(s.waiting_ranks)} |")
    return "\n".join(out)


def schedule_report():
    def marks(active, mode, cap_h):
        sim = Sim("Normal", schedule={"active_hours": active}, offline_mode=mode, offline_cap_h=cap_h)
        out, orig = [], sim.set_up_for_offline

        def mark():
            out.append(sum(sim.level.values()))
            orig()
        sim.set_up_for_offline = mark
        sim.run(limit_h=24 * 2 + active)
        out.append(sum(sim.level.values()))
        return out + [len(PROFS) * 300] * (3 - len(out))

    rows = [("No offline progress", "repeat", 0), ("Repeat last action, 8 h cap (chosen)", "repeat", 8),
            ("Smart (keeps choosing), 8 h cap (rejected: too strong)", "auto", 8)]
    out = ["## Offline time and play schedules", "",
           f"Total skill levels (all {len(PROFS)} professions, {len(PROFS) * 300} = everything maxed) at the end of each day's play "
           "session, for someone who opens the page this many hours a day. Before closing, the player sets "
           "both slots on something worth repeating. Time past the offline cap is lost.", "",
           "| Open per day | While closed | Day 1 | Day 2 | Day 3 |", "| --- | --- | --- | --- | --- |"]
    for a in (1, 2, 4):
        for label, mode, cap in rows:
            m = marks(a, mode, cap)
            out.append(f"| {a} h | {label} | {m[0]} | {m[1]} | {m[2]} |")
    return "\n".join(out)


def traps_report():
    base = Sim("Normal").run().ragnaros_ready
    out = ["## Traps", "", "One copy of each trap, sprung a third of the way into a seed (no item pool, to isolate it).", "",
           "| Trap | Time lost | Notes |", "| --- | --- | --- |"]
    for name in (k for k in BAL["traps"] if not k.startswith("_")):
        s = Sim("Normal", traps=[(base / 3, name)]).run()
        note = f"lost {getattr(s, 'trap_gold_lost', 0) / 10000:.1f}g" if name == "Repair Bill" else ""
        out.append(f"| {name} | {fmt_t(max(0, s.ragnaros_ready - base))} | {note} |")
    filler = sum(v["count"] for v in BAL["pool"]["filler"].values())
    out.append("")
    out.append(f"At {BAL['pool']['trap_percent']}% of {filler} filler slots, a default seed has about "
               f"{filler * BAL['pool']['trap_percent'] / 100:.0f} traps.")
    return "\n".join(out)


def trinket_report():
    """The Darkmoon Card: how likely a game finds it, and how much time it saves when it does."""
    find = BAL["trinket"]["find_chance"]
    out = ["## Darkmoon Card (hidden legendary trinket)", "",
           f"Each skill point has a {find:.3%} chance to find it; once worn, each skill point has a "
           f"{BAL['trinket']['bonus_chance']:.0%} chance to give one more (never past the rank's cap). "
           "Extra points don't roll again. Time saved by when in the game it's found:", "",
           "| Speed | Skill points in a game | Chance to find it | Found at the start | A quarter in | Halfway | Three quarters in |",
           "| --- | --- | --- | --- | --- | --- | --- |"]
    for speed in ("Normal", "Sync"):
        base = seed(speed)
        n, t0 = base.points, base.goal_time
        chance = 1 - (1 - find) ** n
        cells = []
        for frac in (0, 0.25, 0.5, 0.75):
            t = seed(speed, trinket_at=int(n * frac)).goal_time
            cells.append(f"{fmt_t(max(0, t0 - t))} ({(t0 - t) / t0:.0%})")
        out.append(f"| {speed} ({fmt_t(t0)}) | {n} | {chance:.0%} | " + " | ".join(cells) + " |")
    return "\n".join(out)


def red_chance(gap):
    for upto, chance in BAL["red"]["chances"]:
        if gap <= upto:
            return chance
    return BAL["red"]["chances"][-1][1]


def red_report():
    """Expected time to a first success on each rank's rarest material, from below."""
    typical = seed()
    speed_at = {}
    # upgrades owned when Mining reached each 50 levels, from the typical seed's hourly log
    for lvl in (1, 50, 100, 150, 200, 250):
        t = next((t for c, t in sorted(typical.milestones["mining"].items()) if c >= lvl), typical.end)
        h = min(int(t // H), len(typical.hourly) - 1)
        speed_at[lvl] = 1 + typical.hourly[h][0] * BAL["gold"]["speed_step"]
    out = ["## Red attempts", "",
           "Expected time to the first success on each rank's last Mining material (the gem), attempted from "
           "a lower level while owning its rank. Attempts get slower the further below you are. *Bare* = no upgrades; *typical* = the trainer speed a "
           "typical player has at that level, plus the matching tool.", "",
           "| Target (unlocks at) | From level | Chance | Bare | Typical |", "| --- | --- | --- | --- | --- |"]
    sim = Sim("Normal")
    for m in DATA["materials"]:
        if m["profession"] != "mining" or m["slot"] != 3:
            continue
        for lvl in (1, 50, 100, 150, 200, 250):
            if lvl >= m["unlock"]:
                continue
            ch = red_chance(m["unlock"] - lvl)
            base = sim.base_time("gather_time", m["rank"], m["slot"]) * (1 + (m["unlock"] - lvl) / BAL["red"]["slow_per_levels"])
            tool = 1 + (min(m["rank"], max(0, (lvl - 1) // 75)) + 1) * BAL["tools"]["step"]
            out.append(f"| {m['name']} ({m['unlock']}) | {lvl} | {ch:.0%} | {fmt_t(base / ch)} | "
                       f"{fmt_t(base / ch / speed_at[lvl] / tool)} |")
    return "\n".join(out)


def ragnaros_report():
    r = BAL["ragnaros"]

    def win(gear, extras, fr_pieces, consumables, tf=False):
        sim = Sim("Normal")
        sim.weapons, sim.thunderfury = {"Axe": gear}, tf
        sim.level["combat"] = 300
        if extras:      # Artisan enchants and a Damage elixir
            sim.enchants = {"Weapon enchant": 3, "Armor enchant": 3}
            sim.buff["Damage elixir"] = (1e12, 3)
        fr_items = [f for f in DATA["fire_resistance_set"] if f.get("fire_resistance")]
        fr_items.sort(key=lambda f: -f["fire_resistance"])
        worn = fr_items[:fr_pieces]
        fr = sum(f["fire_resistance"] for f in worn) + (r["potion_fr"] + r["food_fr"] if consumables else 0)
        sim.armor = {s: gear for s in ARMOR_SLOTS}
        dps, hp = sim.weapon_dps("Tough") * (1 + sim.buff_value("Damage elixir")), sim.max_hp()
        if extras:      # an Artisan Heavy bandage and the best Healing Potion
            hp += BAL["first_aid"]["bandage_hp"][3][1] + BAL["first_aid"]["potion_hp"][3][1]
        chance = (r["max_win"] * min(1, dps / r["dps_need"]) ** 2 * min(1, hp / r["hp_need"])
                  * (r["fr_floor"] + (1 - r["fr_floor"]) * min(1, fr / r["fr_need"]) ** 2))
        tries = 1 / chance if chance > 0 else float("inf")
        cost = rag_try_cost(tries)
        return chance, cost, fr, f"{dps:.0f} / {hp:,.0f}"

    out = ["## Ragnaros", "",
           f"Win chance per attempt (fights last {r['fight_minutes']} min). Weapon: an Axe of that rank (Ragnaros is Tough). "
           "Combat at 300. A full Artisan armor set (without epic armor there's no chance at all). The Fire Resistance gear is worn over it for the fight. "
           "Extras: Artisan Weapon and Armor enchants, an Artisan Damage elixir, and the best Artisan bandage and Healing Potion. The last row swaps the Axe for Thunderfury.", "",
           "| Weapon | Extras | FR pieces | Potion + food | Fire Resistance | DPS / HP | Win chance | Expected time to win |",
           "| --- | --- | --- | --- | --- | --- | --- | --- |"]
    rows = [(extras, pieces, cons, False) for extras in (False, True) for pieces in (0, 4, 7)
            for cons in (False, True) if pieces or not cons] + [(True, 7, True, True)]
    for extras, pieces, cons, tf in rows:
        ch, cost, fr, power = win(3, extras, pieces, cons, tf)
        out.append(f"| {'Thunderfury' if tf else 'Artisan'} | {'yes' if extras else 'no'} | {pieces}/7 | {'yes' if cons else 'no'} | {fr} | "
                   f"{power} | {ch:.0%} | {fmt_t(cost) if ch > 0.001 else 'never'} |")
    return "\n".join(out)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--speed", default="Normal", choices=list(BAL["xp"]["game_speed"]))
    ap.add_argument("--write", action="store_true")
    ap.add_argument("--trinket", action="store_true", help="only the Darkmoon Card report")
    a = ap.parse_args()
    if a.trinket:
        print(trinket_report())
    elif not a.write:
        print(main_report(seed(a.speed), a.speed, seed(a.speed, perfect=True)))
        print()
        print(solo_report(a.speed))
    else:
        parts = ["# SkillUp: balance simulation", "",
                 "Generated by `tools/simulate.py` from `data/balance.json` and `data/game_data.json`.",
                 "Ragnaros counts as beaten once the gear gives a 50%+ win chance (the game's own formula), plus the expected fights.",
                 "Unless a section says otherwise: page always open, each rank item arrives 30 min after it's needed, full item pool,",
                 "potions and food used automatically, no traps, no red gambles, and an engaged player: between check-ins both",
                 "slots keep repeating what they were doing (see PLAYERS in the script for how often each speed's player looks).",
                 "Sections built on `Sim(...)` directly (item pool, traps, offline schedules) use the perfect player to compare options.", "",
                 "## Game speeds", ""]
        for s in BAL["xp"]["game_speed"]:
            parts += [main_report(seed(s), s, seed(s, perfect=True)), "", solo_report(s), ""]
        for fn in (options_report, trinket_report, pool_report, buffs_report, delay_report, schedule_report, traps_report, red_report, ragnaros_report):
            parts += [fn(), ""]
        text = "\n".join(parts)
        (ROOT / "docs" / "BALANCE.md").write_text(text, encoding="utf-8")
        print(text)
