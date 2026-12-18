"use strict";
// SkillUp: the browser game and its Archipelago client.
// Game content comes from data/game_data.json and every number from data/balance.json (both baked
// in by tools/build_client.py), the same files the balance simulator (tools/simulate.py) uses.

const GAME = "SkillUp";
const SAVE_VERSION = 2;
const ICON = n => `https://wow.zamimg.com/images/wow/icons/large/${n}.jpg`;
const $ = id => document.getElementById(id);
$("favicon").href = LOGO;
document.querySelectorAll("[data-logo]").forEach(img => img.src = LOGO);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
Object.defineProperty(HTMLElement.prototype, "html", { set(v) { if (this._html !== v) { this._html = v; this.innerHTML = v; } } });

// ============================================================================================
// Static data
// ============================================================================================
const RANKS = GD.ranks, RANK_CAPS = RANKS.map(r => r.cap);
const PROFS = GD.professions, P = Object.fromEntries(PROFS.map(p => [p.key, p]));
const GATHER = PROFS.filter(p => p.kind === "gathering").map(p => p.key);
const GROUPS = [["Fighting", "combat"], ["Gathering", "gathering"], ["Crafting", "crafting"]];
const BY_KIND = Object.fromEntries(GROUPS.map(([, kind]) => [kind, PROFS.filter(p => p.kind === kind).sort((a, b) => a.name.localeCompare(b.name))]));
const byKind = kind => BY_KIND[kind].filter(p => inRoom(p.key));
// every recipe (gear, potions, food, bandages, enchants) takes the color of its rank: white, green, blue, purple
for (const r of GD.recipes) r.quality = r.rank + 1;
const TF = BAL.thunderfury;   // the legendary sword, crafted next to the Fire Resistance set
GD.fire_resistance_set.push({ name: TF.name, icon: TF.icon, profession: TF.profession, slot: "Sword", unlock: TF.unlock, reagents: TF.reagents, weapon: true });
for (const f of GD.fire_resistance_set) { f.legendary = true; f.rank = 3; f.quality = 5; }
const BY_NAME = Object.fromEntries([...GD.materials, ...GD.recipes, ...GD.fire_resistance_set].map(e => [e.name, e]));
const TRINKET = BAL.trinket;   // the hidden legendary trinket
BY_NAME[TRINKET.name] = { name: TRINKET.name, icon: TRINKET.icon, quality: 5, legendary: true, role: "Trinket" };
const MOB = Object.fromEntries(GD.mobs.map(m => [m.name, m]));
const ARMOR_SLOTS = ["Head", "Shoulder", "Back", "Chest", "Hands", "Legs", "Feet"];
const WEAPONS = ["Sword", "Dagger", "Mace", "Axe"];
const GOLD_CAP = 2147483647;   // copper: 214,748g 36s 47c, the gold cap from Classic WoW
const TOOL_FOR = { "Mining tool": "mining", "Skinning tool": "skinning", "Fishing tool": "fishing", "Herbalism tool": "herbalism" };
// crafted gear by kind, for disenchanting: weapons give an Essence, tools a Shard, armor more Dust
const gearKind = role => WEAPONS.includes(role) ? "weapon" : TOOL_FOR[role] ? "tool" : ARMOR_SLOTS.includes(role) ? "armor" : null;
const GEAR_KINDS = { armor: "Armor", weapon: "Weapons", tool: "Tools" };
const ENCHANTS = ["Weapon enchant", "Armor enchant", "Tool enchant"];   // fighting first, then gathering, like the potions
const BANDAGES = ["Bandage", "Heavy bandage"];
const POTION_ICON = GD.recipes.find(r => r.role === "Healing").icon;   // the Safe-with-supplies marker
const ENCHANT_MAT = Object.fromEntries(GD.materials.filter(m => m.profession === "enchanting").map(m => [`${m.from}:${m.rank}`, m.name]));
const BUFF_ROLES = Object.keys(BAL.buffs.effects);
// one elixir and one food run at a time; shown fighting first, then gathering, then crafting
const ELIXIRS = ["Damage elixir", "Gathering elixir", "Crafting elixir"], FOODS = ["Combat XP food", "Gathering XP food", "Crafting XP food", "Feast"];
const BUFF_GROUP = Object.fromEntries([...ELIXIRS.map(k => [k, "elixir"]), ...FOODS.map(k => [k, "food"])]);
const CLEANSE = "Cleansing potion";
const title = kind => kind.replace(/\b[a-z]/g, c => c.toUpperCase());   // a kind as a label: "Gathering XP food" -> "Gathering XP Food"
const hasCleanse = () => GD.recipes.some(r => r.role === CLEANSE);   // not in rooms from before First Aid
const SUPPLY_KINDS = [...BUFF_ROLES, "Healing", "Bandage", CLEANSE, "Fire protection", "Fire food"];
const STRONG = { Sword: "Steady against every creature. Cheap to make.",
  ...Object.fromEntries(Object.entries(GD.traits).map(([t, v]) => [v.weapon, `Strong against ${t} creatures, weak against other traits.`])) };
const thingsOf = (k, rank) => P[k].kind === "combat" ? GD.mobs.filter(m => m.rank === rank)
  : P[k].kind === "crafting" ? GD.recipes.filter(r => r.profession === k && r.rank === rank).sort((a, b) => a.slot - b.slot)
  : GD.materials.filter(m => m.profession === k && m.rank === rank && m.slot !== null);
const locationName = (k, name) => `${P[k].name}: ${name}`;
const milestoneName = (k, rank) => `${RANKS[rank].name} ${P[k].title}`;
const slotNum = e => typeof e.slot === "number" ? e.slot : 3;   // legendary recipes use the rank's last slot
// Location IDs, the same as the apworld's (data.py): checks are sent by ID, so a renamed recipe still
// counts in rooms made with an older apworld
const BASE_ID = 47110000;
const LOC_ID = Object.fromEntries(PROFS.flatMap((p, i) => [0, 1, 2, 3].flatMap(r => [
  ...thingsOf(p.key, r).map(e => [locationName(p.key, e.name), BASE_ID + 1000 + i * 100 + r * 10 + e.slot]),
  [milestoneName(p.key, r), BASE_ID + 1000 + i * 100 + r * 10 + 9]])));

// ============================================================================================
// Save state
// ============================================================================================
let S = null;          // the save
let slotData = {};     // from the server
let ranks = {};        // rank items received, per profession
let moltenCore = false;
let received = [];     // every item received, in order (server index)
let roomProfs = null;  // professions this room's apworld has (null: all)
const inRoom = k => !roomProfs || roomProfs.has(k);
let selected = "combat", tab = 0, rtab = "char";
let bagsOpen = false, bagTab = null;   // the Bags button opens your bags in the middle panel

function newSave() {
  const per = v => Object.fromEntries(PROFS.map(p => [p.key, v]));
  return { v: SAVE_VERSION, savedAt: Date.now(), clock: 0, level: per(1), xp: per(0), xpBase: BAL.xp.base, speedLv: per(0), xpLv: per(0),
    gold: 0, stock: {}, bags: 0, crafted: [], firsts: [], weapons: {}, armor: {}, tools: {}, supplies: {}, buffs: {},
    debuffs: {}, rested: 0, gathering: null, gatheringT: 0, crafting: null, craftingT: 0, applied: 0, bagUps: 0, sellBonus: 0,
    clothAcc: 0, unsold: 0, corpseUntil: 0, ambush: 0, ambushing: null, ragnarosWon: false, ragReadyAt: 0, goalSent: false, deaths: 0, deathStreak: 0,
    trinket: false, trinketNew: false, trinketBonus: 0, played: 0, enchants: {}, deKind: {}, pick: {}, paused: {}, wardUntil: 0, cleanseReadyAt: 0, potionSaves: 0, extraCrafts: 0 };
}

// ============================================================================================
// Rules (same formulas as tools/simulate.py)
// ============================================================================================
const cap = k => ranks[k] ? RANK_CAPS[ranks[k] - 1] : 0;
const learned = k => (ranks[k] || 0) > 0;
const xpNeed = L => BAL.xp.base * (1 + L / BAL.xp.per_level);
const speedName = () => ({ long: "Long", normal: "Normal", sync: "Sync" }[slotData.game_speed] || "Normal");
const gameSpeed = () => BAL.xp.game_speed[speedName()];
const baseTime = (kind, rank, slot) => BAL.actions[kind] * BAL.actions.rank_growth ** rank * (1 + BAL.actions.slot_growth * slot);
const bagCap = () => (BAL.storage.by_bags_by_speed[speedName()] ?? BAL.storage.by_bags)[S.bags] + S.bagUps * BAL.pool.useful["Bag Upgrade"].storage;

function colorOf(level, unlock) {
  const gap = level - unlock;
  if (gap < 0) {
    const chance = BAL.red.chances.find(([upto]) => -gap <= upto)[1];
    return { name: "red", mult: 1, chance, slow: 1 + -gap / BAL.red.slow_per_levels };
  }
  for (const [name, [upto, mult]] of Object.entries(BAL.xp.colors)) if (gap < upto) return { name, mult };
  return { name: "grey", mult: 0 };
}
const COLOR_TIP = { red: "Above your skill: low chance, slow", orange: "Full XP", yellow: "75% XP", green: "25% XP", grey: "No XP" };

function active(map, name) { return map[name] && map[name].until > S.clock; }
function buffValue(role) {
  if (!active(S.buffs, role)) return 0;
  return BAL.buffs.effects[role] * (1 + BAL.buffs.rank_scale * S.buffs[role].rank);
}
// an enchant: the best one crafted of each kind, for good
const enchantValue = kind => S.enchants[kind] === undefined ? 0 : BAL.enchanting.effects[kind] * (1 + BAL.enchanting.rank_scale * S.enchants[kind]);
function speed(k) {
  let s = 1 + S.speedLv[k] * BAL.gold.speed_step;
  const tool = S.tools[k];
  if (tool && !active(S.debuffs, "Broken Tool")) s *= 1 + (BY_NAME[tool].rank + 1) * BAL.tools.step;
  if (GATHER.includes(k)) s *= 1 + buffValue("Gathering elixir");
  if (k === "combat" && active(S.debuffs, "Resurrection Sickness")) s *= BAL.traps["Resurrection Sickness"].combat_slow;
  return s;
}

// ---- combat: weapon -> DPS (speed), armor -> HP (survival) ---------------------------------
const C = BAL.combat;
const itemRank = n => BY_NAME[n]?.weapon ? TF.dps_rank : BY_NAME[n]?.rank ?? 0;
// A weapon against a trait (null: none): the right one hits hardest, a Sword is steady, a wrong one is weak.
function weaponMult(w, name, trait) {
  if (BY_NAME[name]?.weapon || (trait && GD.traits[trait].weapon === w)) return C.trait_match;   // Thunderfury: right against everything
  if (w === "Sword") return trait ? 1 : C.sword_bonus;
  return trait ? C.trait_miss : 1;
}
const rawDps = (w, name, trait) => C.weapon_dps * C.rank_growth ** itemRank(name) * weaponMult(w, name, trait);
function weaponDps(trait) {
  const best = Math.max(C.fists_dps, ...Object.entries(S.weapons).map(([w, name]) => rawDps(w, name, trait)));
  return best * (1 + enchantValue("Weapon enchant"));
}
const armorHp = rankList => C.base_hp + rankList.reduce((t, r) => t + C.armor_hp * C.rank_growth ** r, 0);
const wornRanks = () => ARMOR_SLOTS.filter(s => S.armor[s]).map(s => itemRank(S.armor[s]));
const maxHp = () => armorHp(wornRanks()) * (1 + enchantValue("Armor enchant"));
const mobBase = m => baseTime("combat_time", m.rank, m.slot) * (m.boss ? BAL.actions.boss_time_mult : 1);
const needDps = m => C.weapon_dps * C.rank_growth ** m.rank * (1 + C.slot_growth * m.slot) * (m.boss ? C.boss_dps_mult : 1);
function mobDamage(m) {
  const e = m.rank - 1 + m.slot / 3;
  const expected = C.base_hp + 7 * C.armor_hp * C.rank_growth ** e * (e < 0 ? Math.min(1, 1 + e) : 1);
  return C.danger * expected * (m.boss ? C.boss_damage_mult : 1);
}
const deathChance = (m, hp = maxHp()) => clamp((mobDamage(m) / hp - C.death_start) / C.death_span, 0, 1);
const outclassed = m => C.outclassed[colorOf(S.level.combat, m.unlock).name] || 0;   // green/grey creatures die faster
const gearFightTime = m => mobBase(m) * clamp(needDps(m) / (weaponDps(m.trait) * (1 + buffValue("Damage elixir"))), C.ratio_min, C.ratio_max) / (1 + outclassed(m));
const recCache = {};
// The lowest armor Gear Level where you win 95% of fights. Counts partial sets: 3 white pieces and
// 4 empty slots is Gear Level 11. Tiers: empty, white, green, blue, purple. Never changes.
const GEAR_TIERS = [[null, 0], [0, 25], [1, 50], [2, 75], [3, 100]];
function recommended(m) {
  if (m.name in recCache) return recCache[m.name];
  let G = 100;
  search: for (let i = 0; i < GEAR_TIERS.length - 1; i++) for (let k = 0; k <= 7; k++) {
    const [lo, loLv] = GEAR_TIERS[i], [hi, hiLv] = GEAR_TIERS[i + 1];
    const worn = [...Array(7 - k).fill(lo), ...Array(k).fill(hi)].filter(r => r !== null);
    if (deathChance(m, armorHp(worn)) <= .05) { G = Math.round(((7 - k) * loLv + k * hiLv) / 7); break search; }
  }
  return recCache[m.name] = G;
}
const ilvl = n => !n ? 0 : 25 * (BY_NAME[n].rank + 1);
// Your Gear Level comes from your HP (Armor enchant included): the Gear Level of an evenly upgraded set
// with that much HP, on the same ladder recommended() uses, so the two numbers compare like for like.
const GEAR_LADDER = GEAR_TIERS.slice(0, -1).flatMap(([lo, loLv], i) => {
  const [hi, hiLv] = GEAR_TIERS[i + 1];
  return Array.from({ length: 7 }, (_, k) => ({ gl: ((7 - k) * loLv + k * hiLv) / 7,
    hp: armorHp([...Array(7 - k).fill(lo), ...Array(k).fill(hi)].filter(r => r !== null)) }));
}).concat([{ gl: 100, hp: armorHp(Array(7).fill(3)) }]);
function gearLevel() {
  const hp = maxHp(), i = GEAR_LADDER.findIndex(s => s.hp >= hp);
  if (i < 0) return 100;
  if (i === 0) return 0;
  const a = GEAR_LADDER[i - 1], b = GEAR_LADDER[i];
  return Math.round(a.gl + (b.gl - a.gl) * (hp - a.hp) / (b.hp - a.hp));
}

// ---- actions --------------------------------------------------------------------------------
function ambushTarget() { // the first creature you don't always beat with your gear (the last one if you beat them all)
  return GD.mobs.find(m => deathChance(m) > .005) || GD.mobs[GD.mobs.length - 1];
}
function actionOf(slot) { // {kind, entry, time, k} for the gathering/fighting slot ("gathering") or the crafting slot ("crafting")
  if (slot === "gathering" && S.ambushing) {
    const m = MOB[S.ambushing];
    return { kind: "mob", entry: m, k: "combat", time: Math.max(gearFightTime(m) / speed("combat"), BAL.actions.min_action_time), ambush: true };
  }
  const a = S[slot];
  if (!a) return null;
  if (a.kind === "ragnaros") return { kind: "ragnaros", time: ragFate(a).time, k: "combat" };
  if (a.kind === "mob") {
    const m = MOB[a.name], t = Math.max(gearFightTime(m) / speed("combat"), BAL.actions.min_action_time);
    return { kind: "mob", entry: m, k: "combat", time: t };
  }
  const e = BY_NAME[a.name], k = e.profession, gather = slot === "gathering" && !isDe(e);
  let t = Math.max(baseTime(gather ? "gather_time" : "craft_time", e.rank, slotNum(e)) / speed(k), BAL.actions.min_action_time);
  const c = colorOf(S.level[k], e.unlock);
  if (c.name === "red") t *= c.slow;
  return { kind: gather ? "gather" : "craft", entry: e, k, time: t, color: c };
}
// Disenchanting runs in the gathering/fighting slot, so gear can be crafted at the same time
const isDe = e => e?.role === "Disenchant";
const qtyOf = r => r.legendary ? BAL.recipes.fr_qty : Math.ceil(BAL.recipes.reagent_qty * (BAL.recipes.role_qty_mult[r.role] || 1));
// Disenchanting takes one spare piece of gear of its rank, of the kind picked on its row
const deKindOf = r => S.deKind[r.rank] || "armor";
const spareGear = (rank, kind) => GD.recipes.filter(g => g.rank === rank && gearKind(g.role) === kind && (S.stock[g.name] || 0) >= 1);
const missing = r => isDe(r) ? (spareGear(r.rank, deKindOf(r)).length ? undefined : `${RANKS[r.rank].name} ${GEAR_KINDS[deKindOf(r)].toLowerCase()}`)
  : r.reagents.find(n => (S.stock[n] || 0) < qtyOf(r));

const xpFood = (k, gather) => k === "combat" ? "Combat XP food" : gather ? "Gathering XP food" : "Crafting XP food";
const foodXp = (k, gather) => 1 + buffValue(xpFood(k, gather)) + buffValue("Feast");
function addXp(k, amount, gather) {
  if (!learned(k) || S.level[k] >= cap(k)) return;
  amount *= gameSpeed() * (1 + S.xpLv[k] * BAL.gold.xp_step) * foodXp(k, gather);
  if (S.rested > 0) amount *= 2;
  S.xp[k] += amount;
  while (S.level[k] < cap(k) && S.xp[k] >= xpNeed(S.level[k])) {
    S.xp[k] -= xpNeed(S.level[k]);
    levelUp(k);
    skillPoint(k);
  }
  if (S.level[k] >= cap(k)) S.xp[k] = 0;
}
function levelUp(k) {
  S.level[k]++;
  const r = RANK_CAPS.indexOf(S.level[k]);
  if (r >= 0) check(milestoneName(k, r));
}
// Every skill point gained: a tiny chance to find the Darkmoon Card, and once it's worn, a chance
// of one more point (never past the rank's cap; the extra point doesn't roll again).
function skillPoint(k) {
  if (!S.trinket) {
    if (Math.random() < TRINKET.find_chance) {
      S.trinket = true; S.trinketNew = true;
      log(`<span class="pl-me">You</span> found <span class="q5">${esc(TRINKET.name)}</span>, a legendary trinket! It is now equipped.`);
    }
    return;
  }
  if (S.level[k] < cap(k) && Math.random() < TRINKET.bonus_chance) { levelUp(k); S.trinketBonus++; }
}

function baseValue(name) {
  const e = BY_NAME[name];
  if (!e) return 0;
  if (e.profession === "enchanting" && !e.reagents) {   // vendors pay nothing for these: a share of that rank's Sword
    const sword = GD.recipes.find(r => r.role === "Sword" && r.rank === e.rank);
    return Math.max(BAL.gold.min_sell, baseValue(sword.name) * BAL.enchanting.mat_value);
  }
  if (e.reagents) return e.reagents.reduce((t, n) => t + baseValue(n) * qtyOf(e), 0) * BAL.gold.crafted_markup;
  return Math.max(BAL.gold.min_sell, e.sell * BAL.gold.sell_mult);
}
const sellValue = name => baseValue(name) * (1 + S.sellBonus);
// Into the bags, up to the cap; extras sell while you play. Offline, extra materials are lost, while
// crafted items (crafted: true) are sold when you're back, like any craft made offline.
// spare gear (kept to disenchant) has its own small cap per item
const gearCap = () => BAL.enchanting.gear_cap + BAL.enchanting.gear_per_bag * S.bags;   // each Tailoring bag adds a few
const capOf = name => gearKind(BY_NAME[name]?.role) ? gearCap() : bagCap();
function store(name, qty, offline, crafted = false) {
  const kept = Math.min(qty, Math.max(0, capOf(name) - (S.stock[name] || 0)));
  S.stock[name] = (S.stock[name] || 0) + kept;
  if (qty > kept && !offline) S.gold += (qty - kept) * sellValue(name);
  else if (qty > kept && crafted) S.unsold += (qty - kept) * sellValue(name);
}

