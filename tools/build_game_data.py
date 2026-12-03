"""
Builds data/game_data.json (the one source of game content for the browser game and the
apworld) and docs/DATA.md (a review page with icons), from the spec below.

The spec only holds names and design choices. Item IDs, icons, quality and vendor sell
prices are looked up on Wowhead Classic, so they can't be mistyped. Lookups are cached in
tools/.wowhead_cache/ (gitignored).

Usage:
    python tools/build_game_data.py

Quantities, times, XP and stats are NOT here yet: the balance simulator sets those.
"""
from __future__ import annotations

import json
import pathlib
import re
import time
import urllib.parse
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
CACHE = ROOT / "tools" / ".wowhead_cache"
OUT_JSON = ROOT / "data" / "game_data.json"
OUT_MD = ROOT / "docs" / "DATA.md"
OUT_WORLD = ROOT / "worlds" / "skillup" / "data.json"  # trimmed copy shipped inside the apworld
ICON_URL = "https://wow.zamimg.com/images/wow/icons/large/{}.jpg"
NPC_IMG_URL = "https://wow.zamimg.com/modelviewer/classic/webthumbs/npc/{}/{}.png"

RANKS = ["Apprentice", "Journeyman", "Expert", "Artisan"]
RANK_START = [1, 75, 150, 225]
RANK_CAP = [75, 150, 225, 300]
UNLOCK_OFFSETS = [0, 20, 40, 55]  # the 4 things inside a rank unlock at rank start + these

# ---------------------------------------------------------------------------------------
# Spec
# ---------------------------------------------------------------------------------------

PROFESSIONS = [
    # key, name, kind, title (for "<Rank> <Title>" checks), icon, feeds from
    ("mining", "Mining", "gathering", "Miner", "trade_mining", None),
    ("herbalism", "Herbalism", "gathering", "Herbalist", "trade_herbalism", None),
    ("skinning", "Skinning", "gathering", "Skinner", "inv_misc_pelt_wolf_01", None),
    ("fishing", "Fishing", "gathering", "Fisherman", "trade_fishing", None),
    ("combat", "Combat", "combat", "Fighter", "ability_dualwield", None),
    ("blacksmithing", "Blacksmithing", "crafting", "Blacksmith", "trade_blacksmithing", "mining"),
    ("leatherworking", "Leatherworking", "crafting", "Leatherworker", "trade_leatherworking", "skinning"),
    ("tailoring", "Tailoring", "crafting", "Tailor", "trade_tailoring", "combat"),
    ("engineering", "Engineering", "crafting", "Engineer", "trade_engineering", "mining"),
    ("alchemy", "Alchemy", "crafting", "Alchemist", "trade_alchemy", "herbalism"),
    ("cooking", "Cooking", "crafting", "Cook", "inv_misc_food_15", "fishing"),
    # added later: always at the end, since location and item IDs come from the list position
    ("first_aid", "First Aid", "crafting", "Medic", "spell_holy_sealofsacrifice", "combat"),
    ("enchanting", "Enchanting", "crafting", "Enchanter", "trade_engraving", None),
]

