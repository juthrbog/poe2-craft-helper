import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseItem } from '../src/parse-item.ts'
import { loadData } from '../src/data.ts'
import {
  armourTagFromDefences,
  canRollOnBase,
  findBase,
  pageFromItemClass,
  possibleMods,
  possibleModsFromPool,
  resolvePage,
  slotLimits,
  statTemplate,
  tierFromValue,
} from '../src/lookup.ts'
import type { FamilyGroup, ModEntry, PageMods, ParsedItem } from '../src/types.ts'

const fixturesDir = fileURLToPath(new URL('./fixtures/', import.meta.url))
const data = loadData()

function fixture(name: string): ParsedItem {
  return parseItem(readFileSync(fixturesDir + name, 'utf8'))
}

function emptyItem(over: Partial<ParsedItem> = {}): ParsedItem {
  return {
    itemClass: null,
    rarity: null,
    name: null,
    baseType: null,
    itemLevel: null,
    corrupted: false,
    unidentified: false,
    defences: { armour: false, evasion: false, energyShield: false },
    mods: [],
    raw: '',
    ...over,
  }
}

function mod(over: Partial<ModEntry>): ModEntry {
  return {
    name: 'X',
    type: 'prefix',
    pool: 'normal',
    family: 'F',
    level: 1,
    tier: 1,
    text: '+(1-2) to X',
    ranges: [[1, 2]],
    weight: 1000,
    spawnTags: [],
    craftTags: [],
    ...over,
  }
}

function onItem(groups: FamilyGroup[]): string[] {
  return groups.filter((g) => g.onItem).map((g) => `${g.family}:${g.onItem!.name}`)
}

// --- small helpers ---------------------------------------------------------

test('statTemplate makes item lines and data lines look the same', () => {
  assert.equal(statTemplate('+116(100-119) to maximum Life'), '+# to maximum life')
  assert.equal(statTemplate('+(225-250) to maximum Life'), '+# to maximum life')
  assert.equal(statTemplate('+25 to Strength'), '+# to strength')
  assert.equal(statTemplate('Adds 1(1-4) to 50(46-66) Lightning Damage'), statTemplate('Adds (1-4) to (46-66) Lightning Damage'))
  assert.equal(statTemplate('48(50-46)% reduced Duration of Bleeding on You'), '#% reduced duration of bleeding on you')
  assert.equal(statTemplate('(2.1-3) Life Regeneration per second'), statTemplate('4.7(4.1-6) Life Regeneration per second'))
})

test('armourTagFromDefences builds the attribute tag', () => {
  const d = (armour: boolean, evasion: boolean, energyShield: boolean) => ({ armour, evasion, energyShield })
  assert.equal(armourTagFromDefences(d(true, false, false)), 'str_armour')
  assert.equal(armourTagFromDefences(d(false, true, true)), 'dex_int_armour')
  assert.equal(armourTagFromDefences(d(true, true, true)), 'str_dex_int_armour')
  assert.equal(armourTagFromDefences(d(false, false, false)), null)
})

test('slotLimits by rarity', () => {
  assert.deepEqual(slotLimits(emptyItem({ rarity: 'Magic' })), { prefixes: 1, suffixes: 1 })
  assert.deepEqual(slotLimits(emptyItem({ rarity: 'Rare' })), { prefixes: 3, suffixes: 3 })
  assert.deepEqual(slotLimits(emptyItem({ rarity: 'Rare', itemClass: 'Jewels' })), { prefixes: 2, suffixes: 2 })
  assert.deepEqual(slotLimits(emptyItem({ rarity: 'Normal' })), { prefixes: 0, suffixes: 0 })
  assert.equal(slotLimits(emptyItem({ rarity: 'Unique' })), null)
  assert.equal(slotLimits(emptyItem()), null)
})