function finishGathering(offline) {
  const a = actionOf("gathering");
  if (!a) return;
  if (a.kind === "ragnaros") return finishRagnaros(offline);
  if (a.kind === "mob") return finishFight(a.entry, offline, false, takeFate(a.entry));
  if (a.kind === "craft") return finishCraft(a, offline);
  const e = a.entry, k = a.k, base = baseTime("gather_time", e.rank, e.slot);
  if (a.color.name === "red" && Math.random() >= a.color.chance) return;      // failed attempt: only time lost
  addXp(k, base * BAL.actions.xp_per_second * a.color.mult, true);
  const [lo, hi] = BAL.actions.gather_yield;
  store(e.name, (lo + Math.floor(Math.random() * (hi - lo + 1))) * (1 + enchantValue("Tool enchant")), offline);
  first(k, e.name);
}

// How a fight ends (balance.json first_aid). A risky fight (death chance above 0) takes your best
// bandage from the bags as it starts; it heals over the fight, so the fight counts its HP. If you'd
// still die, your best Healing Potion is drunk just before the hit that would kill you (about 60% of
// the way in), and the fight goes on: you may win, or still lose. Stopping a fight gives nothing back.
// It hits about every 1.5 s; `kill` is the hit that would kill you, `t` when you drink.
const drinkAt = time => { const his = Math.max(1, Math.round(time / 1.5)), kill = Math.max(1, Math.round(.6 * his));
  return { kill, t: (kill - .25) * time / his }; };
const healOf = name => { const e = BY_NAME[name];
  return e.role === "Healing" ? BAL.first_aid.potion_hp[e.rank][e.slot === 3 ? 1 : 0] : BAL.first_aid.bandage_hp[e.rank][e.role === "Bandage" ? 0 : 1]; };
const bestOf = names => names.sort((a, b) => healOf(b) - healOf(a))[0];
const bestBandage = () => bestOf([...(S.supplies.Bandage || [])]);
const bestPotion = () => bestOf([...(S.supplies.Healing || [])]);
// your chance to die in a fight with what's in your bags
const fightRisk = m => { const b = bestBandage(), p = bestPotion();
  return deathChance(m, maxHp() + (b ? healOf(b) : 0) + (p ? healOf(p) : 0)); };
function rollFight(m) {
  const roll = Math.random(), hp = maxHp();
  if (deathChance(m, hp) <= 0) return { dies: false };
  const bandage = bestBandage(), heal = bandage ? healOf(bandage) : 0;
  if (roll >= deathChance(m, hp + heal)) return { dies: false, bandage };
  const potion = bestPotion();
  return { dies: !potion || roll < deathChance(m, hp + heal + healOf(potion)), bandage, potion };
}
function fateFor(m) { // this fight's outcome, rolled once when it starts: the bandage is used then
  if (S.fightFate?.mob !== m.name) {
    S.fightFate = { ...rollFight(m), mob: m.name, paid: true };
    if (S.fightFate.bandage) useSupply("Bandage", S.fightFate.bandage);
  }
  return S.fightFate;
}
// takes that one out of a supply kind; false if it's not there
const useSupply = (kind, name) => { const list = S.supplies[kind] || [], i = list.indexOf(name);
  if (i >= 0) list.splice(i, 1); return i >= 0; };
function takeFate(m) { const f = fateFor(m); S.fightFate = null; return f; }
// the Healing Potion this fight counts on, drunk now; if it's gone (sold meanwhile), the fight is lost
function drinkPotion(fate) {
  if (!fate.potion || fate.drank) return;
  fate.drank = true;
  if (!(fate.potion === true ? takeSupply("Healing") : useSupply("Healing", fate.potion))) fate.dies = true;   // older saves: potion: true
}
// What the bars show at time t of a fight lasting `time`: you hit about once a second, it hits back
// about every 1.5 s. Losing: you reach 0 while it keeps about 40%. Winning: it reaches 0, you keep some.
// With a Healing Potion you drink it just before the killing blow, and the fight goes on.
function fightBars(m, time, t, fate = {}) {
  const foeMax = Math.round(needDps(m) * mobBase(m)), youMax = Math.round(maxHp()), dies = !!fate.dies;
  const mine = Math.max(2, Math.round(time)), his = Math.max(1, Math.round(time / 1.5));
  const myHits = Math.min(mine, Math.floor(t / (time / mine) + 1e-9)), hisHits = Math.min(his, Math.floor(t / (time / his) + 1e-9));
  const foe = Math.round(foeMax * (1 - (dies ? .6 : 1) * myHits / mine)), f = hisHits / his;
  const left = Math.max(1, youMax + fateHeal(fate) - mobDamage(m));   // what a win leaves you
  let you;
  if (!fate.potion) you = youMax - (dies ? youMax : Math.min(youMax * .9, Math.max(0, mobDamage(m) - fateHeal(fate)))) * f;
  else {   // each hit takes you closer to 0; the potion goes down just before the one that would kill you
    const { kill, t: drink } = drinkAt(time), hit = youMax / kill;
    if (t < drink) you = youMax - hit * Math.min(hisHits, kill - 1);
    else { const back = Math.min(youMax, hit + (typeof fate.potion === "string" ? healOf(fate.potion) : youMax * .5)),
        end = dies ? 0 : Math.min(back, left);
      you = back - (back - end) * clamp((hisHits - kill + 1) / (his - kill + 1), 0, 1); } }
  return { foe, foeMax, you: Math.max(dies ? 0 : 1, Math.round(you)), youMax };
}
const fateHeal = f => [f.bandage, f.potion].reduce((t, n) => t + (typeof n === "string" ? healOf(n) : 0), 0);
function finishFight(m, offline, forced = false, fate = takeFate(m)) {
  if (fate.bandage && !fate.paid) useSupply("Bandage", fate.bandage);   // older saves: used at the end
  drinkPotion(fate);
  if (fate.potion && !fate.dies) S.potionSaves++;
  if (fate.dies) {
    die(`was defeated by ${m.name}`, offline);
    if (!forced && ++S.deathStreak >= 3) easierMob(m, offline);
    return;
  }
  if (!forced) S.deathStreak = 0;
  addXp("combat", mobBase(m) * BAL.actions.xp_per_second * colorOf(S.level.combat, m.unlock).mult, true);
  S.clothAcc += C.cloth_per_kill;
  const cloth = Math.floor(S.clothAcc);
  if (cloth) { S.clothAcc -= cloth; store(m.cloth, cloth, offline); }
  S.gold += C.gold_per_kill * C.rank_growth ** m.rank;
  if (!forced) first("combat", m.name);
}
function easierMob(m, offline) { // after 3 deaths in a row, step down to the next creature you can fight
  S.deathStreak = 0;
  const easier = GD.mobs.filter(x => x.unlock < m.unlock && S.level.combat >= x.unlock && ranks.combat > x.rank)
    .sort((a, b) => b.unlock - a.unlock)[0];
  S.gathering = easier ? { kind: "mob", name: easier.name } : null;
  if (!offline) toast(easier ? `Died 3 times in a row. Switched to ${easier.name}.` : "Died 3 times in a row. Stopped fighting.");
}
// A death: corpse run, then Resurrection Sickness. Offline deaths make no sound; neither offline deaths
// nor ones that came from DeathLink are sent to DeathLink.
function die(cause, offline = false, fromLink = false) {
  S.deaths++;
  S.corpseUntil = S.clock + C.corpse_run;
  S.debuffs["Resurrection Sickness"] = { until: S.clock + C.corpse_run + BAL.traps["Resurrection Sickness"].minutes * 60 };
  S.gatheringT = 0;
  if (offline) return;
  if (started) queueSfx("death");
  if (!fromLink) sendDeathLink(cause);
}

function finishCraft(a, offline) {
  if (!a) return;
  const r = a.entry;
  if (missing(r)) return;                                                    // waits for materials
  if (a.color.name === "red" && Math.random() >= a.color.chance) return;     // failed: materials kept
  for (const n of r.reagents) S.stock[n] -= qtyOf(r);
  // the Crafting elixir: a chance to make one more for free, skill included (not disenchanting or the Ragnaros pieces)
  const extra = !r.legendary && !isDe(r) && Math.random() < buffValue("Crafting elixir");
  if (extra) S.extraCrafts++;
  for (let i = 0; i < (extra ? 2 : 1); i++) {
    if (!r.legendary) addXp(a.k, baseTime("craft_time", r.rank, r.slot) * BAL.actions.xp_per_second
      * (BAL.recipes.role_xp_mult[r.role] || 1) * a.color.mult, false);
    if (isDe(r)) disenchant(r.rank, deKindOf(r), offline); else keepOrSell(r, offline);
  }
  if (!r.legendary) first(a.k, r.name);
}
// breaks the spare piece you have most of: Dust, plus an Essence (weapon), a Shard (tool) or more Dust (armor)
function disenchant(rank, kind, offline) {
  const g = spareGear(rank, kind).sort((a, b) => S.stock[b.name] - S.stock[a.name])[0];
  S.stock[g.name]--;
  store(ENCHANT_MAT[`any:${rank}`], kind === "armor" ? 2 : 1, offline);
  if (kind !== "armor") store(ENCHANT_MAT[`${kind}:${rank}`], 1, offline);
}
// supplies of one kind: Healing Potions come two per rank, the +55 one stronger
const tier = name => BY_NAME[name].rank * 10 + slotNum(BY_NAME[name]);
function keepOrSell(r, offline) { // a crafted item is equipped, kept (supply, bags, enchant), or sold
  const firstTime = !S.crafted.includes(r.name);
  if (firstTime) S.crafted.push(r.name);
  const role = r.role || r.slot;
  // with Enchanting, gear you don't wear goes to the bags (to disenchant), and so does what an upgrade replaces
  const spare = name => name && !BY_NAME[name].legendary && learned("enchanting") ? store(name, 1, offline, true) : name && sellItem(name, offline);
  const wear = (map, key, better) => { if (map[key] && !better(r.name, map[key])) return false; const old = map[key]; map[key] = r.name; if (old) spare(old); return true; };
  if (WEAPONS.includes(role) && wear(S.weapons, role, (a, b) => itemRank(a) > itemRank(b))) return;
  if (r.legendary && !r.weapon && ARMOR_SLOTS.includes(role)) {   // Fire Resistance gear: made once, kept for Ragnaros
    if (S.crafting?.name === r.name) { S.crafting = null; S.craftingT = 0; }
    if (!firstTime) sellItem(r.name, offline);
    return;
  }
  if (ARMOR_SLOTS.includes(role) && wear(S.armor, role, (a, b) => ilvl(a) > ilvl(b))) return;
  if (TOOL_FOR[role] && wear(S.tools, TOOL_FOR[role], (a, b) => BY_NAME[a].rank > BY_NAME[b].rank)) return;
  if (gearKind(role) && !r.legendary) return void spare(r.name);
  if (role === "Bag" && firstTime) return void S.bags++;
  if (ENCHANTS.includes(role)) {   // enchanting someone else's gear when yours already has it: sold
    if ((S.enchants[role] ?? -1) < r.rank) return void (S.enchants[role] = r.rank);
    return sellItem(r.name, offline);
  }
  const kind = BANDAGES.includes(role) ? "Bandage" : r.legendary ? (r.slot === "Potion" ? "Fire protection" : r.slot === "Food" ? "Fire food" : null) : role;
  if (kind && SUPPLY_KINDS.includes(kind)) {
    // only your best rank of each kind is kept: anything lower is sold
    const list = S.supplies[kind] ||= [];
    const best = Math.max(-1, ...list.map(tier));
    if (tier(r.name) > best) { list.forEach(n => sellItem(n, offline)); list.length = 0; }
    if (tier(r.name) >= best && list.length < BAL.buffs.keep) return void list.push(r.name);
  }
  sellItem(r.name, offline);
}
function sellItem(name, offline) {
  if (offline) S.unsold += sellValue(name); else S.gold += sellValue(name);
}
function takeSupply(kind) {
  const list = S.supplies[kind] || [];
  list.sort((a, b) => tier(b) - tier(a));
  return list.shift();
}
// One elixir and one food run at a time: the kind you picked keeps going from your bags, best first,
// until that kind runs out. Nothing picked yet: the first kind you have is picked for you.
// A higher rank takes over as soon as it's in the bags, for the running kind and the paused ones alike.
function refreshBuffs() {
  for (const [k, p] of Object.entries(S.paused))
    if ((S.supplies[k] || []).some(n => BY_NAME[n].rank > p.rank)) delete S.paused[k];
  for (const [group, kinds] of [["elixir", ELIXIRS], ["food", FOODS]]) {
    if (!kinds.includes(S.pick[group])) S.pick[group] = kinds.find(k => (S.supplies[k] || []).length) || null;
    const role = S.pick[group], list = role ? S.supplies[role] || [] : [];
    if (!list.length) continue;
    if (active(S.buffs, role) && Math.max(...list.map(n => BY_NAME[n].rank)) <= S.buffs[role].rank) continue;
    const name = takeSupply(role);
    S.buffs[role] = { until: S.clock + BAL.buffs.minutes * 60, rank: BY_NAME[name].rank, name };
  }
}
// Switching pauses the one running: switch back and it picks up with the time it had left
function pickBuff(kind) {
  const group = BUFF_GROUP[kind], was = S.pick[group];
  if (was === kind) return;
  if (active(S.buffs, was)) S.paused[was] = { ...S.buffs[was], left: S.buffs[was].until - S.clock };
  for (const k of group === "elixir" ? ELIXIRS : FOODS) delete S.buffs[k];
  const back = S.paused[kind];
  if (back) { S.buffs[kind] = { until: S.clock + back.left, rank: back.rank, name: back.name }; delete S.paused[kind]; }
  S.pick[group] = kind;
  refreshBuffs();
}
// Cleansing potion: ends every trap effect and Resurrection Sickness, calls off a coming ambush,
// then wards off new trap effects for a while (higher ranks: longer). Then a cooldown (higher ranks: shorter)
function cleanse() {
  if (cleanseWait() > 0) return;
  const name = takeSupply(CLEANSE);
  if (!name) return;
  S.cleanseReadyAt = S.clock + BAL.buffs.cleansing_cooldown[BY_NAME[name].rank] * 60;
  S.debuffs = {};
  if (!S.ambushing) S.ambush = 0;
  S.wardUntil = Math.max(S.wardUntil, S.clock + BAL.buffs.cleansing_ward[BY_NAME[name].rank] * 60);   // never shortens a ward you have
  toast(`${name}: you feel clean${BAL.buffs.cleansing_ward[BY_NAME[name].rank] ? `, and warded for ${BAL.buffs.cleansing_ward[BY_NAME[name].rank]} min` : ""}.`);
}
const warded = () => S.wardUntil > S.clock;
const cleanseWait = () => Math.max(0, S.cleanseReadyAt - S.clock);

// ---- Ragnaros --------------------------------------------------------------------------------
const FR_PIECES = GD.fire_resistance_set.filter(f => ARMOR_SLOTS.includes(f.slot));
const frOutfit = () => FR_PIECES.filter(f => S.crafted.includes(f.name));
// the set's potion and food, kept like other supplies and used up by each attempt
const FR_SUPPLIES = [["Fire protection", "Potion"], ["Fire food", "Food"]].map(([kind, slot]) => [kind, GD.fire_resistance_set.find(f => f.slot === slot)]);
// Combat skill against Ragnaros: half the chance up to 225, then each point toward 300 counts more
const combatFactor = () => { const r = BAL.ragnaros; return r.combat_floor + (1 - r.combat_floor) * clamp((S.level.combat - r.combat_from) / (300 - r.combat_from), 0, 1) ** 2; };
function ragnarosOdds() {
  const r = BAL.ragnaros, worn = ARMOR_SLOTS.map(s => S.armor[s]).filter(Boolean);
  let fr = frOutfit().reduce((t, f) => t + (f.fire_resistance || 0), 0);
  if ((S.supplies["Fire protection"] || []).length) fr += r.potion_fr;
  if ((S.supplies["Fire food"] || []).length) fr += r.food_fr;
  const bandage = bestBandage(), potion = bestPotion();   // both used up by each attempt
  const dps = weaponDps("Tough") * (1 + buffValue("Damage elixir")), hp = maxHp() + (bandage ? healOf(bandage) : 0) + (potion ? healOf(potion) : 0);
  const epic = worn.some(n => BY_NAME[n].quality >= 4);   // no chance at all without epic (Artisan) gear
  const win = !epic ? 0 : r.max_win * Math.min(1, dps / r.dps_need) ** 2 * Math.min(1, hp / r.hp_need)
    * (r.fr_floor + (1 - r.fr_floor) * Math.min(1, fr / r.fr_need) ** 2) * combatFactor();
  return { win, fr, dps, hp, bandage, potion };
}
// The outcome is rolled when the fight starts, so the bars show what really happens. A win takes the
// whole fight; a loss comes sooner the weaker you are (a few seconds when you have no chance at all).
function ragFate(f) {
  if (f.dies === undefined) {
    const { win } = ragnarosOdds(), full = BAL.ragnaros.fight_minutes * 60;
    f.dies = Math.random() >= win;
    f.time = f.dies ? Math.max(3, full * (win / BAL.ragnaros.max_win) * (0.6 + 0.4 * Math.random())) : full;
  }
  return f;
}
function ragBars(t) { // Ragnaros's health and yours at time t of the fight
  const f = ragFate(S.gathering), o = ragnarosOdds(), full = BAL.ragnaros.fight_minutes * 60;
  const foeMax = BAL.ragnaros.dps_need * full, youMax = Math.round(o.hp);
  const hits = Math.max(1, Math.round(f.time / 1.5)), taken = Math.min(hits, Math.floor(t / (f.time / hits) + 1e-9)) / hits;
  const foe = f.dies ? 1 - Math.min(1, o.dps / BAL.ragnaros.dps_need) * t / full : 1 - t / f.time;
  const you = f.dies ? 1 - taken : 1 - (0.9 - 0.75 * o.win / BAL.ragnaros.max_win) * taken;
  return { foe: Math.round(foeMax * clamp(foe, 0, 1)), foeMax, you: Math.max(f.dies ? 0 : 1, Math.round(youMax * you)), youMax };
}
function finishRagnaros(offline) {
  const won = !ragFate(S.gathering).dies;
  takeSupply("Fire protection"); takeSupply("Fire food");
  const { bandage, potion } = ragnarosOdds();
  if (bandage) useSupply("Bandage", bandage);
  if (potion) useSupply("Healing", potion);
  S.gathering = null;
  if (won) { S.ragnarosWon = true; toast("Ragnaros is defeated!"); checkGoal(); }
  else { die("was defeated by Ragnaros", offline); toast("Ragnaros won this time. Try again when you're ready."); }
}