# Gathered materials, 4 per rank in unlock order. Cloth comes from Combat (every creature).
GATHERED = {
    "mining": [
        ["Copper Ore", "Tin Ore", "Rough Stone", "Malachite"],
        ["Iron Ore", "Silver Ore", "Heavy Stone", "Jade"],
        ["Mithril Ore", "Gold Ore", "Solid Stone", "Citrine"],
        ["Thorium Ore", "Truesilver Ore", "Dense Stone", "Star Ruby"],
    ],
    "herbalism": [
        ["Peacebloom", "Silverleaf", "Earthroot", "Mageroyal"],
        ["Briarthorn", "Bruiseweed", "Wild Steelbloom", "Kingsblood"],
        ["Fadeleaf", "Goldthorn", "Khadgar's Whisker", "Purple Lotus"],
        ["Sungrass", "Dreamfoil", "Mountain Silversage", "Black Lotus"],
    ],
    "skinning": [
        ["Ruined Leather Scraps", "Light Leather", "Light Hide", "Thin Kodo Leather"],
        ["Medium Leather", "Medium Hide", "Heavy Leather", "Heavy Hide"],
        ["Thick Leather", "Thick Hide", "Turtle Scale", "Scorpid Scale"],
        ["Rugged Leather", "Rugged Hide", "Devilsaur Leather", "Black Dragonscale"],
    ],
    "fishing": [
        ["Raw Brilliant Smallfish", "Raw Slitherskin Mackerel", "Raw Longjaw Mud Snapper", "Raw Loch Frenzy"],
        ["Raw Bristle Whisker Catfish", "Raw Rainbow Fin Albacore", "Raw Sagefish", "Firefin Snapper"],
        ["Raw Rockscale Cod", "Raw Mithril Head Trout", "Raw Spotted Yellowtail", "Raw Redgill"],
        ["Raw Nightfin Snapper", "Raw Sunscale Salmon", "Raw Whitescale Salmon", "Raw Glossy Mightfish"],
    ],
}
CLOTH = ["Linen Cloth", "Silk Cloth", "Mageweave Cloth", "Runecloth"]
# Enchanting materials, from disenchanting crafted gear of that rank: every piece gives Dust,
# weapons also give an Essence and tools a Shard.
ENCHANTING_MATS = {
    "any": ["Strange Dust", "Soul Dust", "Vision Dust", "Dream Dust"],
    "weapon": ["Lesser Magic Essence", "Lesser Mystic Essence", "Lesser Nether Essence", "Lesser Eternal Essence"],
    "tool": ["Small Glimmering Shard", "Large Glowing Shard", "Large Radiant Shard", "Large Brilliant Shard"],
}

# Combat: 3 mobs + elite boss per zone, unlock order by real level. (npc id, display id)
ZONES = [
    ("Elwynn Forest", [
        ("Kobold Vermin", 6, 10913, "1-2", None, None),
        ("Murloc Forager", 46, 441, "9-10", None, None),
        ("Prowler", 118, 11415, "9-10", None, None),
        ("Hogger", 448, 384, "11", "Elite", "Tough"),
    ]),
    ("Duskwood", [
        ("Skeletal Warrior", 48, 200, "21-22", None, "Armored"),
        ("Rotted One", 948, 137, "25-26", None, None),
        ("Nightbane Dark Runner", 205, 736, "28-29", None, None),
        ("Stitches", 412, 1693, "35", "Elite", "Tough"),
    ]),
    ("Stranglethorn Vale", [
        ("Mistvale Gorilla", 1108, 843, "32-33", None, None),
        ("Shadowmaw Panther", 684, 633, "37-38", None, "Evasive"),
        ("Bloodsail Swashbuckler", 1563, 796, "42-43", None, None),
        ("King Bangalash", 731, 616, "43", "Elite", "Tough"),
    ]),
    ("Un'Goro Crater", [
        ("Ravasaur Runner", 6506, 5290, "49-50", None, None),
        ("Frenzied Pterrordax", 9167, 8412, "52-54", None, "Evasive"),
        ("Thunderstomp Stegodon", 6504, 5289, "54-55", "Elite", "Armored"),
        ("King Mosh", 6584, 5305, "60", "Rare Elite", "Tough"),
    ]),
]
TRAITS = {  # the creature shows only its trait; the weapon's tooltip says what it's strong against
    "Tough": ("Axe", "Huge health."),
    "Armored": ("Mace", "Heavy armor."),
    "Evasive": ("Dagger", "Hard to hit."),
}
RAGNAROS = ("Ragnaros", 11502)