test('tierFromValue finds the tier whose range holds the value', () => {
  const tiers = [
    { name: 'Big', level: 50, tier: 1, text: '+(10-20) to X', ranges: [[10, 20]] as [number, number][], weight: null },
    { name: 'Small', level: 1, tier: 2, text: '+(1-9) to X', ranges: [[1, 9]] as [number, number][], weight: null },
    { name: 'Fixed', level: 1, tier: 3, text: '15% reduced Y', ranges: [] as [number, number][], weight: null },
  ]
  assert.equal(tierFromValue(tiers, '+12 to X')?.name, 'Big')
  assert.equal(tierFromValue(tiers, '+5(1-9) to X')?.name, 'Small')
  assert.equal(tierFromValue(tiers, '15% reduced Y')?.name, 'Fixed')
  assert.equal(tierFromValue(tiers, '+50 to X'), null)
})

// --- resolvePage -----------------------------------------------------------

test('resolvePage: rare uses the base type line', () => {
  assert.equal(resolvePage(fixture('rare-body-armour-str.txt'), data.bases, data.pages)?.page, 'Body_Armours_str')
  assert.equal(resolvePage(fixture('rare-body-armour-int-sidekick.txt'), data.bases, data.pages)?.page, 'Body_Armours_int')
  assert.equal(resolvePage(fixture('rare-wand.txt'), data.bases, data.pages)?.page, 'Wands')
  assert.equal(resolvePage(fixture('plain-rare-jewel.txt'), data.bases, data.pages)?.page, 'Emerald')
})

test('resolvePage: magic finds the longest base name inside the name line', () => {
  const item = fixture('magic-two-hand-mace.txt')
  assert.equal(item.baseType, null)
  assert.equal(findBase(item, data.bases)?.name, 'Temple Maul')
  assert.equal(resolvePage(item, data.bases, data.pages)?.page, 'Two_Hand_Maces')
  // "Ruby" and "Ring" are bases too; the longest match wins.
  const ring = emptyItem({ itemClass: 'Rings', rarity: 'Magic', name: 'Glinting Ruby Ring of the Whelpling' })
  assert.equal(findBase(ring, data.bases)?.name, 'Ruby Ring')
})

test('resolvePage: an old quality word in the base line falls back to a substring match', () => {
  const item = fixture('plain-rare-bow.txt')
  assert.equal(item.baseType, 'Expert Composite Bow')
  assert.equal(findBase(item, data.bases)?.name, 'Composite Bow')
  assert.equal(resolvePage(item, data.bases, data.pages)?.page, 'Bows')
})

test('resolvePage: unknown base falls back to the item class and the defences', () => {
  const body = emptyItem({
    itemClass: 'Body Armours',
    rarity: 'Rare',
    baseType: 'Made Up Vest',
    defences: { armour: false, evasion: true, energyShield: true },
  })
  assert.equal(resolvePage(body, data.bases, data.pages)?.page, 'Body_Armours_dex_int')
  const wand = emptyItem({ itemClass: 'Wands', rarity: 'Rare', baseType: 'Made Up Wand' })
  assert.equal(resolvePage(wand, data.bases, data.pages)?.page, 'Wands')
  const jewel = emptyItem({ itemClass: 'Jewels', rarity: 'Rare', baseType: 'Strange Time-Lost Ruby' })
  assert.equal(pageFromItemClass(jewel, data.pages)?.page, 'Time-Lost_Ruby')
  const tablet = emptyItem({ itemClass: 'Tablets', rarity: 'Magic', name: 'Odd Breach Tablet of Stuff' })
  assert.equal(pageFromItemClass(tablet, data.pages)?.page, 'Breach_Tablet')
  // Armour with no defence line: we cannot pick the attribute variant.
  assert.equal(resolvePage(emptyItem({ itemClass: 'Gloves', baseType: 'Made Up Gloves' }), data.bases, data.pages), null)
  assert.equal(resolvePage(emptyItem({ itemClass: 'Nothing' }), data.bases, data.pages), null)
})