// ---- time ------------------------------------------------------------------------------------
// Moves the game forward by dt seconds. Offline (page closed): both slots only repeat what they
// were doing, nothing sells, and the Shop isn't used.
function advance(dt, offline) {
  let guard = 0;
  while (dt > 1e-6 && guard++ < 2e6) {
    refreshBuffs();
    const deWait = !S.ambushing && S.gathering?.kind === "craft" && missing(BY_NAME[S.gathering.name]);
    if (S.ambush > 0 && !S.ambushing && (!S.gathering || deWait) && learned("combat")) startAmbush(offline);   // nothing running (or waiting for gear): it hits now
    const fa = S.clock < S.corpseUntil ? null : actionOf("gathering"), wa = actionOf("crafting");
    const craftStuck = wa && missing(wa.entry), gatherStuck = fa?.kind === "craft" && missing(fa.entry);
    const fate = fa?.kind === "mob" && fateFor(fa.entry);   // a fight's bandage is used as it starts
    const drinkIn = fate?.potion && !fate.drank ? Math.max(0, drinkAt(fa.time).t - S.gatheringT) : Infinity;
    const tf = fa && !gatherStuck ? Math.min(Math.max(0, fa.time - S.gatheringT), drinkIn) : Infinity;
    const tw = wa && !craftStuck ? Math.max(0, wa.time - S.craftingT) : Infinity;
    const corpse = S.clock < S.corpseUntil ? S.corpseUntil - S.clock : Infinity;
    const step = Math.min(dt, tf, tw, corpse, 60);
    S.clock += step; dt -= step;
    if (fa && !gatherStuck) S.gatheringT += step;
    if (wa && !craftStuck) S.craftingT += step;
    S.rested = Math.max(0, S.rested - step);   // a timer: runs out whether or not anything is running
    if (fate?.potion && S.gatheringT >= drinkAt(fa.time).t - 1e-9) drinkPotion(fate);   // the killing blow is next: the Healing Potion
    if (fa && !gatherStuck && S.gatheringT >= fa.time - 1e-9) {
      S.gatheringT = 0;
      if (fa.ambush) {
        S.ambushing = null; S.ambush--;
        const deaths = S.deaths, ended = takeFate(fa.entry);
        finishFight(fa.entry, offline, true, ended);
        if (!offline && ambushView) { ambushView.result = S.deaths > deaths ? "lost" : "won"; ambushView.fate = ended; renderAmbush();
          setTimeout(() => { if (ambushView?.result) { ambushView = null; renderAmbush(); } }, 6000); }
      }
      else finishGathering(offline);
      if (S.ambush > 0 && !S.ambushing && learned("combat") && S.clock >= S.corpseUntil) startAmbush(offline);   // after the current action
    }
    if (wa && !craftStuck && S.craftingT >= wa.time - 1e-9) { S.craftingT = 0; finishCraft(wa, offline); }
  }
}
function startAmbush(offline) {
  S.ambushing = ambushTarget().name; S.gatheringT = 0;
  fateFor(MOB[S.ambushing]);   // decided up front, so the fight on screen shows what really happens
  if (!offline) { ambushView = { name: S.ambushing, result: null, hidden: false }; renderAmbush(); }
}
// Returns what the Welcome Back card needs, or null when the page wasn't closed long enough for one
function catchUpOffline() {
  const away = Math.max(0, (Date.now() - S.savedAt) / 1000);
  const before = { level: { ...S.level }, gold: S.gold + S.unsold, deaths: S.deaths, firsts: S.firsts.length };
  catchUp(away);
  return away >= 300 ? { away, before, rested: S.rested } : null;
}
function catchUp(away) { // offline rules: page closed, or the tab slept for a long time
  if (away < 5) return;
  const cap = BAL.offline.cap_hours * 3600;
  advance(Math.min(away, cap), true);
  S.rested = Math.max(0, S.rested - Math.max(0, away - cap));   // Rested keeps running out past the cap
  S.gold += S.unsold; S.unsold = 0;
}
// Rested XP found while away waits here and starts when you come back
let restedHeld = 0;
function addRested(sec) {
  const before = S.rested;
  S.rested = Math.min(S.rested + sec, BAL.pool.filler["Rested XP"].cap_min * 60);
  return S.rested - before;
}

// ---- checks and goal ------------------------------------------------------------------------
function first(k, name) {
  if (!S.firsts.includes(name)) S.firsts.push(name);
  check(locationName(k, name));
}
const pendingChecks = new Set();
function check(locName) { pendingChecks.add(locName); }
function flushChecks() {
  if (solo) return soloChecks();
  if (!ws || ws.readyState !== 1 || !haveData) return;
  const ids = [...pendingChecks].map(n => LOC_ID[n]).filter(id => roomLocs.has(id) && !checked.has(id));
  pendingChecks.clear();
  if (ids.length) { send([{ cmd: "LocationChecks", locations: ids }]); ids.forEach(i => checked.add(i)); if (started) sfx("quest"); }
}
function resendAllChecks() {
  for (const k of Object.keys(P)) {
    for (let r = 0; r < 4; r++) if (S.level[k] >= RANK_CAPS[r]) check(milestoneName(k, r));
    for (let r = 0; r < 4; r++) for (const e of thingsOf(k, r)) if (S.firsts.includes(e.name)) check(locationName(k, e.name));
  }
}
const masteredCount = () => PROFS.filter(p => S.level[p.key] >= 300).length;
function goalDone() {
  const g = slotData.goal || "ragnaros", need = slotData.professions_to_master || 6;
  const rag = S.ragnarosWon, mas = masteredCount() >= need;
  return g === "ragnaros" ? rag : g === "master_professions" ? mas : rag && mas;
}
function checkGoal(resend = false) {
  if (solo && !S.goalSent && goalDone()) { S.goalSent = true; dirty = true; toast("Goal complete!"); queueSfx("victory"); log(`<span class="pl-me">You</span> completed your goal!`); }
  if ((S.goalSent && !resend) || !goalDone() || !ws || ws.readyState !== 1) return;
  send([{ cmd: "StatusUpdate", status: 30 }]);
  if (!S.goalSent) { toast("Goal complete!"); queueSfx("victory"); }
  S.goalSent = true;
}

// ---- items from the multiworld --------------------------------------------------------------
function applyItems(quiet = false) { // quiet: loading a save, so items that came in while you were away don't pop up
  ranks = Object.fromEntries(PROFS.map(p => [p.key, 0]));
  moltenCore = false;
  for (const it of received) {
    const name = it.name ?? itemIdToName[it.item];
    const prof = PROFS.find(p => name === `Progressive ${p.name}`);
    if (prof) ranks[prof.key] = Math.min(4, ranks[prof.key] + 1);
    if (name === "Molten Core") moltenCore = true;
  }
  if (!S) return;
  let levelUpSnd = false, deathSnd = false, otherSnd = false;   // one sound of each for a whole batch (a release can send dozens at once)
  for (; S.applied < received.length; S.applied++) {
    const it = received[S.applied], name = it.name ?? itemIdToName[it.item];
    const effect = oneShot(name);
    if (started && !quiet) {
      receivedPopup(it, name, effect);
      if (name && itemKind(name) === "prog") levelUpSnd = true;
      else if (name === "Resurrection Sickness") deathSnd = true;
      else otherSnd = true;
    }
  }
  if (levelUpSnd) sfx("levelup");
  if (deathSnd) levelUpSnd ? queueSfx("death") : sfx("death");
  if (otherSnd && !levelUpSnd && !deathSnd) sfx("whisper");   // anything else: a whisper, unless a bigger sound already plays
  if (!learned(selected)) selected = PROFS.find(p => learned(p.key))?.key || selected;
}
// Applies one item and returns what it did, in plain words (HTML), for its popup. "" = nothing to say.
function oneShot(name) {
  const open = PROFS.map(p => p.key).filter(k => learned(k) && S.level[k] < 300);
  const lowest = list => list.sort((a, b) => S.level[a] - S.level[b])[0];
  const pctOf = v => `${Math.round(v * 100)}%`;
  const prof = PROFS.find(p => name === `Progressive ${p.name}`);
  if (prof) return ranks[prof.key] ? `${esc(prof.name)} can now reach ${cap(prof.key)}` : "";
  if (TRAPS.includes(name) && warded()) return "Warded off by your Cleansing potion";
  switch (name) {
    case "Molten Core": return "Ragnaros can now be fought";
    case "Speed Upgrade": case "XP Upgrade": {
      const speedUp = name === "Speed Upgrade", lv = speedUp ? S.speedLv : S.xpLv, step = speedUp ? BAL.gold.speed_step : BAL.gold.xp_step;
      const k = open.filter(k => lv[k] < BAL.gold.steps).sort((a, b) => lv[a] - lv[b] || S.level[a] - S.level[b])[0];
      if (!k) return "Every profession already has the most";
      lv[k]++;
      return `${esc(P[k].name)} ${speedUp ? "speed" : "XP"} +${pctOf(step)} (now +${pctOf(lv[k] * step)})`;
    }
    case "Bag Upgrade": S.bagUps++; return `Bags now hold ${bagCap()} of each material`;
    case "Better Prices": case "Better Sell Value": S.sellBonus += BAL.pool.useful["Better Sell Value"].sell;
      return `Everything you sell is worth +${pctOf(BAL.pool.useful["Better Sell Value"].sell)} (now +${pctOf(S.sellBonus)})`;
    case "Coin Pouch": {
      const top = Math.max(...PROFS.map(p => Math.floor((S.level[p.key] - 1) / 75)));
      const amount = BAL.pool.filler["Coin pouch"].gold * C.rank_growth ** top;
      S.gold += amount;
      return `+<span class="coins">${coins(amount, true)}</span>`;
    }
    case "Rested XP": {
      const sec = BAL.pool.filler["Rested XP"].rested_min * 60;
      if (!started) { restedHeld += sec; return ""; }   // found while away: starts when you come back
      const added = Math.round(addRested(sec) / 60);
      return added ? `+${added} min of double XP (now ${Math.round(S.rested / 60)} min)` : "Rested is already full";
    }
    case "Tome of Experience": {
      const k = lowest(open);
      if (!k) return "Nothing left to train";
      const before = S.level[k];
      for (let i = 0; i < BAL.pool.filler["Tome of experience"].levels; i++) addXp(k, xpNeed(S.level[k]) / gameSpeed(), true);
      const gained = S.level[k] - before;
      return gained ? `${esc(P[k].name)} +${gained} (now ${S.level[k]})` : `XP for ${esc(P[k].name)} (at its cap of ${cap(k)})`;
    }
    case "Resurrection Sickness": case "Broken Tool": {
      S.debuffs[name] = { until: S.clock + BAL.traps[name].minutes * 60 };
      return `${BAL.traps[name].minutes} min: ${esc(DEBUFFS.find(d => d[0] === name)[2])}`;
    }
    case "Repair Bill": {
      const lost = S.gold * BAL.traps["Repair Bill"].gold_percent / 100;
      S.gold -= lost;
      return `-<span class="coins">${coins(lost, true)}</span> (${BAL.traps["Repair Bill"].gold_percent}% of your gold)`;
    }
    case "Murloc Ambush":
      if (!learned("combat")) return "No effect: you can't fight yet";
      S.ambush += BAL.traps["Murloc Ambush"].fights; return "A murloc is coming for you";
  }
  return "";
}

// ---- solo play: no server, the game places and hands out its own items ---------------------------
// Same pool and the same logic as the apworld (worlds/skillup/__init__.py and Rules.py), so a solo
// game plays like a one-player seed. One solo save per browser, kept apart from every room's save.
let solo = false;
const SOLO_KEY = "skillup:solo";
const SOLO_CONN = { solo: true, seed: "solo", team: 0, slot: 0, slotName: "Solo", server: "this browser", players: { 0: "You" } };
const PAIRS = { mining: "blacksmithing", herbalism: "alchemy", skinning: "leatherworking", fishing: "cooking" };
const USEFUL = Object.fromEntries(Object.entries(BAL.pool.useful).map(([n, v]) => [n, v.count]));
const FILLER = { "Coin Pouch": BAL.pool.filler["Coin pouch"].count, "Rested XP": BAL.pool.filler["Rested XP"].count,
  "Tome of Experience": BAL.pool.filler["Tome of experience"].count };
const TRAPS = ["Resurrection Sickness", "Repair Bill", "Broken Tool", "Murloc Ambush"];
const itemKind = n => n.startsWith("Progressive ") || n === "Molten Core" ? "prog" : n in USEFUL ? "use" : TRAPS.includes(n) ? "trap" : "fill";
// every check: 16 firsts and 4 rank milestones per profession
const LOCATIONS = PROFS.flatMap(p => [0, 1, 2, 3].flatMap(r => [
  ...thingsOf(p.key, r).map(e => ({ name: locationName(p.key, e.name), k: p.key, rank: r, slot: e.slot, boss: !!e.boss })),
  { name: milestoneName(p.key, r), k: p.key, rank: r, milestone: true }]));
const RECIPE_AT = Object.fromEntries(GD.recipes.map(r => [`${r.profession}:${r.rank}:${r.slot}`, r]));
// Before First Aid, Alchemy made, per rank: the Healing Potion, the Damage elixir, the Gathering elixir
// and the Crafting elixir, and had no Cleansing potion. Those rooms (and solo games) get that layout
// back, each recipe at its old slot, so every check keeps its name and ID. Runs whenever a room's (or
// solo game's) professions are known, starting from the current layout each time: a later game in the
// same tab doesn't keep an older room's layout.
const PRISTINE = { recipes: [...GD.recipes], at: { ...RECIPE_AT }, loc: { ...LOC_ID },
  fields: GD.recipes.map(r => [r, { profession: r.profession, slot: r.slot, unlock: r.unlock, reagents: r.reagents }]) };
function setRoomProfs(keys) {
  roomProfs = new Set(keys);
  GD.recipes.splice(0, GD.recipes.length, ...PRISTINE.recipes);
  for (const [r, f] of PRISTINE.fields) Object.assign(r, f);
  for (const [map, copy] of [[RECIPE_AT, PRISTINE.at], [LOC_ID, PRISTINE.loc]]) { for (const k in map) delete map[k]; Object.assign(map, copy); }
  if (inRoom("first_aid")) return;
  const ai = PROFS.findIndex(p => p.key === "alchemy");
  for (let r = 0; r < 4; r++) {
    const potion = RECIPE_AT[`first_aid:${r}:1`], [gather, damage, craft, cleanse] = [0, 1, 2, 3].map(i => RECIPE_AT[`alchemy:${r}:${i}`]);
    const old = [[potion, gather], [damage, damage], [gather, craft], [craft, cleanse]].map(([e, from]) => ({ e, slot: from.slot, unlock: from.unlock, reagents: from.reagents }));
    for (const { e, slot, unlock, reagents } of old) Object.assign(e, { profession: "alchemy", slot, unlock, ...(e === potion ? {} : { reagents }) });
    for (const gone of [potion, cleanse]) GD.recipes.splice(GD.recipes.indexOf(gone), 1);
    delete LOC_ID[locationName("alchemy", cleanse.name)];
    GD.recipes.splice(GD.recipes.indexOf(damage), 0, potion);
    for (const { e } of old) { RECIPE_AT[`alchemy:${r}:${e.slot}`] = e; LOC_ID[locationName("alchemy", e.name)] = BASE_ID + 1000 + ai * 100 + r * 10 + e.slot; }
  }
}
function soloLogic(have) { // Rules.py: ranks gate everything, fighting also needs armor, recipes their materials
  const R = (p, n) => n <= 0 || (have[p] || 0) >= n;
  const armor = n => n <= 0 || (R("leatherworking", n) && R("tailoring", n) && R("skinning", n) && fight(n - 1));
  const fight = r => R("combat", r + 1) && armor(r);
  const crafts = (k, src, r) => R(k, r + 1) && (src === "combat" ? fight(r) : R(src, r + 1));
  const gear = (r, kind = "any") => { const weapon = crafts("blacksmithing", "mining", r), tool = crafts("engineering", "mining", r);
    return kind === "weapon" ? weapon : kind === "tool" ? tool : weapon || tool || crafts("leatherworking", "skinning", r) || crafts("tailoring", "combat", r); };
  const mat = n => { const m = BY_NAME[n];
    return m.profession === "combat" ? fight(m.rank) : m.profession === "enchanting" ? gear(m.rank, m.from) : R(m.profession, m.rank + 1); };
  const recipe = (k, r, slot) => { const e = RECIPE_AT[`${k}:${r}:${slot}`];
    return R(k, r + 1) && (e.role === "Disenchant" ? gear(r) : e.reagents.every(mat)); };
  const reach = (k, r) => P[k].kind === "gathering" ? R(k, r + 1) : P[k].kind === "combat" ? fight(r) : recipe(k, r, 0) && recipe(k, r, 2);
  return { loc: l => l.milestone ? reach(l.k, l.rank) : P[l.k].kind === "combat" ? fight(l.rank) && (!l.boss || armor(l.rank + 1))
    : P[l.k].kind === "gathering" ? R(l.k, l.rank + 1) : recipe(l.k, l.rank, l.slot) };
}
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
function makeSoloGame(opts) {
  const pairs = Object.keys(PAIRS);
  const first = opts.starting_pair in PAIRS ? opts.starting_pair : pairs[Math.floor(Math.random() * 4)];
  const starting = [first, PAIRS[first], "combat"];
  const prog = PROFS.flatMap(p => Array(4 - (starting.includes(p.key) ? 1 : 0)).fill(`Progressive ${p.name}`));
  if (opts.goal !== "master_professions") prog.push("Molten Core");
  // Assumed fill: place each progression item where it can be reached with everything not yet placed.
  let placement = null;
  for (let tries = 0; !placement && tries < 50; tries++) {
    placement = {};
    const left = shuffle([...prog]), open = new Set(LOCATIONS.map(l => l.name));
    while (left.length) {
      const item = left.pop(), have = {};
      for (const k of starting) have[k] = 1;
      for (const n of left) { const p = PROFS.find(p => n === `Progressive ${p.name}`); if (p) have[p.key] = (have[p.key] || 0) + 1; }
      const rules = soloLogic(have);
      const spots = LOCATIONS.filter(l => open.has(l.name) && rules.loc(l));
      if (!spots.length) { placement = null; break; }
      const spot = spots[Math.floor(Math.random() * spots.length)].name;
      placement[spot] = item; open.delete(spot);
    }
  }
  const rest = shuffle(LOCATIONS.map(l => l.name).filter(n => !(n in placement)));
  const extras = Object.entries(USEFUL).flatMap(([n, c]) => Array(c).fill(n));
  const pick = table => { let r = Math.random() * Object.values(table).reduce((a, b) => a + b, 0);
    for (const [n, w] of Object.entries(table)) if ((r -= w) < 0) return n; return Object.keys(table)[0]; };
  while (extras.length < rest.length) extras.push(Math.random() * 100 < BAL.pool.trap_percent ? TRAPS[Math.floor(Math.random() * 4)] : pick(FILLER));
  rest.forEach((loc, i) => placement[loc] = extras[i]);
  return { opts: { ...opts, starting_professions: starting }, placement, received: starting.map(k => `Progressive ${P[k].name}`), checked: [] };
}
function soloChecks() { // a check in solo hands out the item placed there
  let got = false;
  for (const loc of pendingChecks) {
    if (checked.has(loc) || !(loc in S.solo.placement)) continue;
    const item = S.solo.placement[loc];
    checked.add(loc); S.solo.checked.push(loc); S.solo.received.push(item); received.push({ name: item, loc });
    const html = `<span class="it-${itemKind(item)}">${esc(item)}</span>`;
    log(`<span class="pl-me">You</span> found your ${html} (<span class="loc">${esc(loc)}</span>)`);
    got = dirty = true;
  }
  pendingChecks.clear();
  if (got && started) sfx("quest");
  if (got) { applyItems(); if (started) render(); }
}
const soloSaved = () => { try { const x = JSON.parse(lsGet(SOLO_KEY) || "null"); return x?.v === SAVE_VERSION && x.solo ? x : null; } catch { return null; } };
function startSolo(opts) {
  if (ws) { sock++; ws.onclose = ws.onmessage = null; ws.close(); ws = null; }
  solo = true; conn = SOLO_CONN;
  S = opts ? Object.assign(newSave(), { solo: makeSoloGame(opts) }) : normalize(soloSaved());
  slotData = S.solo.opts;
  setRoomProfs(PROFS.filter(p => S.solo.received.includes(`Progressive ${p.name}`) || Object.values(S.solo.placement).includes(`Progressive ${p.name}`)).map(p => p.key));
  totalChecks = Object.keys(S.solo.placement).length;
  received = S.solo.received.map(name => ({ name }));
  checked = new Set(S.solo.checked);
  applyItems(true);
  log(`<span class="sys">${opts ? "New solo game. Every check you do gives you one of this game's items." : "Solo game resumed."}</span>`);
  startGame();
}

// ---- shop --------------------------------------------------------------------------------------
const shopCost = lv => BAL.gold.cost_base * BAL.gold.cost_growth ** lv;
const shopMax = k => ranks[k] ? BAL.gold.steps_by_rank[ranks[k] - 1] : 0;   // levels open with the profession's rank
function buy(k, kind) {
  const lv = kind === "speed" ? S.speedLv : S.xpLv;
  if (lv[k] >= shopMax(k) || S.gold < shopCost(lv[k])) return;
  S.gold -= shopCost(lv[k]); lv[k]++;
  render();
}
function sell(name) { const n = Math.floor(S.stock[name] || 0); S.gold += n * sellValue(name); S.stock[name] = (S.stock[name] || 0) - n; }
function sellAll(name) { sell(name); render(); }
function sellEverything() { GD.materials.filter(m => S.stock[m.name] >= 1).forEach(m => sell(m.name)); render(); }   // spare gear stays