# Crafting recipes per rank, in unlock order. Reagents use material slots of the source
# profession's rank: m1..m4 (unlock order). A recipe only uses materials unlocked no later
# than itself, so recipe 1 is craftable right at rank start. "role" drives the game effect.
# Quantities come from the simulator.
RECIPES = {
    "blacksmithing": {
        # Sword first: the cheap default, good against everything. Specialty weapons get
        # harder to make: Dagger, Mace, then Axe (the boss weapon, needs the gem, unlocks
        # at +55 together with the zone's boss).
        "roles": ["Sword", "Dagger", "Mace", "Axe"],
        "reagents": [["m1"], ["m1", "m2"], ["m1", "m3"], ["m1", "m3", "m4"]],
        "items": [
            ["Copper Shortsword", "Copper Dagger", "Copper Mace", "Copper Axe"],
            ["Hardened Iron Shortsword", "Big Bronze Knife", "Mighty Iron Hammer", "Bronze Axe"],
            ["Wicked Mithril Blade", "Searing Golden Blade", "Runed Mithril Hammer", "Heavy Mithril Axe"],
            ["Blazing Rapier", "Heartseeker", "Masterwork Stormhammer", "Annihilator"],
        ],
    },
    "engineering": {
        "roles": ["Mining tool", "Skinning tool", "Fishing tool", "Herbalism tool"],
        "reagents": [["m1"], ["m1", "m2"], ["m2", "m3"], ["m3", "m4"]],
        "items": [
            ["Mining Pick", "Skinning Knife", "Fishing Pole", "Herbalist's Gloves"],
            ["Arclight Spanner", "Harpy Skinner", "Strong Fishing Pole", "Pruning Knife"],
            ["Goblin Mining Helmet", "Zulian Slicer", "Big Iron Fishing Pole", "Compact Harvest Reaper Kit"],
            ["Thorium Grenade", "Pip's Skinner", "Arcanite Fishing Pole", "Blood Scythe"],
        ],
    },
    "leatherworking": {
        "roles": ["Feet", "Hands", "Legs", "Chest"],
        "reagents": [["m1"], ["m1", "m2"], ["m2", "m3"], ["m2", "m3", "m4"]],
        "items": [
            ["Embossed Leather Boots", "Embossed Leather Gloves", "Embossed Leather Pants", "Embossed Leather Vest"],
            ["Dark Leather Boots", "Dark Leather Gloves", "Dark Leather Pants", "Dark Leather Tunic"],
            ["Nightscape Boots", "Turtle Scale Gloves", "Turtle Scale Leggings", "Turtle Scale Breastplate"],
            ["Black Dragonscale Boots", "Devilsaur Gauntlets", "Devilsaur Leggings", "Black Dragonscale Breastplate"],
        ],
    },
    "tailoring": {
        "roles": ["Back", "Bag", "Shoulder", "Head"],
        "reagents": [["cloth"], ["cloth"], ["cloth"], ["cloth"]],
        "items": [
            ["Linen Cloak", "Linen Bag", "Double-stitched Woolen Shoulders", "Azure Silk Hood"],
            ["Crimson Silk Cloak", "Small Silk Pack", "Crimson Silk Shoulders", "Shadow Hood"],
            ["Cindercloth Cloak", "Mageweave Bag", "Black Mageweave Shoulders", "Black Mageweave Headband"],
            ["Runecloth Cloak", "Runecloth Bag", "Runecloth Shoulders", "Runecloth Headband"],
        ],
        # Classic had no crafted item of the right cloth for these; the closest real one is used.
        "stand_ins": {"Double-stitched Woolen Shoulders", "Azure Silk Hood", "Shadow Hood", "Cindercloth Cloak"},
    },
    "alchemy": {
        # temporary buffs: gathering speed, damage, a chance of an extra craft, and a
        # costly potion that clears trap effects
        "roles": ["Gathering elixir", "Damage elixir", "Crafting elixir", "Cleansing potion"],
        "reagents": [["m1"], ["m1", "m2"], ["m2", "m3"], ["m3", "m4"]],
        "items": [
            ["Swiftness Potion", "Elixir of Lion's Strength", "Elixir of Wisdom", "Minor Magic Resistance Potion"],
            ["Free Action Potion", "Elixir of Ogre's Strength", "Elixir of Greater Intellect", "Elixir of Poison Resistance"],
            ["Elixir of Agility", "Elixir of Giants", "Mageblood Potion", "Restorative Potion"],
            ["Living Action Potion", "Elixir of the Mongoose", "Elixir of the Sages", "Purification Potion"],
        ],
    },
    "cooking": {
        "roles": ["Gathering XP food", "Combat XP food", "Crafting XP food", "Feast"],
        "reagents": [["m1"], ["m2"], ["m3"], ["m4"]],
        "items": [
            ["Brilliant Smallfish", "Slitherskin Mackerel", "Longjaw Mud Snapper", "Loch Frenzy Delight"],
            ["Bristle Whisker Catfish", "Rainbow Fin Albacore", "Smoked Sagefish", "Sagefish Delight"],
            ["Rockscale Cod", "Mithril Head Trout", "Spotted Yellowtail", "Filet of Redgill"],
            ["Nightfin Soup", "Poached Sunscale Salmon", "Baked Salmon", "Cooked Glossy Mightfish"],
        ],
        # Firefin Snapper (Journeyman Fishing) is an Alchemy reagent, so this dish uses
        # Sagefish and Albacore instead of a 4th fish.
        "overrides": {(1, 3): ["Raw Sagefish", "Raw Rainbow Fin Albacore"]},
    },
    "first_aid": {
        # bandages from cloth (Combat), healing potions from herbs (Herbalism)
        "roles": ["Bandage", "Healing", "Heavy bandage", "Healing"],
        "reagents": [["cloth"], ["herbalism:m1"], ["cloth"], ["herbalism:m2", "herbalism:m3"]],
        "items": [
            ["Linen Bandage", "Minor Healing Potion", "Heavy Linen Bandage", "Lesser Healing Potion"],
            ["Silk Bandage", "Healing Potion", "Heavy Silk Bandage", "Greater Healing Potion"],
            ["Mageweave Bandage", "Superior Healing Potion", "Heavy Mageweave Bandage", "Combat Healing Potion"],
            ["Runecloth Bandage", "Major Healing Potion", "Heavy Runecloth Bandage", "Major Rejuvenation Potion"],
        ],
    },
    "enchanting": {
        # slot 0 disenchants spare gear of that rank (no fixed reagents); the enchants are spells
        "roles": ["Disenchant", "Armor enchant", "Weapon enchant", "Tool enchant"],
        "reagents": [[], ["dust"], ["dust", "weapon"], ["dust", "tool"]],
        "items": [
            ["Disenchant Apprentice Gear", "Enchant Chest - Minor Health", "Enchant Weapon - Minor Striking", "Enchant Tools - Minor Proficiency"],
            ["Disenchant Journeyman Gear", "Enchant Chest - Health", "Enchant Weapon - Lesser Striking", "Enchant Tools - Lesser Proficiency"],
            ["Disenchant Expert Gear", "Enchant Chest - Greater Health", "Enchant Weapon - Striking", "Enchant Tools - Proficiency"],
            ["Disenchant Artisan Gear", "Enchant Chest - Major Health", "Enchant Weapon - Superior Striking", "Enchant Tools - Greater Proficiency"],
        ],
        "spells": True,
        # Wowhead gives every enchant the same icon: one per kind reads better
        "icons": {"Armor enchant": "spell_holy_greaterheal", "Weapon enchant": "spell_nature_strength",
                  "Tool enchant": "spell_nature_swiftness"},
    },
}
DISENCHANT_ICON = "inv_enchant_disenchant"