test('resolvePage: a known base without poe2db data gives null', () => {
  const item = emptyItem({ itemClass: 'Crest Shields', rarity: 'Rare', name: 'X', baseType: 'Blacksteel Crest Shield' })
  assert.equal(findBase(item, data.bases)?.page, null)
  assert.equal(resolvePage(item, data.bases, data.pages), null)
})

test('every fixture resolves to a page', () => {
  for (const f of readdirSync(fixturesDir).filter((f) => f.endsWith('.txt'))) {
    assert.ok(resolvePage(fixture(f), data.bases, data.pages), f)
  }
})

// --- possibleMods: real data ---------------------------------------------

test('possibleMods: rare str body armour at ilvl 80', () => {
  const item = fixture('rare-body-armour-str.txt')
  const res = possibleMods(data.loadPageMods('Body_Armours_str'), item)
  assert.equal(res.page, 'Body_Armours_str')
  assert.equal(res.itemLevel, 80)
  const life = res.prefixes.find((g) => g.family === 'IncreasedLife')!
  assert.equal(life.tiers.length, 13)
  assert.equal(life.tiers[0].name, 'Prime')
  assert.equal(life.tiers[0].tier, 1)
  assert.deepEqual(life.tiers[0].ranges, [[225, 250]])
  assert.equal(life.onItem, null)
  // Tiers are best first.
  for (const g of [...res.prefixes, ...res.suffixes]) {
    for (let i = 1; i < g.tiers.length; i++) assert.ok(g.tiers[i - 1].level >= g.tiers[i].level)
  }
  assert.deepEqual(onItem(res.prefixes).sort(), [
    'BaseLocalDefences:Unmoving',
    'BaseLocalDefencesAndDefencePercent:Hardened',
    'DefencesPercent:Impenetrable',
  ])
  assert.deepEqual(onItem(res.suffixes).sort(), ['ReducedAilmentDuration:of Allaying', 'Strength:of the Titan'])
  assert.equal(res.openPrefixes, 0)
  assert.equal(res.openSuffixes, 0)
  assert.ok(res.otherPools.desecrated.suffixes > 0)
  assert.equal(res.otherPools.normal, undefined)
})

test('possibleMods: item level filter removes higher tiers', () => {
  const item = fixture('magic-two-hand-mace.txt') // ilvl 32
  const res = possibleMods(data.loadPageMods('Two_Hand_Maces'), item)
  for (const g of [...res.prefixes, ...res.suffixes]) for (const t of g.tiers) assert.ok(t.level <= 32)
  assert.deepEqual(onItem(res.prefixes), ['LightningDamage:Crackling'])
  assert.deepEqual(onItem(res.suffixes), ['Strength:of the Brute'])
  assert.equal(res.openPrefixes, 0)
  assert.equal(res.openSuffixes, 0)
})

test('possibleMods: name and stat text must agree (old or hand-made names)', () => {
  // The hand-made fixture calls a flat Armour mod "Reinforced"; on poe2db that name is % Armour.
  const res = possibleMods(data.loadPageMods('Body_Armours_str'), fixture('hand-rare-body-armour-virile.txt'))
  assert.deepEqual(onItem(res.prefixes).sort(), ['BaseLocalDefences:Reinforced', 'IncreasedLife:Virile'])
  assert.deepEqual(onItem(res.suffixes).sort(), ['ColdResistance:of the Kraken', 'Strength:of the Brute'])
  assert.equal(res.openPrefixes, 1)
  assert.equal(res.openSuffixes, 1)
})

test('possibleMods: plain text items match by stat text and guess the tier', () => {
  const res = possibleMods(data.loadPageMods('Staves'), fixture('plain-magic-staff.txt'))
  const marked = [...res.prefixes, ...res.suffixes].filter((g) => g.onItem)
  assert.equal(marked.length, 2)
  assert.ok(marked.every((g) => g.onItem!.tier !== null))
  assert.equal(res.openPrefixes, 0)
  assert.equal(res.openSuffixes, 0)
})