// ============================================================================================
// Saving: a copy in this browser + the Archipelago server's data storage (any device can resume)
// ============================================================================================
const storageKey = () => `skillup_save_${conn.team}_${conn.slot}`;
const localKey = () => solo ? SOLO_KEY : `skillup:${conn.seed}:${conn.team}:${conn.slot}`;
const lsGet = k => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
let dirty = false;
const roomId = () => `${conn.seed}:${conn.team}:${conn.slot}`;
function save(remote = true) {
  if (!S || !conn || replaced) return;
  S.savedAt = Date.now();
  if (S.gold > GOLD_CAP) S.gold = GOLD_CAP;
  S.room = roomId();
  lsSet(localKey(), JSON.stringify(S));
  if (remote && ws && ws.readyState === 1)
    send([{ cmd: "Set", key: storageKey(), default: null, want_reply: false, operations: [{ operation: "replace", value: S }] }]);
  rememberRoom();
  dirty = false;
}
function loadSave(remote) {
  let local = null;
  try { local = JSON.parse(lsGet(localKey()) || "null"); } catch {}
  const pick = [remote, local].filter(x => x && x.v === SAVE_VERSION && (!x.room || x.room === roomId()))
    .sort((a, b) => b.savedAt - a.savedAt)[0];
  S = normalize(pick);
}
function normalize(saved) { // fills in anything an older save doesn't have
  const s = Object.assign(newSave(), saved || {});
  for (const k of ["level", "xp", "speedLv", "xpLv"]) s[k] = { ...newSave()[k], ...s[k] };
  const was = saved?.xpBase ?? 12;   // XP per skill point changed: keep each bar's progress, not its raw XP
  if (was !== BAL.xp.base) for (const k in s.xp) s.xp[k] *= BAL.xp.base / was;
  s.xpBase = BAL.xp.base;
  if ("bagBonus" in s) { s.bagUps = Math.round(s.bagBonus / 0.15); delete s.bagBonus; }   // Bag Upgrades were +15% each, now a flat amount
  // kinds were renamed and reshuffled: each item goes back to its own kind; ones that no longer exist are sold
  const supplies = s.supplies; s.supplies = {};
  for (const [kind, list] of Object.entries(supplies)) for (const n of list) {
    const e = BY_NAME[n], now = e?.legendary ? kind : BANDAGES.includes(e?.role) ? "Bandage" : e?.role;
    if (SUPPLY_KINDS.includes(now)) (s.supplies[now] ||= []).push(n); else if (e) s.gold += baseValue(n) * (1 + s.sellBonus);
  }
  if ("field" in s) {   // older saves: the two slots had other names
    Object.assign(s, { gathering: s.field, gatheringT: s.fieldT || 0, crafting: s.work, craftingT: s.workT || 0 });
    for (const k of ["field", "fieldT", "work", "workT"]) delete s[k];
  }
  if (isDe(BY_NAME[s.crafting?.name])) { if (!s.gathering) s.gathering = { kind: "craft", name: s.crafting.name }; s.crafting = null; s.craftingT = 0; }   // older saves: disenchanting was a craft
  for (const k of ["gathering", "crafting"]) if (s[k] && s[k].kind !== "mob" && s[k].kind !== "ragnaros" && !BY_NAME[s[k].name]) s[k] = null;   // removed items
  for (const map of [s.weapons, s.tools]) for (const k in map) if (!BY_NAME[map[k]]) delete map[k];
  // one elixir and one food: the one with the most time left keeps running (ones that ran out are dropped)
  const buffs = s.buffs; s.buffs = {};
  for (const [, b] of Object.entries(buffs).filter(([, b]) => b.until > s.clock).sort((a, b) => b[1].until - a[1].until)) {
    const role = BY_NAME[b.name]?.role, group = BUFF_GROUP[role];
    if (!group) continue;
    if (!Object.keys(s.buffs).some(k => BUFF_GROUP[k] === group)) { s.buffs[role] = b; s.pick[group] ||= role; }
    else if (!s.buffs[role] && !(s.paused ||= {})[role]) s.paused[role] = { ...b, left: b.until - s.clock };
  }
  for (const slot of ARMOR_SLOTS) if (s.armor[slot] && (!BY_NAME[s.armor[slot]] || BY_NAME[s.armor[slot]].legendary)) {   // Fire Resistance pieces: worn only for Ragnaros now (some were replaced)
    const best = GD.recipes.filter(r => r.role === slot && s.crafted.includes(r.name)).sort((a, b) => b.rank - a.rank)[0];
    if (best) s.armor[slot] = best.name; else delete s.armor[slot];
  }
  for (const r of GD.recipes.filter(r => BANDAGES.includes(r.role) && r.name in s.stock)) {   // older saves: bandages were in the bags
    const n = Math.min(BAL.buffs.keep, Math.floor(s.stock[r.name]));
    (s.supplies.Bandage ||= []).push(...Array(n).fill(r.name)); delete s.stock[r.name];
  }
  for (const list of Object.values(s.supplies)) {   // older saves: only the best rank of each supply is kept, the rest sold
    const best = Math.max(-1, ...list.map(tier));
    for (const n of list.filter(n => tier(n) < best)) s.gold += baseValue(n) * (1 + s.sellBonus);
    list.splice(0, list.length, ...list.filter(n => tier(n) === best));
  }
  if (s.solo) {   // older solo saves: the item was renamed
    const rename = n => n === "Better Prices" ? "Better Sell Value" : n;
    for (const loc in s.solo.placement) s.solo.placement[loc] = rename(s.solo.placement[loc]);
    s.solo.received = s.solo.received.map(rename);
  }
  return s;
}

// ============================================================================================
// Archipelago connection
// ============================================================================================
let ws = null, conn = null, haveData = false, itemIdToName = {}, checked = new Set(), playerGames = {};
let roomLocs = new Set(), totalChecks = 0;   // this slot's locations (an older apworld has fewer)
const gamesPackage = {};
function send(packets) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(packets)); }

let sock = 0;   // bumps on every new connection; handlers from an older one are ignored
// One window per slot: each window claims the slot when it connects, and an older window that sees
// someone else's claim saves, disconnects and stops, so two windows never overwrite each other's progress.
const WINDOW_ID = crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36);
const activeKey = () => `skillup_active_${conn.team}_${conn.slot}`;
let replaced = false, claiming = false;
function connect(server, slotName, password) {
  server = server.trim();
  if (ws) { ws.onclose = ws.onmessage = null; ws.close(); }
  const mine = ++sock;
  const urls = /^wss?:\/\//.test(server) ? [server] : location.protocol === "https:" ? [`wss://${server}`] : [`wss://${server}`, `ws://${server}`];
  $("c-err").textContent = "Connecting…";
  let attempt = 0, opened = false, room = null;
  const open = () => {
    if (mine !== sock) return;
    ws = new WebSocket(urls[attempt]);
    ws.onopen = () => { opened = true; };
    ws.onmessage = ev => { if (mine === sock) for (const pkt of JSON.parse(ev.data)) handle(pkt); };
    ws.onclose = () => {
      if (mine !== sock) return;
      if (!opened && ++attempt < urls.length) return open();
      setOnline(false);
      if (!S) { $("c-err").textContent = "Could not connect. Check the server address and port."; return; }
      log(`<span class="sys">Disconnected. Retrying in 10 seconds; your progress keeps going and is saved in this browser.</span>`);
      setTimeout(() => { if (mine === sock && (!ws || ws.readyState > 1)) { attempt = 0; opened = false; open(); } }, 10000);
    };
  };
  function claim() {
    claiming = true;
    send([{ cmd: "Set", key: activeKey(), default: null, want_reply: true, operations: [{ operation: "replace", value: WINDOW_ID }] }]);
  }
  function stopHere(flush) { // this slot was opened in another window
    if (flush && S) { flushChecks(); save(); }
    replaced = true;
    sock++; if (ws) { ws.onclose = ws.onmessage = null; ws.close(); ws = null; }
    setOnline(false);
    if (!S) { $("c-err").textContent = "This game was just opened in another window."; return; }
    const ov = document.createElement("div");
    ov.className = "away-ov"; ov.setAttribute("role", "dialog"); ov.setAttribute("aria-label", "Playing somewhere else");
    ov.innerHTML = `<div class="away-card frame"><div class="amb-title won">Playing Somewhere Else</div>
      <div class="amb-sub">${esc(conn.slotName)} was opened in another window or device, so this one stopped. Your progress was saved and carries on over there.</div>
      <button class="wbtn">Play Here Instead</button></div>`;
    ov.querySelector("button").onclick = () => {
      try { sessionStorage.setItem("skillup:pass", password || ""); } catch {}
      location.href = `${location.pathname}?${new URLSearchParams({ server, slot: slotName })}`;
    };
    document.body.append(ov);
    ov.querySelector("button").focus();
  }
  function wrongRoom() { // the address now hosts something else: stop without sending anything
    sock++; ws.onclose = ws.onmessage = null; ws.close(); setOnline(false);
    log(`<span class="sys">This address now hosts a different room, so nothing was sent. Your progress here is saved. Click your name at the top to connect to another room.</span>`);
    toast("The server now hosts a different room. Nothing was sent.");
  }
  function handle(pkt) {
    switch (pkt.cmd) {
      case "RoomInfo":
        room = pkt;
        if (S && conn && pkt.seed_name !== conn.seed) return wrongRoom();
        { const need = pkt.games.filter(gm => !gamesPackage[gm]);   // reconnects reuse what we have
          if (need.length) send([{ cmd: "GetDataPackage", games: need }]); else handle({ cmd: "DataPackage", data: { games: {} } }); }
        break;
      case "DataPackage": {
        Object.assign(gamesPackage, pkt.data.games);
        const pkg = gamesPackage[GAME];
        if (!pkg) { $("c-err").textContent = "This room has no SkillUp game."; ws.onclose = null; ws.close(); return; }
        haveData = true;
        setRoomProfs(PROFS.filter(p => `Progressive ${p.name}` in pkg.item_name_to_id).map(p => p.key));
        itemIdToName = Object.fromEntries(Object.entries(pkg.item_name_to_id).map(([k, v]) => [v, k]));
        send([{ cmd: "Connect", game: GAME, name: slotName, password: password || "", uuid: uuid(),
          version: { major: 0, minor: 6, build: 7, class: "Version" }, items_handling: 0b111, tags: [], slot_data: true }]);
        break;
      }
      case "ConnectionRefused": {
        const pw = (pkt.errors || []).includes("InvalidPassword");
        const msg = pw ? "This room needs a password." : "The server refused the connection: " + (pkt.errors || []).join(", ");
        if (S) log(`<span class="sys">${esc(msg)} Reload the page to try again.</span>`);
        else { $("c-err").textContent = msg; if (pw) $("c-pass").focus(); }
        ws.onclose = null; ws.close(); setOnline(false);
        break;
      }
      case "Connected":
        if (S && conn && (room.seed_name !== conn.seed || pkt.team !== conn.team || pkt.slot !== conn.slot)) return wrongRoom();
        slotData = pkt.slot_data || {};
        conn = { seed: room.seed_name, team: pkt.team, slot: pkt.slot, slotName, server, players: Object.fromEntries(pkt.players.map(p => [p.slot, p.alias || p.name])) };
        checked = new Set(pkt.checked_locations);
        roomLocs = new Set([...pkt.checked_locations, ...pkt.missing_locations]); totalChecks = roomLocs.size;
        playerGames = Object.fromEntries(Object.entries(pkt.slot_info || {}).map(([k, v]) => [k, v.game]));
        if (slotData.death_link) send([{ cmd: "ConnectUpdate", tags: ["DeathLink"] }]);
        setOnline(true);
        send([{ cmd: "SetNotify", keys: [activeKey()] }]);
        if (S) send([{ cmd: "Get", keys: [activeKey()] }]);   // reconnect: keep playing, unless another window took over meanwhile
        else claim();
        break;
      case "Retrieved":
        if (S && conn && activeKey() in pkt.keys && !replaced) {
          const owner = pkt.keys[activeKey()];
          if (owner && owner !== WINDOW_ID) return stopHere(false);
          claim(); resendAllChecks(); flushChecks(); checkGoal(true);
        }
        if (!S && conn && storageKey() in pkt.keys && !replaced) { loadSave(pkt.keys[storageKey()]); applyItems(true); startGame(); }
        break;
      case "SetReply":
        if (!conn || pkt.key !== activeKey()) break;
        if (pkt.value !== WINDOW_ID) { if (!replaced) stopHere(true); break; }
        if (!claiming) break;
        claiming = false;
        if (S) break;
        // Taking over from another window: give it a moment to save before loading.
        { const other = pkt.original_value && pkt.original_value !== WINDOW_ID;
          if (other) $("c-err").textContent = "Taking over from your other window…";
          setTimeout(() => { if (mine === sock) send([{ cmd: "Get", keys: [storageKey()] }]); }, other ? 2000 : 0); }
        break;
      case "ReceivedItems":
        if (pkt.index === 0) received = [];
        if (pkt.index !== received.length) { send([{ cmd: "Sync" }]); break; }
        received.push(...pkt.items);
        applyItems();
        if (S) render();
        break;
      case "RoomUpdate":
        (pkt.checked_locations || []).forEach(i => checked.add(i));
        break;
      case "PrintJSON":
        log(renderJson(pkt.data), pkt.type === "Hint" ? "hint" : "");
        // items you send; items you get pop up when they're applied (applyItems), so they can say what they did
        if (pkt.type === "ItemSend" && conn && pkt.item?.player === conn.slot && pkt.receiving !== conn.slot) {
          const item = renderJson([{ type: "item_id", text: String(pkt.item.item), player: pkt.receiving, flags: pkt.item.flags }]);
          itemPopup({ sent: true, item, who: renderJson([{ type: "player_id", text: String(pkt.receiving) }]),
            why: checkReason(lookup("location", pkt.item.location, conn.slot)) });
        }
        break;
      case "Bounced":
        if ((pkt.tags || []).includes("DeathLink") && pkt.data?.source !== conn?.slotName && S) {
          if (S.gathering?.kind === "mob") die(pkt.data?.cause || "", false, true);
          else { S.debuffs["Resurrection Sickness"] = { until: S.clock + BAL.traps["Resurrection Sickness"].minutes * 60 }; if (started) queueSfx("death"); }
          toast(`${pkt.data?.source || "Someone"} died. ${pkt.data?.cause || ""}`);
        }
        break;
    }
  }
  open();
}
function sendDeathLink(cause) {
  if (!slotData.death_link || !conn) return;
  send([{ cmd: "Bounce", tags: ["DeathLink"], data: { time: Date.now() / 1000, source: conn.slotName, cause: `${conn.slotName} ${cause}` } }]);
}
const reverse = {};
function lookup(kind, id, player) {
  const game = playerGames[player], pkg = gamesPackage[game];
  if (!pkg) return String(id);
  reverse[kind + game] ||= Object.fromEntries(Object.entries(kind === "item" ? pkg.item_name_to_id : pkg.location_name_to_id).map(([k, v]) => [v, k]));
  return reverse[kind + game][id] ?? String(id);
}
function renderJson(parts) {
  return parts.map(p => {
    switch (p.type) {
      case "player_id": return `<span class="${+p.text === conn?.slot ? "pl-me" : "pl"}">${esc(conn?.players[+p.text] || p.text)}</span>`;
      case "player_name": return `<span class="pl">${esc(p.text)}</span>`;
      case "item_id": case "item_name": {
        const kind = p.flags & 4 ? "trap" : p.flags & 1 ? "prog" : p.flags & 2 ? "use" : "fill";
        return `<span class="it-${kind}">${esc(p.type === "item_id" ? lookup("item", +p.text, p.player) : p.text)}</span>`;
      }
      case "location_id": case "location_name": return `<span class="loc">${esc(p.type === "location_id" ? lookup("location", +p.text, p.player) : p.text)}</span>`;
      case "entrance_name": return `<span class="ent">${esc(p.text)}</span>`;
      default: return esc(p.text ?? "");
    }
  }).join("");
}
function uuid() {
  let u = lsGet("skillup:uuid");
  if (!u) { u = crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36); lsSet("skillup:uuid", u); }
  return u;
}
function rememberRoom() {
  let rooms = [];
  try { rooms = JSON.parse(lsGet("skillup:rooms") || "[]"); } catch {}
  rooms = rooms.filter(r => solo ? !r.solo : r.solo || !(r.server === conn.server && r.slot === conn.slotName));
  rooms.unshift(solo ? { solo: true, at: Date.now(), checks: checked.size, total: totalChecks, done: S.goalSent }
    : { server: conn.server, slot: conn.slotName, at: Date.now(), checks: checked.size, total: totalChecks, done: S.goalSent });
  // the solo game always stays in the list, plus up to 5 rooms
  const soloRow = rooms.find(r => r.solo);
  rooms = rooms.filter(r => !r.solo).slice(0, 5);
  if (soloRow) rooms.splice(rooms.filter(r => r.at > soloRow.at).length, 0, soloRow);
  lsSet("skillup:rooms", JSON.stringify(rooms));
}

// ============================================================================================
// Interface
// ============================================================================================
const DEBUFFS = [   // shown top right in the header while active, after Rested
  ["Resurrection Sickness", GD.ui_icons.res_sickness, `combat speed -${Math.round((1 - BAL.traps["Resurrection Sickness"].combat_slow) * 100)}%`],
  ["Broken Tool", "inv_misc_wrench_01", "your gathering tools don't help"],
];
const pct = v => `${Math.round(v * 100)}%`;
const fmtT = s => !isFinite(s) ? "—" : s < 10 ? s.toFixed(1) + "s" : s < 59.5 ? Math.round(s) + "s"
  : s < 3599.5 ? Math.floor(Math.round(s) / 60) + "m" + String(Math.round(s) % 60).padStart(2, "0") : (s / 3600).toFixed(1) + "h";