# Fire Resistance set for Ragnaros: real Classic fire resistance gear, worn only for that
# fight (your Artisan armor still gives your health). At most two pieces per profession.
# Not checks. Unlocks with the Artisan rank's last tier (+55) of its profession.
FR_SET = [
    ("engineering", "Head", "Fire Goggles", ["Thorium Ore", "Star Ruby"]),
    ("tailoring", "Shoulder", "Flarecore Mantle", ["Runecloth", "Star Ruby"]),
    ("tailoring", "Back", "Cloak of Fire", ["Runecloth", "Star Ruby"]),
    ("leatherworking", "Chest", "Volcanic Breastplate", ["Rugged Leather", "Black Dragonscale", "Star Ruby"]),
    ("blacksmithing", "Hands", "Dark Iron Gauntlets", ["Thorium Ore", "Truesilver Ore", "Star Ruby"]),
    ("blacksmithing", "Legs", "Dark Iron Leggings", ["Thorium Ore", "Truesilver Ore", "Star Ruby"]),
    ("leatherworking", "Feet", "Corehound Boots", ["Rugged Leather", "Devilsaur Leather", "Star Ruby"]),
    ("alchemy", "Potion", "Greater Fire Protection Potion", ["Dreamfoil", "Firefin Snapper"]),
    ("cooking", "Food", "Dragonbreath Chili", ["Raw Glossy Mightfish", "Sungrass"]),
]