test('possibleMods: unrevealed desecrated suffix uses a slot', () => {
  const item = fixture('hand-rare-gloves-unrevealed-desecrated.txt')
  const page = resolvePage(item, data.bases, data.pages)!
  const res = possibleMods(data.loadPageMods(page.page), item)
  assert.equal(res.openPrefixes, 2)
  assert.equal(res.openSuffixes, 1)
})

test('possibleMods: unique and unidentified items have unknown open slots', () => {
  for (const f of ['unique-focus.txt', 'unidentified-rare-wand.txt']) {
    const item = fixture(f)
    const page = resolvePage(item, data.bases, data.pages)!
    const res = possibleMods(data.loadPageMods(page.page), item)
    assert.equal(res.openPrefixes, null, f)
    assert.equal(res.openSuffixes, null, f)
    assert.ok(res.prefixes.length > 0, f)
  }
})

test('possibleModsFromPool lists another pool in the same shape', () => {
  const item = fixture('rare-amulet-desecrated-fractured.txt')
  const res = possibleModsFromPool(data.loadPageMods('Amulets'), item, 'desecrated')
  const total = res.prefixes.length + res.suffixes.length
  assert.ok(total > 0)
  assert.ok(res.suffixes.some((g) => g.onItem?.name === 'of Amanamu'))
})

// --- possibleMods: synthetic data ----------------------------------------

test('possibleMods: grouping, ilvl filter, null ilvl, other pools', () => {
  const page: PageMods = {
    page: 'Test',
    itemClass: 'Tests',
    tag: null,
    source: '',
    fetchedAt: '',
    mods: [
      mod({ name: 'Low', level: 1, tier: 2, text: '+(1-5) to Life', ranges: [[1, 5]], family: 'Life' }),
      mod({ name: 'High', level: 80, tier: 1, text: '+(6-9) to Life', ranges: [[6, 9]], family: 'Life' }),
      mod({ name: 'of Str', type: 'suffix', family: 'Str', text: '+(1-3) to Strength', ranges: [[1, 3]] }),
      mod({ name: 'Ess', pool: 'essence', family: 'Life', level: 10, text: '+(10-12) to Life' }),
      mod({ name: 'Des', pool: 'desecrated', type: 'suffix', family: 'D', level: 65, text: '+1 to D', ranges: [] }),
    ],
  }
  const at50 = possibleMods(page, emptyItem({ rarity: 'Rare', itemLevel: 50 }))
  assert.equal(at50.prefixes.length, 1)
  assert.deepEqual(at50.prefixes[0].tiers.map((t) => t.name), ['Low'])
  assert.deepEqual(at50.otherPools, { essence: { prefixes: 1, suffixes: 0 } })
  assert.equal(at50.openPrefixes, 3)

  const all = possibleMods(page, emptyItem({ rarity: 'Rare', itemLevel: null }))
  assert.equal(all.itemLevel, null)
  assert.deepEqual(all.prefixes[0].tiers.map((t) => t.name), ['High', 'Low'])
  assert.deepEqual(all.otherPools.desecrated, { prefixes: 0, suffixes: 1 })

  // An essence mod on the item marks the normal family it blocks.
  const withEss = possibleMods(
    page,
    emptyItem({
      rarity: 'Rare',
      itemLevel: 50,
      mods: [{ source: 'prefix', name: 'of the Essence', tier: null, tags: [], lines: ['+11(10-12) to Life'] }],
    }),
  )
  assert.equal(withEss.prefixes[0].onItem?.name, 'of the Essence')
  assert.equal(withEss.openPrefixes, 2)
})

// --- regressions from review ------------------------------------------------

function baseTagsOf(item: ParsedItem): string[] {
  return findBase(item, data.bases)!.tags
}