const ic = ICON;
function coins(c, compact = false, short = false) { // short: from 1000 gold on, leave the copper off
  c = Math.floor(c);
  const g = Math.floor(c / 10000), s = Math.floor(c / 100) % 100, cp = c % 100;
  const parts = [[g, GD.ui_icons.gold, "gold"], [s, GD.ui_icons.silver, "silver"], [cp, GD.ui_icons.copper, "copper"]];
  if (short && g >= 1000) parts.pop();
  const shown = compact ? parts.filter(([v]) => v) : parts.filter(([v], i) => v || i === 2 || (i === 1 && g));
  return (shown.length ? shown : [parts[2]]).map(([v, i, a]) => `<span class="n ${a}">${v}</span><img src="${ic(i)}" alt="${a}">`).join("");
}
const lvl = (c, u, more = "") => `<span class="lvl c-${c.name}" title="Skill ${u}: ${COLOR_TIP[c.name]}${more}">${u}</span>`;
const pace = hr => hr > 0 ? `<span title="One skill level every ${fmtT(3600 / hr)}">+1 / <b>${fmtT(3600 / hr)}</b></span>` : "";
const pips = (lv, open = 10) => `<span class="pips">${Array.from({ length: 10 }, (_, i) => `<i class="${i < lv ? "on" : i >= open ? "lock" : ""}"></i>`).join("")}</span>`;
function popup(html, cls = "") {
  let stack = $("toasts");
  if (!stack) { stack = document.createElement("div"); stack.id = "toasts"; stack.className = "toasts"; stack.setAttribute("aria-live", "polite"); document.body.append(stack); }
  const el = document.createElement("div");
  el.className = `toast ${cls}`; el.innerHTML = html;
  stack.append(el);
  while (stack.childElementCount > 4) stack.firstElementChild.remove();
  setTimeout(() => { el.classList.add("out"); setTimeout(() => el.remove(), 400); }, 5000);
}
const toast = text => popup(esc(text));
// Item popups: a small header, then what happened. "why" is the check that sent it, in plain words.
const VERB = { mining: "mined", herbalism: "gathered", skinning: "skinned", fishing: "caught", combat: "defeated", cooking: "cooked" };
function checkReason(loc) {
  const m = /^(.+?): (.+)$/.exec(loc), p = m && PROFS.find(q => q.name === m[1]);
  if (p) return p.key === "enchanting" ? `First ${m[2]}` : `First ${m[2]} ${VERB[p.key] || "crafted"}`;   // "First Disenchant Apprentice Gear"
  if (PROFS.some(q => RANKS.some(r => loc === `${r.name} ${q.title}`))) return `Reached ${loc}`;
  return loc;
}
// No "who" = your own item from your own check (every check in solo play): "Item Found".
function itemPopup({ sent, item, who, why, effect }) {
  popup(`<div class="toast-h">${sent ? "Item Sent" : who ? "Item Received" : "Item Found"}</div>`
    + (why ? `<div class="toast-why">${esc(why)}</div>` : "")
    + `<div>${item}${who ? ` <span class="mute">${sent ? "to" : "from"}</span> ${who}` : ""}</div>`
    + (effect ? `<div class="toast-fx">${effect}</div>` : ""), sent ? "sent" : "got");
}
// An item that just reached you (solo: { name, loc }; online: the server's item, with who found it and where).
function receivedPopup(it, name, effect) {
  const item = `<span class="it-${it.flags === undefined ? itemKind(name) : it.flags & 4 ? "trap" : it.flags & 1 ? "prog" : it.flags & 2 ? "use" : "fill"}">${esc(name)}</span>`;
  if (solo) return itemPopup({ item, why: it.loc && checkReason(it.loc), effect });
  const own = it.player === conn.slot;
  itemPopup({ item, effect, who: own ? "" : it.player === 0 ? `<span class="pl">Archipelago</span>` : renderJson([{ type: "player_id", text: String(it.player) }]),
    why: own ? checkReason(lookup("location", it.location, conn.slot)) : "" });
}
const logLines = [], LOG_MAX = 300;
function log(html, cls = "") {
  const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const line = `<p class="${cls}"><time>${time}</time>${html}</p>`;
  logLines.push(line);
  if (logLines.length > LOG_MAX) logLines.shift();
  const box = $("logbox");
  if (!box) return;
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;   // don't jump if you scrolled up to read
  box.querySelector(".empty")?.remove();
  box.insertAdjacentHTML("beforeend", line);
  while (box.childElementCount > LOG_MAX) box.firstElementChild.remove();
  if (atBottom) box.scrollTop = box.scrollHeight;
}
const SLOT_LINE = `<div class="slotline" id="slotline"></div>`;   // phones: your name, game speed and room (see renderSlotLine)
const LOG_SKELETON = `${SLOT_LINE}<div class="log" id="logbox" role="log" aria-live="polite"></div>
  <form class="say" id="say" autocomplete="off"><input id="say-text" maxlength="500" placeholder="Message or !command" aria-label="Message to the room"><button class="wbtn" type="submit">Send</button></form>`;
const SOLO_LOG = `${SLOT_LINE}<div class="log" id="logbox" role="log" aria-live="polite"></div>`;
function renderLog(el) {
  const skeleton = solo ? SOLO_LOG : LOG_SKELETON;
  if (el._html === skeleton) return;          // already showing: new lines are added as they arrive
  el.html = skeleton;
  renderSlotLine();
  const box = $("logbox");
  box.innerHTML = logLines.join("") || `<p class="sys empty">${solo ? "The items you find show here." : "Messages from the Archipelago server show here."}</p>`;
  box.scrollTop = box.scrollHeight;
  if (solo) return;
  $("say").onsubmit = ev => {
    ev.preventDefault();
    const text = $("say-text").value.trim();
    if (!text) return;
    if (!ws || ws.readyState !== 1) return log(`<span class="sys">Not connected: message not sent.</span>`);
    send([{ cmd: "Say", text }]);
    $("say-text").value = "";
  };
}
function setOnline(on) {
  $("online").classList.toggle("off", !on); $("top").classList.toggle("offline", !on);
  const menu = $("to-menu"), label = on ? "Main menu" : "Main menu (offline)";   // phones only show a red dot, so say it too
  menu.title = label; menu.setAttribute("aria-label", label);
  renderSlotLine();
}
// phones: your name, game speed and room sit at the top of the Console tab instead of the header
function renderSlotLine() {
  const el = document.getElementById("slotline");
  if (!el || !conn) return;
  const state = $("online").classList.contains("off") ? "Offline" : "Online";
  el.html = (solo ? "" : `<span class="online${state === "Offline" ? " off" : ""}" role="img" aria-label="${state}" title="${state}"></span>`)
    + `<b>${esc(conn.slotName)}</b><span class="speed">${speedName()}</span>${solo ? "" : `<span class="mute">${esc(conn.server)}</span>`}`;
}

// XP per second of action time, with Rested and the XP foods (the same ones addXp applies)
const xpBoost = (k, gather) => BAL.actions.xp_per_second * (S.rested > 0 ? 2 : 1) * foodXp(k, gather);
function perHour(k, e, craft) { // time per attempt, color, and skill levels per hour
  const c = colorOf(S.level[k], e.unlock), base = baseTime(craft ? "craft_time" : "gather_time", e.rank, slotNum(e));
  let t = Math.max(base / speed(k), BAL.actions.min_action_time);
  let xp = base * c.mult * (craft ? BAL.recipes.role_xp_mult[e.role] || 1 : 1);
  if (c.name === "red") { t *= c.slow; xp *= c.chance; }
  return { c, t, hr: S.level[k] >= cap(k) ? 0 : 3600 * xp * gameSpeed() * (1 + S.xpLv[k] * BAL.gold.xp_step) * xpBoost(k, !craft) / t / xpNeed(S.level[k]) };
}
const perHourGather = (k, e) => perHour(k, e, false), perHourCraft = (k, r) => perHour(k, r, true);
function perHourFight(m) {
  const c = colorOf(S.level.combat, m.unlock), p = fightRisk(m);
  const t = Math.max(gearFightTime(m) / speed("combat"), BAL.actions.min_action_time);
  const xp = mobBase(m) * c.mult * (1 - p) * gameSpeed() * (1 + S.xpLv.combat * BAL.gold.xp_step) * xpBoost("combat", true);
  return { c, t, win: 1 - p, hr: S.level.combat >= cap("combat") ? 0 : 3600 * xp / (t + p * (C.corpse_run + t)) / xpNeed(S.level.combat) };
}

// Your bag: the Small Brown Pouch you start with, then the best bag you've crafted.
const bagIconName = () => GD.recipes.filter(r => r.role === "Bag" && S.crafted.includes(r.name)).sort((a, b) => b.rank - a.rank)[0]?.icon || "inv_misc_bag_09";
// phones: shorter names on the view tab for the professions too long to fit
const TAB_SHORT = { leatherworking: "Leather", blacksmithing: "Blacksmith", engineering: "Engineer" };
function renderHeader() {
  $("gold").html = coins(S.gold, false, true);
  $("checks").textContent = `${checked.size} / ${totalChecks}`;
  const pm = Math.floor((S.played || 0) / 60);
  $("played").textContent = pm >= 60 ? `${Math.floor(pm / 60)}h${String(pm % 60).padStart(2, "0")}` : `${pm}m`;
  const aura = (cls, name, icon, what, left) => `<span class="aura ${cls}" title="${name}: ${what}"><img class="icon" src="${ic(icon)}" alt="${name}: ${what}"><span>${fmtT(left)}</span></span>`;
  // only Rested and trap effects here; potions, food and the ward show their timers on the character sheet
  $("auras").html = (S.rested > 0 ? aura("buff", "Rested", "spell_nature_sleep", "double XP", S.rested) : "")
    + DEBUFFS.filter(([name]) => active(S.debuffs, name)).map(([name, icon, what]) => aura("bad", name, icon, what, S.debuffs[name].until - S.clock)).join("");
  $("who").textContent = conn.slotName; $("where").textContent = solo ? "" : "· " + conn.server;
  $("speed").textContent = speedName();
  $("online").hidden = solo;
  renderSlotLine();
}

function renderList() {
  $("proflist").html = GROUPS.map(([label, kind]) => `<div class="glabel">${label}</div>` + byKind(kind).map(p => {
    const k = p.key, r = ranks[k] || 0, full = r && S.level[k] >= cap(k);
    const running = S.gathering && (S.gathering.kind === "mob" ? k === "combat" : BY_NAME[S.gathering.name]?.profession === k) || S.crafting && BY_NAME[S.crafting.name]?.profession === k;
    const width = r ? (S.level[k] + (S.xp[k] / xpNeed(S.level[k]))) / cap(k) : 0;
    return `<button class="prof ${k === selected ? "sel" : ""} ${running ? "active" : ""}" data-k="${k}" ${r ? "" : 'disabled title="Not learned yet"'}>
      <img class="icon" src="${ic(p.icon)}" alt="" ${r ? "" : 'style="filter:grayscale(1);opacity:.5"'}><span class="nm"><span>${p.name}</span><small>${r ? RANKS[r - 1].name : "Not learned"}</small></span>
      <div class="sbar ${full ? "full" : ""}"><i style="width:${pct(Math.min(1, width))}"></i><span><span></span><span>${r ? `${S.level[k]} / ${cap(k)}` : ""}</span></span></div></button>`;
  }).join("")).join("");
}

function slotHtml(slot) {
  const a = actionOf(slot);
  if (!a) return `<div class="slot"><div></div><div><div class="k">${slot === "gathering" ? "Gathering or Fighting" : "Crafting"}</div><div class="sub">Nothing running. Pick something below.</div></div></div>`;
  if (a.kind === "ragnaros") return `<div class="slot"><img class="icon lg" src="${ic(GD.ui_icons.ragnaros)}" alt=""><div><div class="k">Fighting · Molten Core</div><div class="what q5">Ragnaros</div><div class="sub">Win chance ${pct(ragnarosOdds().win)}</div></div>
    <div class="fight" data-fight="1"><div class="sbar foe"><i></i><span><span>Ragnaros</span><span></span></span></div>
    <div class="sbar you"><i></i><span><span>You</span><span></span></span></div></div></div>`;
  const e = a.entry, k = a.k;
  const label = slot === "crafting" ? "Crafting" : isDe(e) ? "Disenchanting" : a.ambush ? "Ambushed" : a.kind === "mob" ? "Fighting" : "Gathering";
  const hr = a.kind === "mob" ? perHourFight(e) : a.kind === "gather" ? perHourGather(k, e) : perHourCraft(k, e);
  const waiting = a.kind === "craft" && missing(e), dead = slot === "gathering" && S.clock < S.corpseUntil;
  const status = dead ? `<span class="wait">Running back from the graveyard…</span>` : waiting ? `<span class="wait">Waiting for ${esc(missing(e))}</span>`
    : `${lvl(hr.c, e.unlock)} ${hr.hr > 0 ? pace(hr.hr) : "no skill"}`;
  const img = a.kind === "mob" ? ic(P.combat.icon) : ic(e.icon);
  const bars = a.kind === "mob" && !dead
    ? `<div class="fight" data-fight="1"><div class="sbar foe"><i></i><span><span>${esc(e.name)}</span><span></span></span></div>
       <div class="sbar you"><i></i><span><span>You</span><span></span></span></div></div>`
    : `<div class="cast ${slot === "crafting" ? "green" : ""}" data-cast="${slot}"><i></i><span></span></div>`;
  return `<div class="slot ${a.ambush ? "ambushed" : ""}" data-go="${esc(e.name)}"><img class="icon lg" src="${img}" alt=""><div><div class="k">${label} · ${P[k].name}</div>
    <div class="what q${e.quality || 1}">${esc(e.name)}</div><div class="sub">${status}</div></div>${bars}</div>`;
}
// ---- tooltips, styled like the game's ------------------------------------------------------------
const BUFF_TEXT = { "Gathering elixir": "gathering speed", "Damage elixir": "damage",
  "Gathering XP food": "skill gain from gathering", "Combat XP food": "skill gain from fighting",
  "Crafting XP food": "skill gain from crafting", Feast: "skill gain from everything" };
const ENCHANT_TEXT = { "Weapon enchant": "weapon damage", "Armor enchant": "health", "Tool enchant": "materials from gathering" };
const buffPct = (role, rank) => Math.round(BAL.buffs.effects[role] * (1 + BAL.buffs.rank_scale * rank) * 100);
const enchantPct = (kind, rank) => Math.round(BAL.enchanting.effects[kind] * (1 + BAL.enchanting.rank_scale * rank) * 100);
function itemTip(name, note) {
  const e = BY_NAME[name];
  if (!e) return `<div class="tt-name">${esc(name)}</div>`;
  const q = e.legendary ? 5 : e.quality || 1, role = e.role || e.slot, L = [];
  const row = (a, b = "") => L.push(`<div class="tt-row"><span>${a}</span><span>${b}</span></div>`);
  const line = (t, cls = "") => L.push(`<div class="${cls}">${t}</div>`);
  if (role === "Trinket") {
    row("Trinket", "Legendary");
    line(`Equip: Each skill point you gain has a ${pct(TRINKET.bonus_chance)} chance to give you one more, up to your rank's cap.`, "tt-green");
    if (S.trinketBonus) line(`Extra skill points so far: ${S.trinketBonus}`, "tt-mute");
  }
  else if (ARMOR_SLOTS.includes(role) && e.legendary) { row(role, "Legendary"); line(`+${e.fire_resistance || 0} Fire Resistance`, "tt-gold"); line("Worn for the Ragnaros fight, over your armor.", "tt-green"); }
  else if (ARMOR_SLOTS.includes(role)) { row(role); line(`Gear Level ${ilvl(name)}`, "tt-gold"); }
  else if (e.weapon) { row("Main Hand", "Sword · Legendary"); line("Equip: Counts as the right weapon against every creature, Ragnaros included.", "tt-green"); weaponRows(e, "Sword", L); }
  else if (WEAPONS.includes(role)) { row("Main Hand", role); line(STRONG[role], "tt-green"); weaponRows(e, role, L); }
  else if (TOOL_FOR[role]) line(`Equip: Increases your ${P[TOOL_FOR[role]].name} speed by ${Math.round((e.rank + 1) * BAL.tools.step * 100)}%.`, "tt-green");
  else if (role === "Bag") line("Crafting your first one raises how much of each material you can hold.", "tt-green");
  else if (role === "Healing") { line(`Use: Restores ${healOf(name)} health just before a blow would kill you in a fight. You may still lose.`, "tt-green");
    if (S.potionSaves) line(`Healing Potions have saved you ${S.potionSaves} time${S.potionSaves > 1 ? "s" : ""}.`, "tt-mute"); }
  else if (BANDAGES.includes(role)) line(`Use: Heals ${healOf(name)} health over a risky fight. Used as one starts.`, "tt-green");
  else if (role === "Crafting elixir") { line(`Use: Each craft has a ${buffPct(role, e.rank)}% chance to make one more for free, skill included, for ${BAL.buffs.minutes} min.`, "tt-green");
    if (S.extraCrafts) line(`Free extra crafts so far: ${S.extraCrafts}`, "tt-mute"); }
  else if (role === CLEANSE) { const w = BAL.buffs.cleansing_ward[e.rank];
    line(`Use: Ends every trap effect and Resurrection Sickness, and calls off a coming ambush.${w ? ` Then wards off traps for ${w} min.` : ""} (${BAL.buffs.cleansing_cooldown[e.rank]} Min Cooldown)`, "tt-green"); }
  else if (ENCHANTS.includes(role)) line(`Enchant: Increases your ${ENCHANT_TEXT[role]} by ${enchantPct(role, e.rank)}%. Stays when you upgrade.`, "tt-green");
  else if (role === "Disenchant") line(`Breaks a spare ${RANKS[e.rank].name} piece from your bags into Dust, plus an Essence from weapons or a Shard from tools.`, "tt-green");
  else if (BAL.buffs.effects[role]) line(`Use: Increases your ${BUFF_TEXT[role]} by ${buffPct(role, e.rank)}% for ${BAL.buffs.minutes} min.`, "tt-green");
  else if (e.legendary && e.slot === "Potion") line(`Use: Increases your Fire Resistance by ${BAL.ragnaros.potion_fr} for the Ragnaros fight.`, "tt-green");
  else if (e.legendary && e.slot === "Food") line(`Use: Increases your Fire Resistance by ${BAL.ragnaros.food_fr} for the Ragnaros fight.`, "tt-green");
  if (e.reagents) {
    const k = e.profession, ok = S.level[k] >= e.unlock;
    line(`Requires ${P[k].name} (${e.unlock})`, ok ? "" : "tt-red");
    if (e.reagents.length) line(`Reagents: ${e.reagents.map(n => `${qtyOf(e)}× ${esc(n)}`).join(", ")}`, "tt-mute");
  } else if (e.profession === "combat") line("Dropped by creatures", "tt-mute");
  else if (e.profession === "enchanting") line(`Disenchanted from ${RANKS[e.rank].name} ${{ any: "gear", weapon: "weapons", tool: "tools" }[e.from]}`, "tt-mute");
  else if (e.profession) line(`${P[e.profession].name} (${e.unlock})`, S.level[e.profession] >= e.unlock ? "tt-mute" : "tt-red");
  if (note) line(esc(note), "tt-gold");
  if (!e.legendary && role !== "Disenchant") L.push(`<div class="tt-sell">Sell Price: <span class="coins">${coins(sellValue(name), true)}</span></div>`);
  return `<div class="tt-name q${q}">${esc(name)}</div>${L.join("")}`;
}
// DPS of a weapon against each kind of creature, counted like the character sheet's DPS
function weaponRows(e, w, L) {
  const extra = (1 + enchantValue("Weapon enchant")) * speed("combat") * (1 + buffValue("Damage elixir"));
  for (const t of [...Object.keys(GD.traits), null]) {
    const m = weaponMult(w, e.name, t), cls = m > (t ? 1 : C.sword_bonus) ? "tt-green" : m < 1 ? "tt-red" : "";
    L.push(`<div class="tt-row ${cls}"><span>${t ? `Against ${t}` : "Against Others"}</span><span>${Math.round(rawDps(w, e.name, t) * extra)} DPS</span></div>`);
  }
}
function textTip(text) { // "Title: details" shows the title in gold on its own line
  const i = text.indexOf(": ");
  const rest = text.slice(i + 2);
  return i > 0 && i < 40 ? `<div class="tt-name tt-gold">${esc(text.slice(0, i))}</div><div>${esc(rest[0].toUpperCase() + rest.slice(1))}</div>` : `<div>${esc(text)}</div>`;
}
let tipFor = null;
function showTip(el, x, y, above = false) {
  let tt = $("tt");
  if (!tt) { tt = document.createElement("div"); tt.id = "tt"; tt.className = "tt"; tt.setAttribute("role", "tooltip"); document.body.append(tt); }
  if (el.title) { el.dataset.tip = el.title; el.removeAttribute("title"); }   // no browser tooltip on top of ours
  if (tipFor !== el) {
    tipFor?.classList.remove("hot");
    tipFor = el; el.classList.add("hot");
    tt.innerHTML = el.dataset.item ? itemTip(el.dataset.item, el.dataset.note) : textTip(el.dataset.tip || "")
      + (el.dataset.coins ? `<div class="coins">${coins(+el.dataset.coins, true)}</div>` : "")   // a price, with its coin icons
      + (el.dataset.without ? `<div>Without them: <b class="${el.dataset.withoutCls}">${esc(el.dataset.without)}</b></div>` : "");   // a fight's odds with no supplies, in its verdict color
    tt.hidden = false;
  }
  tt.style.left = "0px"; tt.style.width = "";   // measure at full width, then keep that width: near the right edge the browser would squish it
  const pad = 14, w = Math.ceil(tt.getBoundingClientRect().width), h = tt.offsetHeight, vw = document.documentElement.clientWidth;   // vw: the page without its scrollbar
  tt.style.width = w + "px";
  tt.style.left = Math.max(6, Math.min(x + pad, vw - w - 6)) + "px";
  // touch: above the finger so it isn't hidden under it
  tt.style.top = (above ? (y - h - 40 < 6 ? y + 40 : y - h - 40) : y + pad + h > innerHeight - 6 ? Math.max(6, y - h - pad) : y + pad) + "px";
  if (above) tt.style.left = Math.max(6, Math.min(x - w / 2, vw - w - 6)) + "px";
}
let mouse = null, touchAt = null;   // touchAt: where the finger held for the tooltip showing now
// change a tooltip's text, also while it is showing
function setTip(el, text) {
  el.dataset.tip = el.ariaLabel = text;
  const at = mouse || touchAt;
  if (tipFor === el && at) { tipFor = null; showTip(el, at.x, at.y, !mouse); }   // re-measured, so it fits the new text
}
function hideTip() { tipFor?.classList.remove("hot"); tipFor = null; touchAt = null; const tt = $("tt"); if (tt) tt.hidden = true; }
function tipAt(x, y, target = document.elementFromPoint(x, y), above = false) {
  const el = target?.closest?.("[title], [data-tip], [data-item]");
  if (el) showTip(el, x, y, above); else if (tipFor) hideTip();
}
function touchTip(el, x, y) { showTip(el, x, y, true); touchAt = { x, y }; pressShown = true; navigator.vibrate?.(10); }
document.addEventListener("pointermove", ev => {
  if (ev.pointerType !== "mouse") return;
  mouse = { x: ev.clientX, y: ev.clientY };
  tipAt(mouse.x, mouse.y, ev.target);
});
document.addEventListener("pointerleave", () => { mouse = null; hideTip(); });
// after a refresh replaced what you're pointing at, put the tooltip back on the new one
function refreshTip() {
  if (!tipFor || tipFor.isConnected) return;
  tipFor = null;
  if (mouse) { tipAt(mouse.x, mouse.y); if (!tipFor) hideTip(); }   // nothing with a tooltip there now
  else if (touchAt) { const { x, y } = touchAt; tipAt(x, y, undefined, true); if (tipFor) touchAt = { x, y }; else hideTip(); }
  else hideTip();
}
// touch: hold something to see its tooltip; lifting the finger after a hold doesn't click it
let press = null, pressShown = false, lastPointer = "mouse";
document.addEventListener("pointerdown", ev => {
  lastPointer = ev.pointerType;
  if (ev.pointerType === "mouse") { pressShown = false; return; }
  hideTip(); clearTimeout(press?.timer); pressShown = false;
  const el = ev.target.closest?.("[title], [data-tip], [data-item]");
  if (!el) { press = null; return; }
  const x = ev.clientX, y = ev.clientY;
  press = { x, y, timer: setTimeout(() => {   // the buffs redraw every second: if this one was replaced, use the new one
    const now = el.isConnected ? el : document.elementFromPoint(x, y)?.closest("[title], [data-tip], [data-item]");
    if (now) touchTip(now, x, y);
  }, 400) };
});
document.addEventListener("pointermove", ev => {
  if (press && ev.pointerType !== "mouse" && Math.hypot(ev.clientX - press.x, ev.clientY - press.y) > 10) { clearTimeout(press.timer); press = null; }
});
["pointerup", "pointercancel"].forEach(t => document.addEventListener(t, ev => { if (ev.pointerType !== "mouse" && press) { clearTimeout(press.timer); press = null; } }));
document.addEventListener("click", ev => { if (pressShown) { pressShown = false; ev.preventDefault(); ev.stopPropagation(); } }, true);
// the phone's own long-press menu (save image, copy...) would cover it: block it in the game, and use
// that long press to open the tooltip right away (text fields and the console keep their menu)
document.addEventListener("contextmenu", ev => {
  if (ev.target.closest?.("input, textarea, .log")) return;
  if (lastPointer === "mouse") return;   // a right-click keeps the normal menu
  ev.preventDefault();
  const el = ev.target.closest?.("[title], [data-tip], [data-item]");
  if (el && !pressShown) { clearTimeout(press?.timer); press = null; touchTip(el, ev.clientX, ev.clientY); }
});
document.addEventListener("scroll", hideTip, true);