# Fire Resistance per piece, set by hand (Classic values left Cloak of Fire at 6 and the set well over
# what the fight needs): the 7 pieces plus the potion and food just reach the fight's fr_need, so every piece counts.
FR_VALUE = {"Fire Goggles": 15, "Flarecore Mantle": 20, "Cloak of Fire": 14, "Volcanic Breastplate": 18,
            "Dark Iron Gauntlets": 20, "Dark Iron Leggings": 22, "Corehound Boots": 18}

UI_ICONS = {
    "slot_Head": "inventoryslot_head", "slot_Shoulder": "inventoryslot_shoulder",
    "slot_Back": "inventoryslot_chest",  # WoW shows the chest outline for an empty back slot
    "slot_Chest": "inventoryslot_chest", "slot_Hands": "inventoryslot_hands",
    "slot_Legs": "inventoryslot_legs", "slot_Feet": "inventoryslot_feet",
    "slot_MainHand": "inventoryslot_mainhand", "slot_Bag": "inventoryslot_bag",
    "gold": "inv_misc_coin_01", "silver": "inv_misc_coin_03", "copper": "inv_misc_coin_05",
    "res_sickness": "spell_holy_resurrection",
    "ragnaros": "achievement_boss_ragnaros",
}

# ---------------------------------------------------------------------------------------
# Wowhead lookups
# ---------------------------------------------------------------------------------------

def _get(url: str):
    CACHE.mkdir(parents=True, exist_ok=True)
    key = CACHE / (re.sub(r"[^A-Za-z0-9]+", "_", url)[-150:] + ".json")
    if key.exists():
        return json.loads(key.read_text(encoding="utf-8"))
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=30) as r:
        data = json.loads(r.read().decode("utf-8"))
    key.write_text(json.dumps(data), encoding="utf-8")
    time.sleep(0.3)
    return data


def item(name: str) -> dict:
    res = _get("https://www.wowhead.com/classic/search/suggestions-template?q=" + urllib.parse.quote(name))
    exact = [r for r in res.get("results", []) if r.get("type") == 3 and r["name"].lower() == name.lower()]
    if not exact:
        raise SystemExit(f"Not found on Wowhead Classic: {name!r}")
    r = exact[0]
    tip = _get(f"https://nether.wowhead.com/classic/tooltip/item/{r['id']}")["tooltip"]
    copper = 0
    for unit, mult in (("gold", 10000), ("silver", 100), ("copper", 1)):
        m = re.search(rf'money{unit}">(\d+)<', tip)
        copper += int(m.group(1)) * mult if m else 0
    fr = re.search(r"\+?(\d+) Fire Resistance", re.sub("<[^>]+>", " ", tip))
    return {"name": r["name"], "id": r["id"], "icon": r["icon"], "quality": r.get("quality", 1),
            "sell": copper, **({"fire_resistance": int(fr.group(1))} if fr else {})}


def spell(name: str) -> dict:
    """A profession spell (the enchants): name, ID and icon. Spells have no sell price."""
    res = _get("https://www.wowhead.com/classic/search/suggestions-template?q=" + urllib.parse.quote(name))
    exact = [r for r in res.get("results", []) if r.get("type") == 6 and r["name"].lower() == name.lower()]
    if not exact:
        raise SystemExit(f"Spell not found on Wowhead Classic: {name!r}")
    r = min(exact, key=lambda r: r["id"])
    return {"name": r["name"], "id": r["id"], "icon": r["icon"], "quality": 1, "sell": 0, "spell": True}