test('canRollOnBase: first matching tag decides; default is implied', () => {
  const m = mod({ spawnWeights: [['str_armour', 0], ['shield', 1], ['default', 0]] })
  assert.equal(canRollOnBase(m, ['str_armour', 'shield']), false)
  assert.equal(canRollOnBase(m, ['shield']), true)
  assert.equal(canRollOnBase(m, ['ring']), false) // falls through to default: 0
  assert.equal(canRollOnBase(m, null), true)
  assert.equal(canRollOnBase(mod({}), ['ring']), true) // no weights: keep
})

test('possibleMods: str tower shield does not list defence % mods of other attributes', () => {
  const item = parseItem('Item Class: Tower Shields\nRarity: Rare\nGale Guard\nPainted Tower Shield\n--------\nItem Level: 82\n--------\n+50 to maximum Life\n')
  const page = resolvePage(item, data.bases, data.pages)!
  assert.equal(page.page, 'Tower_Shields')
  const res = possibleMods(data.loadPageMods(page.page), item, baseTagsOf(item))
  const names = res.prefixes.flatMap((g) => g.tiers.map((t) => t.name))
  assert.ok(names.includes('Impenetrable'))
  for (const n of ["Illusion's", 'Unfaltering', "Victor's", 'Interpermeated', 'Incorporeal']) assert.ok(!names.includes(n), n)
  // Without base tags nothing is filtered (old behaviour).
  const all = possibleMods(data.loadPageMods(page.page), item).prefixes.flatMap((g) => g.tiers.map((t) => t.name))
  assert.ok(all.includes("Illusion's"))
})

test('possibleMods: mana flask does not list the life-flask-only minion recovery mod', () => {
  const item = parseItem('Item Class: Mana Flasks\nRarity: Magic\nAnemic Flask\n--------\nItem Level: 82\n')
  const page = resolvePage(item, data.bases, data.pages)!
  const res = possibleMods(data.loadPageMods(page.page), item, baseTagsOf(item))
  assert.ok(!res.prefixes.some((g) => g.tiers.some((t) => /Life Recovery to Minions/.test(t.text))))
})

test('possibleMods: plain hybrid mod counts as one mod, not as a single mod plus the hybrid', () => {
  const item = parseItem(
    'Item Class: Rings\nRarity: Rare\nGale Loop\nPrismatic Ring\n--------\nItem Level: 79\n--------\n+143 to Evasion Rating\n+12 to Strength\n20% increased Mana Regeneration Rate\n15% increased Light Radius\n',
  )
  const page = resolvePage(item, data.bases, data.pages)!
  const res = possibleMods(data.loadPageMods(page.page), item, baseTagsOf(item))
  const marked = res.suffixes.filter((g) => g.onItem).map((g) => g.onItem!.name)
  assert.ok(marked.includes('of the Hearth'), marked.join(','))
  assert.ok(!res.suffixes.some((g) => g.family === 'ManaRegeneration' && g.onItem), 'mana regen family must not be marked')
  assert.equal(res.openPrefixes, 2)
  assert.equal(res.openSuffixes, 1)
  assert.deepEqual(res.unmatched, [])
})

test('possibleMods: plain lines that match nothing are reported', () => {
  const item = parseItem('Item Class: Jewels\nRarity: Magic\nSnake Ruby\n--------\nItem Level: 80\n--------\n10% increased Magnitude of Ailments you inflict\n')
  const page = resolvePage(item, data.bases, data.pages)!
  const res = possibleMods(data.loadPageMods(page.page), item)
  assert.equal(res.unmatched!.length, 1)
  assert.match(res.unmatched![0], /^10% increased Magnitude of Ailments you inflict/)
})

test('possibleMods: advanced mods from an older patch are reported as unmatched', () => {
  const item = fixture('rare-wand.txt')
  const res = possibleMods(data.loadPageMods('Wands'), item)
  assert.equal(res.unmatched!.length, 1)
  assert.match(res.unmatched![0], /Malignant.*Chaos Damage/)
})