// ---- sound and music, streamed from Wowhead like the icons --------------------------------------
const SND = "https://wow.zamimg.com/sound-ids/classic/enus/";
const SFX = { levelup: SND + "249/569593/LevelUp.ogg", quest: SND + "143/567439/iQuestComplete.ogg", whisper: SND + "125/567421/iTellMessage.ogg" };
// each faction skin has its own colors, death and victory sounds, and music
const FACTIONS = {
  alliance: { name: "Alliance",
    death: "164/542372/HumanMaleMainDeathA.ogg", victory: "78/569678/PVPVictoryAlliance.ogg",
    music: [   // Elwynn Forest, the night elf forests and Stormwind
      "244/53492/DayForest01.mp3", "245/53493/DayForest02.mp3", "246/53494/DayForest03.mp3",
      "205/53453/EnchantedForest01.mp3", "206/53454/EnchantedForest02.mp3",
      "208/53456/EnchantedForest04.mp3", "209/53457/EnchantedForest05.mp3",
      "213/53205/Stormwind04-Zone.mp3", "216/53208/Stormwind07-Zone.mp3"] },
  horde: { name: "Horde",
    death: "50/541234/OrcMaleDeath.ogg", victory: "160/568480/PVPVictoryHorde.ogg",
    music: [   // Mulgore, the Barrens, the tauren towns, Orgrimmar and the Horde inns
      "176/53680/DayPlains01.mp3", "177/53681/DayPlains02.mp3",
      "51/53299/DayBarrenDry01.mp3", "52/53300/DayBarrenDry02.mp3", "53/53301/DayBarrenDry03.mp3",
      "222/53214/ThunderBluff_Walking_02.mp3", "223/53215/ThunderBluff_Walking_03.mp3",
      "205/53197/Orgrimmar01-Moment.mp3", "241/53745/TavernHorde02.mp3"] },
};
let faction = lsGet("skillup:faction") === "horde" ? "horde" : "alliance", MUSIC;
function applyFaction() {
  const f = FACTIONS[faction], other = FACTIONS[faction === "horde" ? "alliance" : "horde"];
  document.documentElement.dataset.faction = faction;
  SFX.death = SND + f.death; SFX.victory = SND + f.victory; MUSIC = f.music.map(s => SND + s);
  const b = $("faction");
  b.title = `Switch to the ${other.name} look`; b.setAttribute("aria-label", b.title);
}
applyFaction();
$("faction").onclick = () => {
  faction = faction === "horde" ? "alliance" : "horde"; lsSet("skillup:faction", faction);
  applyFaction(); hideTip();
  if (!ragMusic) changeSong();
};
const RAG_MUSIC = [SND + "233/53225/battle01.mp3"];   // fighting Ragnaros: the battle music of his lair, on repeat
// volume per kind: 0 muted, 0.5 half, 1 full (the footer buttons cycle mute -> full -> half -> mute)
const audioLevel = (k, def) => { const v = parseFloat(lsGet("skillup:" + k)); return v === 0 || v === .5 || v === 1 ? v : def; };
const audioOn = { sfx: audioLevel("sfx", 1), music: audioLevel("music", 0) };
let sfxNext = 0, questTimer = null, questAt = -1e9;
function sfx(name) {
  if (!audioOn.sfx) return;
  // a check that turns out to be your own item plays one sound, not both: the quest sound waits a moment,
  // and the item's sound replaces it (or is skipped if the quest sound already played)
  if (name === "quest") {
    if (!questTimer) questTimer = setTimeout(() => { questTimer = null; questAt = performance.now(); queueSfx("quest"); }, 700);
    return;
  }
  if (questTimer) { clearTimeout(questTimer); questTimer = null; }
  else if (performance.now() - questAt < 1500) return;
  queueSfx(name);
}
function queueSfx(name) {   // back to back sounds play one after the other instead of on top of each other
  const now = performance.now(), wait = Math.max(0, sfxNext - now);
  sfxNext = now + wait + 900;
  setTimeout(() => { if (!audioOn.sfx) return; const a = new Audio(SFX[name]); a.volume = .5 * audioOn.sfx; a.play().catch(() => {}); }, wait);
}
let musicEl = null, songLoaded = false, musicLast = "", musicGap = null, ragMusic = false, musicFade = null, musicWaitTap = false;
function nextSong(delay) { songLoaded = false; clearTimeout(musicGap); musicGap = setTimeout(playMusic, delay); }
function playMusic() {
  clearTimeout(musicGap); clearInterval(musicFade);
  if (!audioOn.music) { musicEl?.pause(); return; }
  if (!musicEl) {
    musicEl = new Audio();
    musicEl.addEventListener("ended", () => nextSong(ragMusic ? 0 : 15000));   // a short quiet between songs, like in game (none mid-fight)
    musicEl.addEventListener("error", () => { if (audioOn.music) nextSong(5000); });   // a song that won't load: try another
  }
  musicEl.volume = .3 * audioOn.music;
  if (!songLoaded) {
    const list = ragMusic ? RAG_MUSIC : MUSIC;
    let url; do url = list[Math.floor(Math.random() * list.length)]; while (url === musicLast && list.length > 1);
    songLoaded = true; musicLast = musicEl.src = url; musicEl.loop = ragMusic;
  }
  musicEl.play().catch(err => {
    if (err.name !== "NotAllowedError" || musicWaitTap) return;   // other failures are handled by "error"
    musicWaitTap = true;   // browsers wait for a tap before playing
    document.addEventListener("pointerdown", () => { musicWaitTap = false; playMusic(); }, { once: true });
  });
}
// the Ragnaros fight gets its own music; the zone music comes back after it (the old song fades out first)
function musicForFight() {
  const rag = S?.gathering?.kind === "ragnaros";
  if (rag === ragMusic) return;
  ragMusic = rag; changeSong();
}
// the current song fades out and a song from the new list starts
function changeSong() {
  songLoaded = false;
  if (!audioOn.music || !musicEl) return;
  clearTimeout(musicGap); clearInterval(musicFade);
  if (musicEl.paused) return playMusic();
  musicFade = setInterval(() => {
    musicEl.volume = Math.max(0, musicEl.volume - .03 * audioOn.music);
    if (musicEl.volume <= 0) playMusic();
  }, 100);
}
// while you fight, the creature growls or swings every so often (and once when the fight starts)
let foeSnd = { who: null, next: 0 };
function combatSounds() {
  const a = S && (S.gathering || S.ambushing) ? actionOf("gathering") : null;
  const who = a?.kind === "mob" ? a.entry : a?.kind === "ragnaros" ? GD.boss : null;
  const now = performance.now();
  if (!who?.sounds?.length) { foeSnd.who = null; return; }
  if (!audioOn.sfx || document.hidden) return;
  if (foeSnd.who === who.name && now < foeSnd.next) return;
  const aggro = foeSnd.who === who.name ? [] : who.sounds.filter(f => /Aggro/.test(f));
  const list = aggro.length ? aggro : who.sounds;
  const el = new Audio(SND + list[Math.floor(Math.random() * list.length)]); el.volume = .3 * audioOn.sfx; el.play().catch(() => {});
  foeSnd = { who: who.name, next: now + 20000 + Math.random() * 15000 };   // every 20 to 35 seconds
}
function renderAudio() {
  for (const k of ["sfx", "music"]) {
    const b = $("snd-" + k);
    if (!b) continue;
    b.classList.toggle("off", !audioOn[k]);
    b.classList.toggle("half", audioOn[k] === .5);
    b.setAttribute("aria-pressed", !!audioOn[k]);
    b.title = `${k === "music" ? "Music" : "Sound effects"}: ${audioOn[k] === 1 ? "full volume" : audioOn[k] ? "half volume" : "off"}`;
  }
}
document.addEventListener("click", ev => {
  const b = ev.target.closest?.("[data-audio]");
  if (!b) return;
  const k = b.dataset.audio;
  const was = audioOn[k];
  audioOn[k] = audioOn[k] === 0 ? 1 : audioOn[k] === 1 ? .5 : 0; lsSet("skillup:" + k, String(audioOn[k]));
  if (k === "music") {   // muting pauses; turning it back on picks up where the song was
    if (!audioOn.music || !was) playMusic();
    else if (musicEl) musicEl.volume = .3 * audioOn.music;
  }
  renderAudio(); hideTip();
});
// keep the screen from turning off by itself while playing, so the connection stays up (phones drop it when the screen sleeps)
let awakeOn = lsGet("skillup:awake") === "1", wakeLock = null, wakeAsking = false;
async function keepAwake() {
  if (!awakeOn || document.hidden || wakeLock || wakeAsking) return;
  wakeAsking = true;
  try {
    const lock = await navigator.wakeLock.request("screen");
    if (!awakeOn) { lock.release(); return; }   // turned off while we were asking
    wakeLock = lock; lock.addEventListener("release", () => { if (wakeLock === lock) wakeLock = null; });
  } catch {} finally { wakeAsking = false; }
}
function renderAwake() {
  const b = $("awake");
  b.classList.toggle("off", !awakeOn);
  b.setAttribute("aria-pressed", awakeOn);
  b.title = `Keep screen on: ${awakeOn ? "on" : "off"}`;
}
function setupAwake() {
  if (!("wakeLock" in navigator) || !matchMedia("(pointer: coarse)").matches) return;   // phones and tablets only
  $("awake").hidden = false;
  $("awake").onclick = () => {
    awakeOn = !awakeOn; lsSet("skillup:awake", awakeOn ? "1" : "0");
    if (awakeOn) keepAwake(); else wakeLock?.release();
    renderAwake(); hideTip();
  };
  document.addEventListener("visibilitychange", keepAwake);   // the browser lets go of it whenever the page is hidden
  renderAwake(); keepAwake();
}

// ---- the ambush: a full-screen fight ------------------------------------------------------------
let ambushView = null;   // { name, result: null | "won" | "lost", hidden }
function renderAmbush() {
  let ov = $("ambush");
  if (!ambushView || ambushView.hidden) { if (ov) ov.hidden = true; return; }
  const m = MOB[ambushView.name], a = S.ambushing === m.name ? actionOf("gathering") : null;
  const progress = ambushView.result ? 1 : a ? Math.min(1, S.gatheringT / a.time) : 0;
  const foeMax = Math.round(needDps(m) * mobBase(m)), you = maxHp();
  const fate = ambushView.result ? ambushView.fate || { dies: ambushView.result === "lost" } : S.fightFate?.mob === m.name ? S.fightFate : {};
  const time = a ? a.time : 1, fb = fightBars(m, time, progress * time, fate), foe = fb.foe, yours = fb.you;
  if (!ov) {
    ov = document.createElement("div"); ov.id = "ambush"; ov.className = "ambush-ov";
    ov.setAttribute("role", "dialog"); ov.setAttribute("aria-label", "Ambush");
    document.body.append(ov);
    ov.addEventListener("click", ev => { if (ev.target === ov || ev.target.closest("[data-hide]")) { ambushView.hidden = true; renderAmbush(); } });
  }
  ov.hidden = false;
  const head = ambushView.result === "won" ? `<div class="amb-title won">Victory</div><div class="amb-sub">You fought off ${esc(m.name)}.</div>`
    : ambushView.result === "lost" ? `<div class="amb-title">You Died</div><div class="amb-sub">${esc(m.name)} killed you. Running back from the graveyard.</div>`
    : `<div class="amb-title">Ambush!</div><div class="amb-sub">${esc(m.name)} attacks you. You go back to what you were doing after the fight.</div>`;
  ov.html = `<div class="amb-card frame">${head}
    <img class="amb-mob" src="${m.image}" alt="">
    <div class="plate"><span class="nm">${esc(m.name)}</span><span class="lv">Level ${m.level}${m.classification !== "Normal" ? " · " + m.classification : ""}</span></div>
    <div class="amb-bars">
      <div><div class="amb-k">${esc(m.name)}</div><div class="sbar foe"><i data-amb="foe"></i><span><span></span><span data-amb="foe-t"></span></span></div></div>
      <div><div class="amb-k">You</div><div class="sbar you"><i data-amb="you"></i><span><span></span><span data-amb="you-t"></span></span></div></div>
    </div>
    ${ambushView.result ? "" : `<div class="amb-sub">Win chance ${pct(1 - fightRisk(m))}</div>`}
    <button class="wbtn" data-hide="1">${ambushView.result ? "Back to Work" : "Hide"}</button></div>`;
  ov.querySelector('[data-amb="foe"]').style.width = pct(foe / foeMax);
  ov.querySelector('[data-amb="foe-t"]').textContent = `${foe.toLocaleString("en-US")} / ${foeMax.toLocaleString("en-US")}`;
  ov.querySelector('[data-amb="you"]').style.width = pct(yours / you);
  ov.querySelector('[data-amb="you-t"]').textContent = `${yours.toLocaleString("en-US")} / ${Math.round(you).toLocaleString("en-US")}`;
}
// ---- a legendary find: a glowing card in the middle of the screen, then it's worn -------------------
function renderLegend() {
  let ov = $("legend");
  if (!S?.trinketNew) { if (ov) ov.remove(); return; }
  if (ov) return;
  ov = document.createElement("div"); ov.id = "legend"; ov.className = "legend-ov";
  ov.setAttribute("role", "dialog"); ov.setAttribute("aria-label", "Legendary item found");
  ov.innerHTML = `<div class="legend-card frame"><div class="lk">Legendary Item Found</div>
    <img src="${ic(TRINKET.icon)}" alt=""><div class="nm">${esc(TRINKET.name)}</div>
    <div class="fx">Equip: Each skill point you gain has a ${pct(TRINKET.bonus_chance)} chance to give you one more, up to your rank's cap.</div>
    <div class="sub">A hidden trinket, found by pure luck. It is now equipped for the rest of your game.</div>
    <button class="wbtn" data-legend="1">Equip</button></div>`;
  ov.addEventListener("click", () => { S.trinketNew = false; dirty = true; ov.remove(); rtab = "char"; render(); });
  document.body.append(ov);
  ov.querySelector("button").focus();
}
// ---- coming back: a card with what happened while the page was closed ----------------------------
function showAway(away, b, restedGain) {
  const h = Math.floor(away / 3600), m = Math.round(away % 3600 / 60), rested = Math.round(restedGain / 60), capH = BAL.offline.cap_hours;
  const ups = PROFS.filter(p => S.level[p.key] > b.level[p.key])
    .map(p => `<div class="tt-row"><span>${p.name}</span><span>${b.level[p.key]} → <b>${S.level[p.key]}</b></span></div>`);
  const gold = S.gold - b.gold, firsts = S.firsts.length - b.firsts, deaths = S.deaths - b.deaths;
  const ov = document.createElement("div"); ov.className = "legend-ov back-ov";
  ov.setAttribute("role", "dialog"); ov.setAttribute("aria-label", "While you were away");
  ov.innerHTML = `<div class="back-card frame"><div class="lk">Welcome Back</div>
    <div class="sub">Away ${h ? `${h}h ` : ""}${m}m${away > capH * 3600 ? ` <span class="nowrap">(progress counts up to ${capH}h)</span>` : ""}</div>
    <div class="back-list">${ups.join("") || `<div class="sub">No skill gained while you were away.</div>`}
      ${firsts > 0 ? `<div class="tt-row"><span>New Checks</span><span>${firsts}</span></div>` : ""}
      ${gold >= 1 ? `<div class="tt-row"><span>Gold</span><span class="coins">${coins(gold, true)}</span></div>` : ""}
      ${rested > 0 ? `<div class="tt-row rested" data-tip="Rested XP: Double XP for ${Math.round(S.rested / 60)} min. Items found while away wait for you and start when you come back."><span><img class="icon" src="${ic("spell_nature_sleep")}" alt="">Rested XP</span><span>+${rested} min</span></div>` : ""}
      ${deaths > 0 ? `<div class="tt-row tt-red"><span>Deaths</span><span>${deaths}</span></div>` : ""}</div>
    <button class="wbtn">Continue</button></div>`;
  ov.addEventListener("click", ev => { if (ev.target === ov || ev.target.closest("button")) ov.remove(); });
  document.body.append(ov);
  ov.querySelector("button").focus();
}
function renderSlots() {
  if (ambushView) renderAmbush();

  $("slots").html = slotHtml("gathering") + slotHtml("crafting");
  paintBars();
  refreshTip();
}
// The game moves 4 times a second; the bars are drawn every frame from the time since then, so they glide.
function paintBars() {
  if (!S) return;
  const since = Math.min((performance.now() - lastTick) / 1000, .5);
  for (const bar of $("slots").querySelectorAll("[data-cast]")) {
    const slot = bar.dataset.cast, a = actionOf(slot);
    if (!a) continue;
    const back = slot === "gathering" ? S.corpseUntil - S.clock - since : 0;
    if (S.corpseUntil > S.clock && slot === "gathering") {   // corpse run: the bar counts down to when you're back
      bar.firstElementChild.style.width = (clamp(1 - back / C.corpse_run, 0, 1) * 100).toFixed(2) + "%";
      bar.lastElementChild.textContent = `Back in ${Math.max(0, Math.ceil(back))}s`;
      continue;
    }
    const moving = a.kind !== "craft" || !missing(a.entry);
    const t = Math.min(a.time, (slot === "gathering" ? S.gatheringT : S.craftingT) + (moving ? since : 0));
    bar.firstElementChild.style.width = (t / a.time * 100).toFixed(2) + "%";
    bar.lastElementChild.textContent = a.kind === "ragnaros" ? `${fmtT(t)} / ${fmtT(a.time)}` : `${t.toFixed(1)}s / ${a.time.toFixed(1)}s`;
  }
  const fight = $("slots").querySelector("[data-fight]"), a = actionOf("gathering");
  if (!fight || !a || (a.kind !== "mob" && a.kind !== "ragnaros")) return;
  const t = Math.min(a.time, S.gatheringT + since);
  const fate = a.kind === "mob" && fateFor(a.entry);
  const fb = a.kind === "ragnaros" ? ragBars(t) : fightBars(a.entry, a.time, t, fate);
  const [foeBar, youBar] = fight.querySelectorAll(".sbar");
  foeBar.firstElementChild.style.width = pct(fb.foe / fb.foeMax);
  foeBar.querySelector("span > span:last-child").textContent = `${fb.foe.toLocaleString("en-US")} / ${fb.foeMax.toLocaleString("en-US")}`;
  youBar.firstElementChild.style.width = pct(fb.you / fb.youMax);
  youBar.querySelector("span > span:last-child").textContent = `${fb.you.toLocaleString("en-US")} / ${fb.youMax.toLocaleString("en-US")}`;
}
function frame() { paintBars(); requestAnimationFrame(frame); }