# combat sounds a creature makes (attacks, aggro, getting hit), as paths under SOUND_URL
SOUND_URL = "https://wow.zamimg.com/sound-ids/classic/enus/"
_SOUND_RE = re.compile(r'sound-ids\\?/classic\\?/enus\\?/(\d+)\\?/(\d+)\\?/([A-Za-z0-9_]+\.(?:ogg|mp3))')


def npc_sounds(npc: int) -> list[str]:
    CACHE.mkdir(parents=True, exist_ok=True)
    key = CACHE / f"npc_sounds_{npc}.json"
    if key.exists():
        return json.loads(key.read_text(encoding="utf-8"))
    req = urllib.request.Request(f"https://www.wowhead.com/classic/npc={npc}", headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=30) as r:
        page = r.read().decode("utf-8", "replace")
    files = sorted({f"{a}/{b}/{f}" for a, b, f in _SOUND_RE.findall(page)
                    if re.search(r"Attack|Aggro|Wound", f) and not re.search(r"Death|Stand|Loop|Slay", f)})
    if files:   # an empty list is likely a rate limit or error page: look again next build
        key.write_text(json.dumps(files), encoding="utf-8")
    time.sleep(0.3)
    return files


# ---------------------------------------------------------------------------------------
# Build
# ---------------------------------------------------------------------------------------

def build() -> dict:
    prof_by_key = {p[0]: p for p in PROFESSIONS}
    data = {
        "ranks": [{"name": n, "start": s, "cap": c} for n, s, c in zip(RANKS, RANK_START, RANK_CAP)],
        "unlock_offsets": UNLOCK_OFFSETS,
        "professions": [
            {"key": k, "name": n, "kind": kind, "title": t, "icon": i, "source": src}
            for k, n, kind, t, i, src in PROFESSIONS
        ],
        "materials": [], "mobs": [], "recipes": [], "fire_resistance_set": [],
        "traits": {k: {"weapon": w, "text": txt} for k, (w, txt) in TRAITS.items()},
        "boss": {"name": RAGNAROS[0], "npc": RAGNAROS[1], "sounds": npc_sounds(RAGNAROS[1])},
        "ui_icons": UI_ICONS,
    }

    def reagent(src, r, m):
        """m1..m4 = the source's materials of this rank; "herbalism:m2" another profession's;
        cloth = the zone's cloth; dust / weapon / tool = enchanting materials of this rank."""
        if m == "cloth":
            return CLOTH[r]
        if m in ("dust", "weapon", "tool"):
            return ENCHANTING_MATS["any" if m == "dust" else m][r]
        prof, _, m = m.rpartition(":")
        return mats_by_rank[prof or src][r][int(m[1]) - 1]

    def unlock(rank, slot):
        return RANK_START[rank] + UNLOCK_OFFSETS[slot] if slot else RANK_START[rank]

    mats_by_rank: dict[str, list[list[str]]] = {}
    for prof, ranks in GATHERED.items():
        mats_by_rank[prof] = ranks
        for r, names in enumerate(ranks):
            for s, n in enumerate(names):
                data["materials"].append({**item(n), "profession": prof, "rank": r, "slot": s,
                                          "unlock": unlock(r, s)})
    mats_by_rank["combat"] = [[c] * 4 for c in CLOTH]
    for r, c in enumerate(CLOTH):
        data["materials"].append({**item(c), "profession": "combat", "rank": r, "slot": None,
                                  "unlock": RANK_START[r], "note": "dropped by every creature"})
    for kind, names in ENCHANTING_MATS.items():
        for r, n in enumerate(names):
            data["materials"].append({**item(n), "profession": "enchanting", "rank": r, "slot": None,
                                      "unlock": RANK_START[r], "from": kind})

    for r, (zone, mobs) in enumerate(ZONES):
        for s, (name, npc, display, level, cls, trait) in enumerate(mobs):
            data["mobs"].append({
                "name": name, "npc": npc, "display": display, "level": int(str(level).split("-")[-1]),   # one level: the top of the range
                "classification": cls or "Normal", "trait": trait, "boss": s == 3,
                "zone": zone, "rank": r, "slot": s, "unlock": unlock(r, s),
                "image": NPC_IMG_URL.format(display % 256, display), "cloth": CLOTH[r],
                "sounds": npc_sounds(npc),
            })

    for prof, spec in RECIPES.items():
        src = prof_by_key[prof][5]
        for r, names in enumerate(spec["items"]):
            for s, n in enumerate(names):
                if (r, s) in spec.get("overrides", {}):
                    reagents = spec["overrides"][(r, s)]
                else:
                    reagents = [reagent(src, r, m) for m in spec["reagents"][s]]
                if spec.get("spells"):
                    role = spec["roles"][s]
                    if role == "Disenchant":
                        e = {"name": n, "id": None, "icon": DISENCHANT_ICON, "quality": 1, "sell": 0}
                    elif role == "Tool enchant":   # ours: Classic has no enchant for every gathering skill
                        e = {"name": n, "id": None, "icon": spec["icons"][role], "quality": 1, "sell": 0, "spell": True}
                    else:
                        e = {**spell(n), "icon": spec["icons"][role]}
                else:
                    e = item(n)
                data["recipes"].append({
                    **e, "profession": prof, "rank": r, "slot": s, "unlock": unlock(r, s),
                    "role": spec["roles"][s], "reagents": reagents,
                    **({"stand_in": True} if n in spec.get("stand_ins", ()) else {}),
                })

    for prof, slot, n, reagents in FR_SET:
        data["fire_resistance_set"].append({**item(n), "profession": prof, "slot": slot,
                                            "unlock": unlock(3, 3), "reagents": reagents,
                                            **({"fire_resistance": FR_VALUE[n]} if n in FR_VALUE else {})})
    return data