// --- keyword refs -------------------------------------------------------------

test('possibleMods carries keywords and nameRef to the tiers and the groups', () => {
  const fire = { text: 'Fire', id: 'aaaaaaaaaaaa' }
  const res = { text: 'Resistance', id: 'bbbbbbbbbbbb' }
  const ess = { text: 'Essence of Fire', id: 'cccccccccccc' }
  const page: PageMods = {
    page: 'Test',
    itemClass: 'Tests',
    tag: null,
    source: '',
    fetchedAt: '',
    mods: [
      mod({ name: 'Low', level: 1, tier: 2, text: '+(1-5)% to Fire Resistance', family: 'FireRes', keywords: [fire, res] }),
      mod({ name: 'High', level: 10, tier: 1, text: '+(6-9)% to Fire Resistance', family: 'FireRes', keywords: [fire], nameRef: ess }),
      mod({ name: 'Plain', family: 'P', text: '+(1-2) to P' }),
    ],
  }
  const out = possibleMods(page, emptyItem({ rarity: 'Rare', itemLevel: 50 }))
  const g = out.prefixes.find((x) => x.family === 'FireRes')!
  assert.deepEqual(g.tiers.map((t) => t.keywords), [[fire], [fire, res]])
  assert.deepEqual(g.tiers[0].nameRef, ess)
  assert.equal(g.tiers[1].nameRef, undefined)
  assert.deepEqual(g.keywords, [fire, res])
  assert.deepEqual(g.nameRef, ess)
  const plain = out.prefixes.find((x) => x.family === 'P')!
  assert.equal('keywords' in plain, false)
  assert.equal('keywords' in plain.tiers[0], false)
})

test('magic Prismatic Ring: both mods on the item, keywords on the real Rings data', () => {
  const item = fixture('magic-prismatic-ring.txt')
  assert.equal(item.rarity, 'Magic')
  assert.equal(item.itemLevel, 55)
  assert.equal(findBase(item, data.bases)?.name, 'Prismatic Ring')
  const page = resolvePage(item, data.bases, data.pages)!
  assert.equal(page.page, 'Rings')
  const res = possibleMods(data.loadPageMods('Rings'), item, baseTagsOf(item))
  assert.deepEqual(onItem(res.prefixes), ['IncreasedLife:Virile'])
  assert.deepEqual(onItem(res.suffixes), ['ChaosResistance:of Banishment'])
  assert.equal(res.openPrefixes, 0)
  assert.equal(res.openSuffixes, 0)
  assert.deepEqual(res.unmatched, [])
  const chaos = res.suffixes.find((g) => g.family === 'ChaosResistance')!
  assert.ok(chaos.keywords?.some((k) => k.text === 'Chaos Resistance'))
})

test('Rings essence pools: essence mods carry the essence card as nameRef', () => {
  const item = fixture('magic-prismatic-ring.txt')
  const tags = baseTagsOf(item)
  const perfect = possibleModsFromPool(data.loadPageMods('Rings'), item, 'perfect_essence', tags)
  const groups = [...perfect.prefixes, ...perfect.suffixes]
  assert.ok(groups.length > 0)
  const abyss = groups.find((g) => g.tiers.some((t) => t.text === 'Mark of the Abyssal Lord'))!
  assert.ok(abyss, 'no Mark of the Abyssal Lord group')
  assert.equal(abyss.nameRef?.text, 'Essence of the Abyss')
  assert.deepEqual(abyss.keywords?.map((k) => k.text), ['Mark of the Abyssal Lord'])
  const essence = possibleModsFromPool(data.loadPageMods('Rings'), item, 'essence', tags)
  for (const g of [...essence.prefixes, ...essence.suffixes]) {
    assert.ok(g.nameRef, `${g.family} has no nameRef`)
    assert.ok(g.tiers.every((t) => t.nameRef && t.name.includes(t.nameRef.text)), g.family)
  }
})