// Bags, in the middle panel: one tab per rank, then a section per kind of thing
function bagsHtml() {
  const have = n => Math.floor(S.stock[n] || 0);
  const all = [...GD.materials, ...GD.recipes].filter(e => have(e.name) >= 1);
  const total = GD.materials.reduce((t, e) => t + have(e.name) * sellValue(e.name), 0);
  if (bagTab === null) bagTab = Math.max(0, ...all.map(e => e.rank));
  const head = `<div class="dhead"><img class="icon lg" src="${ic(bagIconName())}" alt="">
      <div><h3 class="title">Bags</h3><div class="rk">Up to ${bagCap()} of each, spare gear ${gearCap()}. Extras sell while you play.</div></div>
      ${total ? `<button class="wbtn" data-sellall="1" style="margin-left:auto" title="Sell Materials: Sells every material. Spare gear stays.">Sell Materials · <span class="coins">${coins(total, true)}</span></button>` : ""}</div>`;
  const tabs = `<div class="rtabs" role="tablist">${RANKS.map((r, i) =>
    `<button class="${i === bagTab ? "on" : ""}" data-bt="${i}"><span>${r.name}</span><small>${r.start}-${r.cap}</small></button>`).join("")}</div>`;
  const r = bagTab, mats = k => GD.materials.filter(m => m.profession === k && m.rank === r);
  const tile = e => { const n = have(e.name), c = capOf(e.name);
    return `<div class="bitem ${n ? "" : "empty"}" data-go="${esc(e.name)}"><img class="icon" src="${ic(e.icon)}" alt="" data-item="${esc(e.name)}">
      <div class="bn"><span class="q${e.quality || 1}" data-item="${esc(e.name)}">${esc(e.name)}</span>
        <div class="sbar ${n >= c ? "full" : ""}"><i style="width:${pct(n / c)}"></i><span><span></span><span>${n} / ${c}</span></span></div></div>
      ${n ? `<button class="wbtn sell" data-sell="${esc(e.name)}" data-tip="Sell All ${n}" data-coins="${n * sellValue(e.name)}">Sell</button>` : ""}</div>`; };
  const section = (label, icon, list) => list.length ? `<div class="bsec"><div class="glabel">${icon ? `<img src="${ic(icon)}" alt="">` : ""}${label}</div><div class="bgrid">${list.map(tile).join("")}</div></div>` : "";
  const crafted = pred => GD.recipes.filter(e => e.rank === r && pred(e)).sort((a, b) => a.slot - b.slot);   // all of them, even at 0, like materials
  const spares = learned("enchanting") || GD.recipes.some(e => gearKind(e.role) && have(e.name) >= 1);   // spare gear is only kept with Enchanting
  return head + tabs + `<div class="bags">`
    + GATHER.filter(inRoom).map(k => section(P[k].name, P[k].icon, mats(k))).join("")
    + section("Cloth", P.combat.icon, mats("combat"))
    + (inRoom("enchanting") ? section("Enchanting", P.enchanting.icon, mats("enchanting")) : "")
    + (spares ? Object.entries(GEAR_KINDS).map(([g, label]) => section(`Spare ${label}`, "", crafted(e => gearKind(e.role) === g))).join("") : "")
    + `</div>`;
}
function renderDetail() {
  if (bagsOpen) return void ($("detail").html = bagsHtml());
  const k = selected, p = P[k], L = S.level[k], owned = ranks[k] || 0;
  if (!owned) { $("detail").html = `<div class="locked">🔒 ${p.name} isn't learned yet</div>`; return; }
  tab = Math.min(tab, 3);
  const head = `<div class="dhead"><img class="icon lg" src="${ic(p.icon)}" alt="">
      <div><h3 class="title">${p.name}</h3><div class="rk">${RANKS[owned - 1].name} · ${L} / ${cap(k)}</div></div>
      <div class="mini">${[["Speed", S.speedLv[k], BAL.gold.speed_step], ["XP", S.xpLv[k], BAL.gold.xp_step]].map(([l, lv, st]) =>
        `<span class="mt"><span class="mute">${l}</span>${pips(lv, shopMax(k))}<b>+${Math.round(lv * st * 100)}%</b></span>`).join("")}</div></div>`;
  const tabs = `<div class="rtabs" role="tablist">${RANKS.map((r, i) =>
    `<button class="${i === tab ? "on" : ""} ${i >= owned ? "locked" : ""}" data-t="${i}" ${i >= owned ? `title="Locked: this rank comes from ${solo ? "one of your checks" : "the multiworld"}"` : ""}><span>${i >= owned ? '<span class="lock">🔒 </span>' : ""}${r.name}</span><small>${r.start}-${r.cap}</small></button>`).join("")}</div>`;
  let body;
  if (tab >= owned) body = `<div class="locked">🔒 Locked</div>`;
  else if (p.kind === "combat") body = combatHtml();
  else body = rowsHtml(k);
  $("detail").html = head + tabs + body;
}
function checkLabel(done) { return `<span class="chk ${done ? "done" : "todo"}" title="${done ? "Check already sent" : "Doing this the first time sends a check"}">${done ? "✓ Sent" : "◆ Check"}</span>`; }
function rowsHtml(k) {
  const kind = P[k].kind === "crafting" ? "craft" : "gather";
  const list = thingsOf(k, tab).concat(kind === "craft" && tab === 3 && moltenCore ? GD.fire_resistance_set.filter(f => f.profession === k) : []);
  const bagIcon = ic(bagIconName());
  return `<div class="rows">` + list.map((e, i) => {
    const hr = kind === "craft" ? perHourCraft(k, e) : perHourGather(k, e);
    const running = (S.gathering && S.gathering.name === e.name) || (S.crafting && S.crafting.name === e.name);
    const done = e.legendary ? S.crafted.includes(e.name) : S.firsts.includes(e.name);
    const mats = isDe(e)
      ? `<ul class="mats de">${Object.entries(GEAR_KINDS).map(([g, label]) => { const n = spareGear(e.rank, g).reduce((t, x) => t + Math.floor(S.stock[x.name]), 0);
          return `<li><button class="pick ${deKindOf(e) === g ? "on" : ""} ${n ? "" : "short"}" data-de="${e.rank}:${g}" title="Disenchant spare ${label.toLowerCase()} of this rank">${label}<span class="have">${n}</span></button></li>`; }).join("")}</ul>`
      : kind === "craft"
      ? `<ul class="mats">${e.reagents.map(n => { const have = Math.floor(S.stock[n] || 0), need = qtyOf(e);
          return `<li class="${have < need ? "short" : ""}" data-item="${esc(n)}" data-go="${esc(n)}"><img src="${ic(BY_NAME[n].icon)}" alt=""><span>${need}× ${esc(n)}</span><span class="have">${have} / ${capOf(n)}</span></li>`; }).join("")}</ul>`
      : `<ul class="mats"><li><img src="${bagIcon}" alt=""><span>In Bags</span><span class="have">${Math.floor(S.stock[e.name] || 0)} / ${bagCap()}</span></li></ul>`;
    const rate = hr.c.name === "red" ? `<b class="c-red">${pct(hr.c.chance)}</b> per try<br><span title="Average time per success">~${fmtT(hr.t / hr.c.chance)} per success</span>`
      : hr.hr > 0 ? `${pace(hr.hr)}<br><span>${fmtT(hr.t)} each</span>` : `${S.level[k] >= 300 ? "Maxed" : e.legendary ? "Legendary" : "no skill"}<br><span>${fmtT(hr.t)} each</span>`;
    const legendLbl = e.legendary && !list[i - 1]?.legendary ? `<div class="legendary-lbl" style="grid-column:1/-1">Legendary · For Ragnaros</div>` : "";
    return `${legendLbl}<div class="row"><img class="icon" src="${ic(e.icon)}" alt="" data-item="${esc(e.name)}">
      <div class="info"><div class="nmline"><span class="nm q${e.quality}" data-item="${esc(e.name)}">${esc(e.name)}</span></div>
        <div class="meta">${lvl(hr.c, e.unlock)}${kind === "craft" ? `<span class="cat">${esc(title(e.role || e.slot))}</span>` : ""}</div>${mats}</div>
      ${e.legendary ? `<span></span>` : checkLabel(done)}
      <div class="rate">${rate}</div>
      <div class="act"><button class="wbtn ${running ? "on" : ""}" data-do="${isDe(e) ? "de" : kind}" data-name="${esc(e.name)}">${running ? "Stop" : isDe(e) ? "Disenchant" : ENCHANTS.includes(e.role) ? "Enchant" : kind === "craft" ? "Craft" : "Gather"}</button></div></div>`;
  }).join("") + `</div>`;
}
function combatHtml() {
  const zone = GD.mobs.filter(m => m.rank === tab);
  const yours = gearLevel(), cloth = BY_NAME[zone[0].cloth];
  return `<div class="zone"><span class="title">${zone[0].zone}</span><ul class="mats drops"><li data-item="${esc(cloth.name)}"><span class="mute">Drops</span><img src="${ic(cloth.icon)}" alt=""><span class="q${cloth.quality || 1}">${esc(cloth.name)}</span><span class="have">${Math.floor(S.stock[cloth.name] || 0)} / ${bagCap()}</span></li></ul></div><div class="mobs">` +
    zone.map(m => {
      const r = perHourFight(m), seen = S.firsts.includes(m.name), locked = S.level.combat < m.unlock;
      const rec = recommended(m), running = S.gathering?.kind === "mob" && S.gathering.name === m.name;
      const band = w => w >= .5 ? ["v-risky", `Risky · ${pct(w)}`] : ["v-deadly", `Deadly · ${pct(w)}`];
      const bare = deathChance(m), [cls, odds] = band(r.win), [bareCls, bareOdds] = band(1 - bare);   // bare: armor alone, no supplies
      const verdict = r.win < .995 ? `<span class="verdict ${cls}" title="You win ${pct(r.win)} of fights with your gear, bandages and Healing Potions">${odds}</span>`
        : bare <= .005 ? `<span class="verdict v-safe" title="You always win with your gear">Safe</span>`
        : `<span class="verdict v-safe" title="Safe: only while your bandages and Healing Potions last." data-without="${bareOdds}" data-without-cls="${bareCls}">Safe<img src="${ic(POTION_ICON)}" alt="with supplies"></span>`;
      const gear = `<span class="gear" style="color:${glColor(rec)}" title="Gear Level ${rec}: the armor you need to win 95% of these fights. Yours is ${yours}. Your weapon only changes how fast you kill."><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 4 5v6c0 5 3.4 9.4 8 11 4.6-1.6 8-6 8-11V5l-8-3z"/></svg>Gear Level ${rec}</span>`;
      return `<div class="mob ${m.boss ? "boss" : ""}"><img src="${m.image}" alt="">
        ${m.trait ? `<span class="trait" title="${GD.traits[m.trait].text}">${m.trait}</span>` : ""}
        <div class="plate"><span class="nm">${m.name}</span>
        <span class="lv">${lvl(r.c, m.unlock, outclassed(m) ? `, dies ${Math.round(outclassed(m) * 100)}% faster` : "")} Level ${m.level}${m.classification !== "Normal" ? " · " + m.classification : ""} · <span class="mhp">${Math.round(needDps(m) * mobBase(m)).toLocaleString("en-US")} HP</span></span></div>
        <div class="gearrow">${gear}${locked ? "" : verdict}</div>
        <div class="rate">${locked ? `<span class="mute">Not enough Combat skill yet</span>` : `${r.hr > 0 ? pace(r.hr) : "no skill"} · ${fmtT(r.t)} per kill`}</div>
        ${checkLabel(seen)}
        ${locked ? `<button class="wbtn" disabled>Requires Combat ${m.unlock}</button>` : `<button class="wbtn ${running ? "on" : ""}" data-do="mob" data-name="${esc(m.name)}">${running ? "Stop" : "Fight"}</button>`}</div>`;
    }).join("") + `</div>`;
}
function glColor(v) {
  const stops = [[0, [157, 157, 157]], [20, [255, 255, 255]], [40, [30, 255, 0]], [60, [0, 112, 221]], [80, [163, 53, 238]], [100, [255, 128, 0]]];
  v = clamp(v, 0, 100);
  for (let i = 1; i < stops.length; i++) if (v <= stops[i][0]) {
    const [a, ca] = stops[i - 1], [b, cb] = stops[i], f = (v - a) / (b - a);
    return `rgb(${ca.map((c, j) => Math.round(c + (cb[j] - c) * f)).join(",")})`;
  }
  return "rgb(255,128,0)";
}