def icon(i: str, size: int = 18) -> str:
    return f'<img src="{ICON_URL.format(i)}" width="{size}" height="{size}">'


def link(e: dict) -> str:
    if not e.get("id"):
        return f'{icon(e["icon"])} {e["name"]}'
    kind = "spell" if e.get("spell") else "item"
    return f'{icon(e["icon"])} [{e["name"]}](https://www.wowhead.com/classic/{kind}={e["id"]})'


def write_md(data: dict) -> str:
    out = ["# SkillUp: game data for review", "",
           "Generated by `tools/build_game_data.py` from Wowhead Classic. Every name, ID and icon",
           "below was looked up there. Quantities, times, XP and stats come later from the balance",
           "simulator. Click a name for its Wowhead page.", ""]
    profs = {p["key"]: p for p in data["professions"]}
    hdr = "| | " + " | ".join(f"{n} ({s}-{c})" for n, s, c in zip(RANKS, RANK_START, RANK_CAP)) + " |"
    sep = "| --- " * 5 + "|"

    out += ["## Gathering", "", "Inside a rank, the 4 materials unlock at +0, +20, +40 and +55.", "", hdr, sep]
    for key in GATHERED:
        cells = []
        for r in range(4):
            ms = [m for m in data["materials"] if m["profession"] == key and m["rank"] == r]
            cells.append("<br>".join(f'{link(m)} ({m["unlock"]})' for m in ms))
        out.append(f'| {icon(profs[key]["icon"])} **{profs[key]["name"]}** | ' + " | ".join(cells) + " |")
    cloth = [m for m in data["materials"] if m["profession"] == "combat"]
    out.append(f'| {icon(profs["combat"]["icon"])} **Cloth** (every creature) | '
               + " | ".join(link(c) for c in cloth) + " |")

    out += ["", "## Combat", "", "Bosses are elite: about 3x health, hit harder, better loot.", "",
            "| | " + " | ".join(z for z, _ in ZONES) + " |", sep]
    for s in range(4):
        cells = []
        for r in range(4):
            m = next(m for m in data["mobs"] if m["rank"] == r and m["slot"] == s)
            trait = f' · **{m["trait"]}** → {TRAITS[m["trait"]][0]}' if m["trait"] else ""
            cls = f' ({m["classification"]})' if m["classification"] != "Normal" else ""
            cells.append(f'<img src="{m["image"]}" width="64"><br>[{m["name"]}](https://www.wowhead.com/classic/npc={m["npc"]}) '
                         f'lvl {m["level"]}{cls}{trait}<br>unlocks at {m["unlock"]}')
        out.append(f'| {"Boss" if s == 3 else f"Mob {s + 1}"} | ' + " | ".join(cells) + " |")
    out += ["", "Traits: " + "; ".join(f'**{k}** ({v[1]})' for k, v in TRAITS.items())
            + " Creatures without a trait: any weapon, Sword gets a small bonus against everything."]

    out += ["", "## Crafting", "",
            "Reagents listed in order; amounts come from the simulator. *Stand-in* = Classic had no",
            "crafted item of that cloth for that slot, so the closest real item is used.", ""]
    for key, spec in RECIPES.items():
        p = profs[key]
        out += [f'### {icon(p["icon"])} {p["name"]} (from {profs[p["source"]]["name"] if p["source"] else "disenchanted gear"})', "",
                "| Role | " + " | ".join(RANKS) + " |", sep]
        for s, role in enumerate(spec["roles"]):
            cells = []
            for r in range(4):
                rc = next(x for x in data["recipes"] if x["profession"] == key and x["rank"] == r and x["slot"] == s)
                si = " *(stand-in)*" if rc.get("stand_in") else ""
                cells.append(f'{link(rc)}{si} ({rc["unlock"]})<br><sub>{" + ".join(rc["reagents"])}</sub>')
            out.append(f"| {role} | " + " | ".join(cells) + " |")
        out.append("")

    out += ["## Ragnaros: Fire Resistance set", "",
            "Real Classic fire resistance gear (FR from Wowhead). Unlocks at 280 in its profession.",
            "Not checks. Worn only for that fight; your Artisan armor and weapon still count.", "",
            "| Slot | Item | From | Classic FR | Reagents |", "| --- | --- | --- | --- | --- |"]
    for f in data["fire_resistance_set"]:
        out.append(f'| {f["slot"]} | {link(f)} | {profs[f["profession"]]["name"]} | '
                   f'{f.get("fire_resistance", "")} | {" + ".join(f["reagents"])} |')

    out += ["", "## Interface icons", "", " ".join(f'{icon(v, 32)} `{k}`' for k, v in UI_ICONS.items()), ""]
    return "\n".join(out)