function eqBox(name, slot, extra = "", tip = "") {
  if (!name) return `<div class="eq empty" title="${slot}: empty"><img src="${ic(GD.ui_icons["slot_" + slot] || GD.ui_icons.slot_Bag)}" alt="${slot} empty"></div>`;
  const e = BY_NAME[name];
  return `<div class="eq q${e.quality || 1}" data-item="${esc(name)}"${tip ? ` data-note="${esc(tip)}"` : ""}><img src="${ic(e.icon)}" alt="${esc(name)}">${extra}</div>`;
}
function renderPane() {
  document.querySelectorAll(".tabs button").forEach(b => { b.classList.toggle("on", b.dataset.tab === rtab); b.classList.toggle("open", b.dataset.tab === "bags" && bagsOpen); });
  const el = $("pane");
  if (rtab === "char") {
    const gl = gearLevel(), fighting = S.gathering?.kind === "mob" ? MOB[S.gathering.name] : null;
    const now = fighting ? (WEAPONS.find(w => S.weapons[w] && GD.traits[fighting.trait]?.weapon === w) || (S.weapons.Sword ? "Sword" : null)) : null;
    // potions and food: one fixed slot per kind, in the profession list's order (fighting, gathering, crafting),
    // the fire ones last once you have some. The icon is the one running
    // or used next, the timer shows while its buff runs, and the pips under it count how many you have left.
    const kindIcon = kind => GD.recipes.find(r => r.role === kind)?.icon;
    const enchantBox = kind => { const r = GD.recipes.find(x => x.role === kind && x.rank === S.enchants[kind]);
      return r ? eqBox(r.name, "") : `<div class="eq empty" title="${title(kind)}: none yet. Cast one with Enchanting."><img src="${ic(kindIcon(kind))}" alt="No ${kind.toLowerCase()}" style="filter:grayscale(1)"></div>`; };
    // the elixir and the food you picked glow, with the timer of the one running; click another to switch.
    // Cleansing potions: click to drink one.
    const supplySlot = kind => {
      const list = S.supplies[kind] || [], on = active(S.buffs, kind) ? S.buffs[kind] : null;
      const best = [...list].sort((a, b) => tier(b) - tier(a))[0], group = BUFF_GROUP[kind], picked = group && S.pick[group] === kind;
      const ward = kind === CLEANSE && warded() ? S.wardUntil - S.clock : 0, wait = kind === CLEANSE ? cleanseWait() : 0;
      const act = group ? (picked ? (on ? "Running" : "Picked: runs when you have one") : list.length ? "Click to run this one instead" : "")
        : kind === CLEANSE ? (wait ? `Ready again in ${fmtT(wait)}` : list.length ? "Click to drink one" : "") : "";
      const paused = S.paused[kind];
      const tip = `${title(kind)}: ${list.length} / ${BAL.buffs.keep} in stock${on ? `, ${fmtT(on.until - S.clock)} left` : ""}${paused ? `, ${fmtT(paused.left)} left on a paused one` : ""}${ward ? `, warded for ${fmtT(ward)}` : ""}${act ? `. ${act}` : ""}`;
      const timer = on ? fmtT(on.until - S.clock) : ward ? fmtT(ward) : wait ? fmtT(wait) : "";
      let box = on || best || paused ? eqBox(on?.name || paused?.name || best, "", timer ? `<span class="timer">${timer}</span>` : "", tip)
        : `<div class="eq empty" title="${tip}"><img src="${ic(kindIcon(kind))}" alt="${tip}" style="filter:grayscale(1)"></div>`;
      const click = group && !picked && (list.length || paused) ? `data-pick="${esc(kind)}"` : kind === CLEANSE && list.length && !wait ? `data-cleanse="1"` : "";
      box = box.replace('class="eq', `${click} class="eq${picked ? " picked" : ""}${click ? " use" : ""}`);
      return `<div class="sup">${box}<div class="stock" role="img" aria-label="${list.length} of ${BAL.buffs.keep} left">${"<i></i>".repeat(list.length)}${"<i class=\"off\"></i>".repeat(BAL.buffs.keep - list.length)}</div></div>`;
    };
    const supplyRow = (label, kinds) => `<div class="subh">${label}</div><div class="irow">${kinds.map(supplySlot).join("")}</div>`;
    const frMissing = f => `<div class="eq empty" title="${esc(f.name)}: ${f.slot === "Potion" || f.slot === "Food" ? "none in your bags" : "not crafted yet"} (${P[f.profession].name} ${f.unlock}). For the Ragnaros fight."><img src="${ic(f.icon)}" alt="" style="filter:grayscale(1)"></div>`;
    el.html = `<div class="doll">
        <div class="col">${["Head", "Shoulder", "Back", "Chest"].map(s => eqBox(S.armor[s], s)).join("")}</div>
        <div class="stats"><div><div class="v" title="DPS: damage per second with your best weapon, Shop speed, Weapon enchant and Damage elixir included. A weapon matching a creature's trait deals more.">${Math.round(weaponDps(null) * speed("combat") * (1 + buffValue("Damage elixir")))}</div><div class="k">DPS</div></div>
          <div><div class="v hp" title="HP: refills after every fight. Armor and the Armor enchant raise it; bandages and Healing Potions help in risky fights.">${Math.round(maxHp()).toLocaleString("en-US")}</div><div class="k">HP</div></div>
          <div title="Gear Level: how tough your armor makes you, from your HP (Armor enchant included). A full white set is 25, green 50, blue 75, purple 100. Compare it with a creature's Gear Level."><div class="v gl" style="color:${glColor(gl)}">${gl}</div><div class="k">Gear Level</div><div class="glbar"><i style="left:${gl}%"></i></div></div></div>
        <div class="col">${["Hands", "Legs", "Feet"].map(s => eqBox(S.armor[s], s)).join("")}${S.trinket ? eqBox(TRINKET.name, "Trinket").replace('class="eq', 'class="eq trinket') : ""}</div></div>
      <div class="weapons" style="margin-top:14px">${WEAPONS.map(w => `<div class="${w === now ? "now" : ""}">${S.weapons[w] ? eqBox(S.weapons[w], "MainHand")
        : `<div class="eq empty" title="${w}: ${STRONG[w]} Craft one with Blacksmithing."><img src="${ic(GD.ui_icons.slot_MainHand)}" alt="${w} empty"></div>`}${w}</div>`).join("")}</div>
      <div class="subh">Tools</div>
      <div class="irow">${GATHER.slice().sort().map(k => S.tools[k] ? eqBox(S.tools[k], "MainHand") : `<div class="eq empty" title="${P[k].name} tool: craft one with Engineering"><img src="${ic(P[k].icon)}" alt="" style="filter:grayscale(1)"></div>`).join("")}</div>
      ${supplyRow("Potions", hasCleanse() ? [...ELIXIRS, CLEANSE] : ELIXIRS)}
      ${supplyRow("Food", FOODS)}
      <div class="subh">${inRoom("first_aid") ? "First Aid" : "Healing"}</div><div class="irow">${supplySlot("Healing")}${inRoom("first_aid") ? supplySlot("Bandage") : ""}</div>
      ${inRoom("enchanting") ? `<div class="subh">Enchants</div><div class="irow">${ENCHANTS.map(enchantBox).join("")}</div>` : ""}
      ${moltenCore && slotData.goal !== "master_professions" ? `<div class="subh">Fire Resistance Set</div><div class="irow">${FR_PIECES.map(f => S.crafted.includes(f.name) ? eqBox(f.name, f.slot) : frMissing(f)).join("")}
        ${FR_SUPPLIES.map(([kind, f]) => (S.supplies[kind] || []).length ? supplySlot(kind) : frMissing(f)).join("")}</div>` : ""}`;
  } else if (rtab === "shop") {
    const track = (k, label, lv, step, kind) => {
      const cost = shopCost(lv), can = cost <= S.gold, max = lv >= BAL.gold.steps, locked = !max && lv >= shopMax(k);
      const next = RANKS[BAL.gold.steps_by_rank.findIndex(n => n > lv)]?.name;
      return `<div class="trk"><span class="tl">${label}</span>${pips(lv, shopMax(k))}<span class="bonus">+${Math.round(lv * step * 100)}%</span>
        ${max ? `<span class="maxed">Max</span>` : locked ? `<button class="wbtn dim" aria-disabled="true" aria-label="Locked" title="Locked: ${ranks[k] ? `more levels open with the ${next} rank` : `${P[k].name} isn't learned yet`}."><span class="lockic" aria-hidden="true">🔒</span></button>`
          : `<button class="wbtn ${can ? "" : "dim"}" data-buy="${k}:${kind}" title="${label} level ${lv + 1}: +${Math.round((lv + 1) * step * 100)}% ${label === "XP" ? "skill gain" : "speed"}.${can ? "" : " Not enough gold."}"><span class="coins">${coins(cost, true)}</span></button>`}</div>`;
    };
    el.html = `<div class="shophead"><span>Permanent upgrades. Each level costs double the last; more open with each rank.</span><span class="coins">${coins(S.gold)}</span></div>` +
      GROUPS.map(([label, kind]) => `<div class="glabel" style="padding:12px 0 2px">${label}</div>` + byKind(kind).map(p =>
        `<div class="trainer"><img class="icon" src="${ic(p.icon)}" alt=""><div class="tn">${p.name}</div>
        ${track(p.key, "Speed", S.speedLv[p.key], BAL.gold.speed_step, "speed")}${track(p.key, "XP", S.xpLv[p.key], BAL.gold.xp_step, "xp")}</div>`).join("")).join("");
  } else {
    renderLog(el);
  }
}
const needLine = (have, want, label, tip) => `<li class="${have >= want ? "ok" : "no"}" title="${label}: ${tip}">${have >= want ? "✓" : "·"} ${label} ${Math.round(have).toLocaleString("en-US")} / ${want.toLocaleString("en-US")}</li>`;
function ragButton(odds) {
  const fighting = S.gathering?.kind === "ragnaros", wait = S.ragReadyAt - S.clock;
  const label = !fighting && wait > 0 ? `Ready in ${Math.floor(Math.ceil(wait) / 60)}:${String(Math.ceil(wait) % 60).padStart(2, "0")}` : `Fight Ragnaros · Win ${pct(odds.win)}`;
  return `<li><button class="wbtn ragbtn" data-rag="1" ${fighting || wait > 0 ? "disabled" : ""} title="Fight Ragnaros: Each attempt uses up a Fire Protection Potion, a Dragonbreath Chili, a bandage and a Healing Potion, if you have them. Attempts are ${BAL.ragnaros.cooldown_minutes} min apart.">${label}</button></li>`;
}
function renderGoal() {
  const g = slotData.goal || "ragnaros", need = slotData.professions_to_master || 6;
  const showRag = g !== "master_professions", showMaster = g !== "ragnaros";
  const odds = ragnarosOdds();
  let html = showRag ? `<img src="https://wow.zamimg.com/modelviewer/classic/webthumbs/npc/113/11121.png" alt="Ragnaros"><div>`
    : `<img class="icon master" src="${ic("inv_misc_book_11")}" alt=""><div>`;
  if (showRag) html += `<div class="title" style="font-size:15px">Defeat Ragnaros</div><ul>
      ${moltenCore ? `<li class="ok" title="Molten Core: Opens the fight against Ragnaros.">✓ Molten Core</li>` : `<li class="no" title="Molten Core: Opens the fight against Ragnaros. It comes from ${solo ? "one of your checks" : "the multiworld"}.">✗ Molten Core</li>`}
      ${needLine(odds.dps, BAL.ragnaros.dps_need, "Weapon DPS", "Your best weapon against Ragnaros (an Axe or Thunderfury does the most), with your Weapon enchant and Damage elixir. Shop speed doesn't count in this fight.")}
      ${needLine(odds.hp, BAL.ragnaros.hp_need, "Health", "From your armor and Armor enchant, plus your best bandage and Healing Potion, both used up by each attempt.")}
      ${needLine(S.level.combat, 300, "Combat Skill", "Each point toward 300 helps more than the last.")}
      ${needLine(odds.fr, BAL.ragnaros.fr_need, "Fire Resistance", "From the Fire Resistance set: its gear (worn only for this fight), plus the potion and food, both used up by each attempt.")}
      ${S.ragnarosWon ? `<li class="ok">✓ Ragnaros defeated</li>` : moltenCore ? ragButton(odds) : ""}</ul>`;
  if (showMaster) {   // which ones are done, and the closest ones still to go
    const done = PROFS.filter(p => inRoom(p.key) && S.level[p.key] >= 300).map(p => p.name);
    const next = PROFS.filter(p => inRoom(p.key) && S.level[p.key] < 300).sort((a, b) => S.level[b.key] - S.level[a.key]).slice(0, 3);
    html += `<div class="title" style="font-size:15px">Master Professions</div><ul>
      ${needLine(masteredCount(), need, "Professions at 300", `Bring any ${need} professions to 300.${done.length ? ` Done: ${done.join(", ")}.` : ""}`)}
      ${masteredCount() >= need ? `<li class="ok">✓ Professions mastered</li>` : next.length ? `<li class="mute">Closest: ${next.map(p => `${p.name} ${S.level[p.key]}`).join(", ")}</li>` : ""}</ul>`;
  }
  if (showRag && !S.ragnarosWon) html += `<ul><li class="mute">Your win chance comes from your Weapon DPS, Health, Combat skill and Fire Resistance.</li></ul>`;
  $("goal").html = html + `</div>`;
}
// While a button is pressed, the timed redraws wait: replacing the button under the mouse or finger
// would lose the click. One entry per finger; 10s at most, in case a release never reaches the page.
const pressed = new Map();   // pointerId -> when it went down on a button
const holding = () => [...pressed.values()].some(t => performance.now() - t < 10000);
document.addEventListener("pointerdown", ev => { if (ev.button === 0 && ev.target.closest?.("button")) pressed.set(ev.pointerId, performance.now()); }, true);
["pointerup", "pointercancel", "lostpointercapture"].forEach(t => document.addEventListener(t, ev => pressed.delete(ev.pointerId), true));
document.addEventListener("dragstart", () => pressed.clear(), true);
window.addEventListener("blur", () => pressed.clear());
function render() {
  if (S && S.gold > GOLD_CAP) S.gold = GOLD_CAP;
  if (!S) return;
  renderHeader(); renderList(); $("vt-main").html = bagsOpen ? "Bags" : `<span class="nm-long">${P[selected].name}</span><span class="nm-short">${TAB_SHORT[selected] || P[selected].name}</span>`; renderSlots(); renderDetail(); renderPane(); renderGoal(); renderLegend();
  refreshTip();
}

// ---- input -------------------------------------------------------------------------------
document.addEventListener("click", ev => {
  const t = ev.target.closest("button, [data-pick], [data-cleanse], [data-go]");
  if (!t || !S) return;
  if (t.matches(".prof")) { bagsOpen = false; selected = t.dataset.k; tab = rankTabFor(selected); showView("main"); render(); return; }
  if (t.dataset.go) { goTo(t.dataset.go); return; }
  if (t.dataset.tab === "bags") { bagsOpen = !bagsOpen; bagTab = null; if (bagsOpen) showView("main"); render(); return; }
  if (t.dataset.bt !== undefined) { bagTab = +t.dataset.bt; renderDetail(); return; }
  if (t.dataset.t !== undefined) { tab = +t.dataset.t; (S.lastTab ||= {})[selected] = tab; dirty = true; renderDetail(); return; }
  if (t.dataset.tab) { rtab = t.dataset.tab; renderPane(); return; }
  if (t.dataset.do) {
    const name = t.dataset.name, slot = t.dataset.do === "craft" ? "crafting" : "gathering";
    const same = S[slot] && S[slot].name === name;
    S[slot] = same ? null : { kind: t.dataset.do === "de" ? "craft" : t.dataset.do, name };
    if (slot === "gathering") S.gatheringT = 0; else S.craftingT = 0;
    dirty = true; render(); return;
  }
  if (t.dataset.pick) { pickBuff(t.dataset.pick); dirty = true; renderPane(); return; }
  if (t.dataset.cleanse) { cleanse(); dirty = true; render(); return; }
  if (t.dataset.de) { const [r, g] = t.dataset.de.split(":"); S.deKind[r] = g; dirty = true; renderDetail(); return; }
  if (t.dataset.buy) { const [k, kind] = t.dataset.buy.split(":"); buy(k, kind); dirty = true; return; }
  if (t.dataset.sell) { sellAll(t.dataset.sell); dirty = true; return; }
  if (t.dataset.sellall) { sellEverything(); dirty = true; return; }
  if (t.dataset.rag) {   // every attempt starts the cooldown, even one you leave or lose at once
    if (S.gathering?.kind === "ragnaros" || S.clock < S.ragReadyAt) return;
    S.gathering = { kind: "ragnaros", name: "Ragnaros" }; S.gatheringT = 0; S.ragReadyAt = S.clock + BAL.ragnaros.cooldown_minutes * 60;
    ragFate(S.gathering); save();   // rolled and saved right away: a refresh or crash must not reroll it or reset the cooldown
    dirty = true; render(); return;
  }
});
// Clicking a reagent, a bag item or what you're doing opens the page it comes from: its profession, at its rank
function goTo(name) {
  const m = MOB[name], e = m || BY_NAME[name], k = m ? "combat" : e?.profession;
  if (!k || !learned(k)) return;
  bagsOpen = false; selected = k; tab = e.rank; showView("main"); render();
}
// Which rank to show when opening a profession: always the one you last looked at. The first time,
// the highest rank you own with something orange or yellow (still worth XP), else anything doable.
function rankTabFor(k) {
  const owned = ranks[k] || 1, last = S.lastTab?.[k];
  if (last !== undefined && last < owned) return last;
  const good = e => ["orange", "yellow"].includes(colorOf(S.level[k], e.unlock).name);
  for (let r = owned - 1; r > 0; r--) if (thingsOf(k, r).some(good)) return r;
  for (let r = owned - 1; r > 0; r--) if (thingsOf(k, r).some(e => e.unlock <= S.level[k])) return r;
  return 0;
}
// Phone: the tab bar shows one view at a time (Professions, the open profession, Character).
function showView(v) {
  document.body.dataset.view = v; window.scrollTo(0, 0);
  document.querySelectorAll(".vtabs [data-view]").forEach(b => b.dataset.view === v ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current"));
}
$("vtabs").onclick = ev => { const b = ev.target.closest("[data-view]"); if (b) showView(b.dataset.view); };
$("to-connect").onclick = $("to-menu").onclick = () => { save(); location.href = location.pathname; };

// ---- connect screen ------------------------------------------------------------------------
// the remove button on a recent room: an X, then a green check to confirm
const X_PATH = "M5 5l6 6M11 5l-6 6", CHECK_PATH = "M4.5 8.5l2.3 2.3 4.7-5.3";
function showRecent() {
  let rooms = [];
  try { rooms = JSON.parse(lsGet("skillup:rooms") || "[]"); } catch {}
  if (!soloSaved()) rooms = rooms.filter(r => !r.solo);
  const status = r => r.done ? "Goal complete" : `${r.checks}/${r.total || 220} checks`;
  $("recent").html = rooms.length ? `<div class="glabel" style="padding:0">Recent Rooms</div>` + rooms.map(r => r.solo
    ? `<button type="button" data-solo="1"><b>Solo Game<span class="tag-solo">Solo</span></b><span class="mute" style="font-size:12.5px">${new Date(r.at).toLocaleDateString()}</span>
       <span class="mute" style="font-size:13px">Saved in this browser · ${status(r)}</span></button>`
    : `<div class="rrow"><button type="button" data-server="${esc(r.server)}" data-slot="${esc(r.slot)}"><b>${esc(r.slot)}</b><span class="mute" style="font-size:12.5px">${new Date(r.at).toLocaleDateString()}</span>
     <span class="mute" style="font-size:13px">${esc(r.server)} · ${status(r)}</span></button>
     <button type="button" class="xbtn" data-forget="${esc(r.server)}|${esc(r.slot)}" aria-label="Remove from list" data-tip="Remove from list"><svg viewBox="0 0 16 16"><path d="${X_PATH}"/></svg></button></div>`).join("") : "";
  showSolo(false);
}
$("recent").addEventListener("click", ev => {
  const b = ev.target.closest("button");
  if (!b) return;
  if (b.dataset.forget) {   // first click turns the X into a green check, the second removes it
    if (!b.classList.contains("ask")) {
      b.classList.add("ask"); setTip(b, "Click again to remove");
      b.querySelector("path").setAttribute("d", CHECK_PATH);
      return;
    }
    let rooms = [];   // only drops it from the list; the room's progress stays saved
    try { rooms = JSON.parse(lsGet("skillup:rooms") || "[]"); } catch {}
    lsSet("skillup:rooms", JSON.stringify(rooms.filter(r => r.solo || `${r.server}|${r.slot}` !== b.dataset.forget)));
    showRecent(); return refreshTip();   // its tooltip goes away with it
  }
  if (b.dataset.solo) return startSolo();
  $("c-server").value = b.dataset.server; $("c-slot").value = b.dataset.slot; $("connect-form").requestSubmit();
});
// Leaving the row (or tapping elsewhere on a phone) turns a pending check back into an X.
const unask = ev => {
  const a = $("recent").querySelector(".xbtn.ask");
  if (!a || a.closest(".rrow").contains(ev.target)) return;
  a.classList.remove("ask"); setTip(a, "Remove from list"); a.querySelector("path").setAttribute("d", X_PATH);
};
document.addEventListener("pointerover", unask); document.addEventListener("pointerdown", unask);
// Solo play: one game per browser, no server. Starting a new one replaces the old one.
function showSolo(open) {
  const saved = soloSaved();
  if (!open) {
    $("solo").html = saved
      ? `<button type="button" class="wbtn" data-solo-new="1" style="background:none;border-color:var(--steel-dk)">New Solo Game</button>`
      : `<div class="or">No room? Play on your own.</div><button type="button" class="wbtn" data-solo-new="1">Play Solo</button>`;
  } else {
    const opt = (v, t, on) => `<option value="${v}" ${on ? "selected" : ""}>${t}</option>`;
    $("solo").html = `<div class="glabel" style="padding:0">New Solo Game</div>
      <div class="fld"><label for="s-goal">Goal</label><select id="s-goal">${opt("ragnaros", "Defeat Ragnaros", 1)}${opt("master_professions", "Master Professions")}</select></div>
      <div class="fld" id="s-master-f" hidden><label for="s-master">Professions to Master</label><input id="s-master" type="number" min="1" max="${PROFS.length}" value="6"></div>
      <div class="row2"><div class="fld"><label for="s-speed">Game Speed</label><select id="s-speed">${opt("long", "Long (~22 h)")}${opt("normal", "Normal (~12 h)", 1)}${opt("sync", "Sync (~4 h)")}</select></div>
      <div class="fld"><label for="s-pair">Starting Pair</label><select id="s-pair">${opt("random", "Random", 1)}${Object.entries(PAIRS).map(([g, c]) => opt(g, `${P[g].name} + ${P[c].name}`)).join("")}</select></div></div>
      ${saved ? `<div class="warn">This replaces your solo game in this browser (${saved.solo.checked.length}/${Object.keys(saved.solo.placement).length} checks).</div>` : ""}
      <button type="button" class="wbtn" data-solo-start="1">${saved ? "Replace It and Start" : "Start"}</button>
      <button type="button" class="wbtn" data-solo-cancel="1" style="background:none;border-color:var(--steel-dk)">Cancel</button>`;
    $("s-goal").onchange = () => $("s-master-f").hidden = $("s-goal").value === "ragnaros";
  }
}
$("solo").addEventListener("click", ev => {
  const b = ev.target.closest("button");
  if (!b) return;
  if (b.dataset.soloNew) showSolo(true);
  else if (b.dataset.soloCancel) showSolo(false);
  else if (b.dataset.soloStart) startSolo({ goal: $("s-goal").value, professions_to_master: clamp(+$("s-master").value || 6, 1, PROFS.length),
    game_speed: $("s-speed").value, starting_pair: $("s-pair").value });
});
$("connect-form").addEventListener("submit", ev => {
  ev.preventDefault();
  const server = $("c-server").value || "archipelago.gg:38281", slot = $("c-slot").value.trim();
  if (!slot) { $("c-err").textContent = "Enter your slot name."; return; }
  connect(server, slot, $("c-pass").value);
});
{
  const q = new URLSearchParams(location.search);
  if (q.get("server")) $("c-server").value = q.get("server");
  if (q.get("slot")) $("c-slot").value = q.get("slot");
  try { const pw = sessionStorage.getItem("skillup:pass"); if (pw !== null) { $("c-pass").value = pw; sessionStorage.removeItem("skillup:pass"); } } catch {}
  showRecent();
  // A bookmarked link with both server and slot goes straight into the game.
  if (q.get("server") && q.get("slot")) $("connect-form").requestSubmit();
}

// ---- main loop ------------------------------------------------------------------------------
let lastTick = 0, started = false;
function startGame() {
  started = true;
  $("connect").hidden = true;
  ["top", "vtabs", "game", "foot"].forEach(id => $(id).hidden = false);
  renderAudio(); playMusic(); setupAwake();
  if (!learned(selected)) selected = PROFS.find(p => learned(p.key))?.key || "combat";
  tab = rankTabFor(selected);
  const back = catchUpOffline();
  addRested(restedHeld); restedHeld = 0;
  resendAllChecks(); flushChecks(); checkGoal(true);   // solo: checks done while away hand out their items now
  if (back) showAway(back.away, back.before, S.rested - back.rested);
  save();
  render();
  lastTick = performance.now();
  setInterval(tick, 250);
  requestAnimationFrame(frame);
  setInterval(() => { if (dirty) save(); }, 20000);
  document.addEventListener("visibilitychange", () => { if (document.hidden) save(); });
  window.addEventListener("pagehide", () => save());
}
let renderAcc = 0;
function tick() {
  if (replaced) return;
  const now = performance.now(), dt = (now - lastTick) / 1000;
  lastTick = now;
  if (dt > 300) { catchUp(dt); render(); return; }
  if (!S.goalSent && !goalDone()) S.played = (S.played || 0) + dt;   // time played with the page open, up to the goal
  advance(dt, false);
  if (S.gathering || S.crafting) dirty = true;
  flushChecks(); checkGoal(); combatSounds(); musicForFight();
  renderAcc += dt;
  if (holding()) return;   // catches up on the next tick after you let go
  if (renderAcc >= 1) { renderAcc = 0; render(); } else renderSlots();
}