def world_data(d: dict) -> dict:
    """Only what the apworld needs: names, ranks, slots, reagents. No icons or prices."""
    keep = lambda rows, *keys: [{k: r[k] for k in keys if k in r} for r in rows]
    return {
        "ranks": d["ranks"],
        "professions": keep(d["professions"], "key", "name", "kind", "title", "source"),
        "materials": keep(d["materials"], "name", "profession", "rank", "slot", "from"),
        "mobs": keep(d["mobs"], "name", "rank", "slot", "boss"),
        "recipes": keep(d["recipes"], "name", "profession", "rank", "slot", "role", "reagents"),
        "fire_resistance_set": keep(d["fire_resistance_set"], "name", "profession", "reagents"),
    }


if __name__ == "__main__":
    d = build()
    OUT_JSON.parent.mkdir(exist_ok=True)
    OUT_JSON.write_text(json.dumps(d, indent=1, ensure_ascii=False), encoding="utf-8")
    OUT_WORLD.write_text(json.dumps(world_data(d), separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
    OUT_MD.write_text(write_md(d), encoding="utf-8")
    print(f"{len(d['materials'])} materials, {len(d['mobs'])} mobs, {len(d['recipes'])} recipes, "
          f"{len(d['fire_resistance_set'])} fire resistance pieces")
    print(f"Wrote {OUT_JSON.relative_to(ROOT)} and {OUT_MD.relative_to(ROOT)}")
