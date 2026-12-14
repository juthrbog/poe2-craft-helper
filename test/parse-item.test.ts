import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseItem, parseModHeader } from '../src/parse-item.ts'
import type { ParsedItem, ParsedMod } from '../src/types.ts'

const fixturesDir = fileURLToPath(new URL('./fixtures/', import.meta.url))

function load(name: string): string {
  return readFileSync(fixturesDir + name, 'utf8')
}

function parse(name: string): ParsedItem {
  return parseItem(load(name))
}

function bySource(item: ParsedItem, source: ParsedMod['source']): ParsedMod[] {
  return item.mods.filter((m) => m.source === source)
}

test('every fixture parses without throwing and has class, rarity and item level', () => {
  const files = readdirSync(fixturesDir).filter((f) => f.endsWith('.txt'))
  assert.ok(files.length >= 8, `expected at least 8 fixtures, found ${files.length}`)
  for (const f of files) {
    const item = parse(f)
    assert.ok(item.itemClass, `${f}: itemClass`)
    assert.ok(item.rarity, `${f}: rarity`)
    assert.equal(typeof item.itemLevel, 'number', `${f}: itemLevel`)
    assert.equal(item.raw, load(f), `${f}: raw is kept`)
  }
})

test('rare str body armour with advanced headers, rune and desecrated marker', () => {
  const item = parse('rare-body-armour-str.txt')
  assert.equal(item.itemClass, 'Body Armours')
  assert.equal(item.rarity, 'Rare')
  assert.equal(item.name, 'Hate Pelt')
  assert.equal(item.baseType, 'Soldier Cuirass')
  assert.equal(item.itemLevel, 80)
  assert.equal(item.corrupted, false)
  assert.equal(item.unidentified, false)
  assert.deepEqual(item.defences, { armour: true, evasion: false, energyShield: false })

  assert.equal(bySource(item, 'prefix').length, 3)
  assert.equal(bySource(item, 'suffix').length, 3)
  assert.deepEqual(bySource(item, 'rune').map((m) => m.lines), [['54% increased Armour, Evasion and Energy Shield']])

  const hardened = item.mods.find((m) => m.name === 'Hardened')
  assert.deepEqual(hardened, {
    source: 'prefix',
    name: 'Hardened',
    tier: 1,
    tags: ['Defences'],
    lines: ['+70(70-86) to Armour', '41(39-42)% increased Armour'],
  })
  // The " (desecrated)" end marker is removed from the stat line.
  const unmoving = item.mods.find((m) => m.name === 'Unmoving')
  assert.deepEqual(unmoving?.lines, ['+256(226-256) to Armour'])
  // A header without tags gives an empty tag list.
  assert.deepEqual(item.mods.find((m) => m.name === 'of the Essence')?.tags, [])
})

test('hand-written 1.0 style body armour: "Virile" life prefix', () => {
  const item = parse('hand-rare-body-armour-virile.txt')
  assert.equal(item.baseType, 'Glorious Plate')
  assert.equal(item.itemLevel, 81)
  const virile = item.mods.find((m) => m.name === 'Virile')
  assert.deepEqual(virile, {
    source: 'prefix',
    name: 'Virile',
    tier: 8,
    tags: ['Life'],
    lines: ['+116(100-119) to maximum Life'],
  })
  assert.equal(bySource(item, 'suffix').length, 2)
})

test('rare int body armour (Sidekick): desecrated and crafted headers keep their slot type', () => {
  const item = parse('rare-body-armour-int-sidekick.txt')
  assert.equal(item.baseType, 'Sacramental Robe')
  assert.deepEqual(item.defences, { armour: false, evasion: false, energyShield: true })
  const popes = item.mods.find((m) => m.name === "Pope's")
  assert.equal(popes?.source, 'prefix')
  assert.equal(popes?.tier, 1)
  assert.deepEqual(popes?.tags, ['Life', 'Energy Shield'])
  const essence = item.mods.find((m) => m.name === 'of the Essence')
  assert.equal(essence?.source, 'suffix')
  assert.equal(essence?.tier, null)
  assert.equal(bySource(item, 'prefix').length, 3)
  assert.equal(bySource(item, 'suffix').length, 3)
  assert.equal(bySource(item, 'implicit').length, 1)
  assert.equal(bySource(item, 'rune').length, 2)
})

test('magic item: name is the full line, baseType is left for lookup', () => {
  const item = parse('magic-two-hand-mace.txt')
  assert.equal(item.rarity, 'Magic')
  assert.equal(item.name, 'Crackling Temple Maul of the Brute')
  assert.equal(item.baseType, null)
  assert.equal(item.itemLevel, 32)
  assert.deepEqual(
    item.mods.map((m) => [m.source, m.name, m.tier]),
    [
      ['prefix', 'Crackling', 7],
      ['suffix', 'of the Brute', 8],
    ],
  )
  assert.deepEqual(item.mods[0].tags, ['Damage', 'Elemental', 'Lightning', 'Attack'])
})

test('normal item: "Superior" is removed from the base type', () => {
  const item = parse('normal-helmet-superior.txt')
  assert.equal(item.rarity, 'Normal')
  assert.equal(item.name, null)
  assert.equal(item.baseType, 'Divine Crown')
  assert.equal(item.itemLevel, 81)
  assert.deepEqual(item.defences, { armour: true, evasion: false, energyShield: true })
  assert.equal(item.mods.length, 0)
})

test('rare ring with implicit', () => {
  const item = parse('rare-ring-implicit.txt')
  assert.equal(item.itemClass, 'Rings')
  assert.equal(item.baseType, 'Prismatic Ring')
  assert.equal(item.itemLevel, 79)
  const implicits = bySource(item, 'implicit')
  assert.equal(implicits.length, 1)
  assert.deepEqual(implicits[0].tags, ['Elemental', 'Fire', 'Cold', 'Lightning', 'Resistance'])
  assert.equal(bySource(item, 'prefix').length, 1)
  assert.equal(bySource(item, 'suffix').length, 3)
  // Hybrid mod keeps both lines.
  assert.deepEqual(item.mods.find((m) => m.name === 'of Warmth')?.lines, [
    '8(8-12)% increased Mana Regeneration Rate',
    '5% increased Light Radius',
  ])
  // A mod line like "+143 to Evasion Rating" must not set the evasion defence flag.
  assert.deepEqual(item.defences, { armour: false, evasion: false, energyShield: false })
})

test('rare wand: Grants Skill section is not a mod', () => {
  const item = parse('rare-wand.txt')
  assert.equal(item.baseType, 'Withered Wand')
  assert.equal(item.itemLevel, 82)
  assert.equal(item.mods.length, 4)
  assert.ok(item.mods.every((m) => m.source === 'prefix' || m.source === 'suffix'))
  assert.ok(!item.mods.some((m) => m.lines.some((l) => l.startsWith('Grants Skill'))))
  assert.ok(!item.mods.some((m) => m.lines.some((l) => l.startsWith('Note:'))))
})

test('unique with flavour text: only unique mods, flavour text skipped', () => {
  const item = parse('unique-focus.txt')
  assert.equal(item.rarity, 'Unique')
  assert.equal(item.name, 'The Eternal Spark')
  assert.equal(item.baseType, 'Crystal Focus')
  assert.equal(item.mods.length, 5)
  assert.ok(item.mods.every((m) => m.source === 'unique' && m.name === null))
  assert.deepEqual(item.mods[0].tags, ['Defences'])
})

test('corrupted unique belt with enchant and two implicits', () => {
  const item = parse('unique-belt-corrupted.txt')
  assert.equal(item.corrupted, true)
  assert.equal(item.baseType, 'Heavy Belt')
  assert.deepEqual(bySource(item, 'enchant').map((m) => m.lines), [['+25% to Lightning Resistance']])
  assert.equal(bySource(item, 'implicit').length, 2)
  assert.equal(bySource(item, 'unique').length, 4)
})

test('twice corrupted counts as corrupted', () => {
  const text = load('unique-belt-corrupted.txt').replace('\nCorrupted\n', '\nTwice Corrupted\n')
  assert.equal(parseItem(text).corrupted, true)
})

test('corrupted rare crossbow with all modifier kinds', () => {
  const item = parse('rare-crossbow-corrupted-all-types.txt')
  assert.equal(item.corrupted, true)
  assert.equal(item.baseType, 'Gemini Crossbow')
  assert.equal(bySource(item, 'enchant').length, 1)
  assert.equal(bySource(item, 'rune').length, 2)
  assert.equal(bySource(item, 'implicit').length, 1)
  // Fractured and Desecrated headers still count as prefix / suffix.
  assert.equal(item.mods.find((m) => m.name === 'Electrocuting')?.source, 'prefix')
  assert.equal(item.mods.find((m) => m.name === 'of Siphoning')?.source, 'suffix')
  assert.equal(bySource(item, 'prefix').length, 3)
  assert.equal(bySource(item, 'suffix').length, 3)
})

test('desecrated and fractured headers on an amulet', () => {
  const item = parse('rare-amulet-desecrated-fractured.txt')
  const amanamu = item.mods.find((m) => m.name === 'of Amanamu')
  assert.deepEqual(amanamu, {
    source: 'suffix',
    name: 'of Amanamu',
    tier: 1,
    tags: ['Elemental', 'Fire', 'Chaos', 'Resistance'],
    lines: ['+17(13-17)% to Fire and Chaos Resistances'],
  })
  assert.equal(item.mods.find((m) => m.name === 'of the Ice')?.source, 'suffix')
  assert.deepEqual(bySource(item, 'enchant').map((m) => m.lines), [['Allocates Cooked']])
})

test('header with "22% Increased" note and Unscalable Value line', () => {
  const item = parse('rare-belt-increased-tags.txt')
  const maelstrom = item.mods.find((m) => m.name === 'of the Maelstrom')
  assert.deepEqual(maelstrom?.tags, ['Elemental', 'Lightning', 'Resistance'])
  assert.equal(maelstrom?.tier, 3)
  const verisium = item.mods.find((m) => m.name === 'Verisium')
  assert.equal(verisium?.source, 'prefix')
  assert.equal(verisium?.tier, null)
  assert.deepEqual(verisium?.lines, ['22(20-30)% increased Explicit Resistance Modifier magnitudes'])
})

test('rune lines and sockets (plain rare bow)', () => {
  const item = parse('plain-rare-bow.txt')
  assert.equal(item.name, 'Brood Fletch')
  assert.equal(item.baseType, 'Expert Composite Bow')
  assert.equal(item.itemLevel, 76)
  assert.deepEqual(bySource(item, 'rune').map((m) => m.lines), [['40% increased Physical Damage']])
  const unknown = bySource(item, 'unknown')
  assert.equal(unknown.length, 6)
  assert.ok(unknown.every((m) => m.name === null && m.tier === null && m.lines.length === 1))
})

test('plain format magic staff (no advanced headers, old Requirements block)', () => {
  const item = parse('plain-magic-staff.txt')
  assert.equal(item.itemClass, 'Staves')
  assert.equal(item.name, 'Chalybeous Ashen Staff of the Augur')
  assert.equal(item.baseType, null)
  assert.equal(item.itemLevel, 60)
  assert.deepEqual(item.mods.map((m) => [m.source, m.lines[0]]), [
    ['unknown', '+148 to maximum Mana'],
    ['unknown', '+20 to Intelligence'],
  ])
})

test('plain format jewel: help text after mods is skipped', () => {
  const item = parse('plain-rare-jewel.txt')
  assert.equal(item.baseType, 'Emerald')
  assert.equal(item.mods.length, 4)
  assert.ok(!item.mods.some((m) => m.lines[0].startsWith('Place into')))
})

test('CRLF fixture file parses the same as LF', () => {
  const crlf = load('hand-plain-rare-ring-crlf.txt')
  assert.ok(crlf.includes('\r\n'), 'fixture really has CRLF')
  const a = parseItem(crlf)
  const b = parseItem(crlf.replace(/\r\n/g, '\n'))
  assert.deepEqual({ ...a, raw: '' }, { ...b, raw: '' })
  assert.equal(a.name, 'Storm Band')
  assert.equal(a.baseType, 'Ruby Ring')
  assert.equal(a.itemLevel, 79)
  assert.equal(a.corrupted, true)
  assert.deepEqual(a.mods.map((m) => m.source), ['implicit', 'unknown', 'unknown', 'unknown'])
  assert.deepEqual(a.mods[0].lines, ['+25% to Fire Resistance'])
})

test('CRLF version of an advanced fixture parses the same', () => {
  const lf = load('rare-body-armour-str.txt')
  const a = parseItem(lf)
  const b = parseItem(lf.replace(/\n/g, '\r\n'))
  assert.deepEqual({ ...a, raw: '' }, { ...b, raw: '' })
})

test('unidentified rare: base type from the only name line, no mods', () => {
  const item = parse('unidentified-rare-wand.txt')
  assert.equal(item.unidentified, true)
  assert.equal(item.name, null)
  assert.equal(item.baseType, 'Volatile Wand')
  assert.equal(item.itemLevel, 69)
  assert.equal(item.mods.length, 0)
})

test('unidentified magic with "(Tier 4)": base type is the line, implicit kept', () => {
  const item = parse('unidentified-magic-ring.txt')
  assert.equal(item.unidentified, true)
  assert.equal(item.rarity, 'Magic')
  assert.equal(item.baseType, 'Sapphire Ring')
  assert.deepEqual(item.mods.map((m) => m.source), ['implicit'])
})

test('unrevealed desecrated suffix is its own suffix mod with no name', () => {
  const item = parse('hand-rare-gloves-unrevealed-desecrated.txt')
  assert.deepEqual(item.defences, { armour: true, evasion: true, energyShield: false })
  assert.deepEqual(item.mods.find((m) => m.name === 'of the Lizard')?.lines, ['+19(16-20)% to Fire Resistance'])
  const unrevealed = item.mods.filter((m) => m.lines[0] === 'Desecrated Suffix')
  assert.equal(unrevealed.length, 1)
  assert.deepEqual(unrevealed[0], { source: 'suffix', name: null, tier: null, tags: [], lines: ['Desecrated Suffix'] })
  assert.equal(bySource(item, 'suffix').length, 2)
  assert.equal(bySource(item, 'prefix').length, 1)
})

test('unrevealed desecrated prefix in plain format', () => {
  const text = 'Item Class: Rings\nRarity: Rare\nX Y\nRuby Ring\n--------\nItem Level: 70\n--------\n+20 to maximum Life\nDesecrated Prefix\n'
  const item = parseItem(text)
  assert.deepEqual(item.mods.map((m) => [m.source, m.lines[0]]), [
    ['unknown', '+20 to maximum Life'],
    ['prefix', 'Desecrated Prefix'],
  ])
})

test('parseModHeader handles every header shape', () => {
  assert.deepEqual(parseModHeader('{ Prefix Modifier "Virile" (Tier: 8) — Life }'), {
    source: 'prefix', name: 'Virile', tier: 8, tags: ['Life'],
  })
  assert.deepEqual(parseModHeader('{ Implicit Modifier }'), { source: 'implicit', name: null, tier: null, tags: [] })
  assert.deepEqual(parseModHeader('{ Unique Modifier — Life, Mana }'), {
    source: 'unique', name: null, tier: null, tags: ['Life', 'Mana'],
  })
  assert.deepEqual(parseModHeader('{ Corruption Enhancement — Mana }'), {
    source: 'enchant', name: null, tier: null, tags: ['Mana'],
  })
  assert.deepEqual(parseModHeader('{ Desecrated Prefix Modifier "Kurgal\'s" (Tier: 1) — Mana, Armour }'), {
    source: 'prefix', name: "Kurgal's", tier: 1, tags: ['Mana', 'Armour'],
  })
  assert.deepEqual(parseModHeader('{ Suffix Modifier "of Eviction" (Tier: 4) — Chaos, Resistance — 22% Increased }'), {
    source: 'suffix', name: 'of Eviction', tier: 4, tags: ['Chaos', 'Resistance'],
  })
  assert.deepEqual(parseModHeader('{ Suffix Modifier "of Infamy" — Attack, Speed }'), {
    source: 'suffix', name: 'of Infamy', tier: null, tags: ['Attack', 'Speed'],
  })
  // En dash instead of em dash.
  assert.deepEqual(parseModHeader('{ Prefix Modifier "Hale" (Tier: 7) – Life }').tags, ['Life'])
})

test('empty and junk input do not throw', () => {
  const empty = parseItem('')
  assert.equal(empty.itemClass, null)
  assert.equal(empty.mods.length, 0)
  const junk = parseItem('hello world')
  assert.equal(junk.rarity, null)
  assert.equal(junk.itemLevel, null)
})

// --- regressions from review ------------------------------------------------

test('plain text without Item Level: property sections are not read as mods', () => {
  const item = parseItem(
    'Item Class: Body Armours\nRarity: Rare\nDoom Shell\nFull Plate\n--------\nQuality: +20% (augmented)\nArmour: 400 (augmented)\n--------\nRequires: Level 60, 100 Str\n--------\n+100 to maximum Life\n+30% to Fire Resistance\n',
  )
  assert.equal(item.itemLevel, null)
  assert.deepEqual(
    item.mods.map((m) => [m.source, m.lines[0]]),
    [['unknown', '+100 to maximum Life'], ['unknown', '+30% to Fire Resistance']],
  )
})

test('plain flask without Item Level: flask property lines are skipped', () => {
  const item = parseItem(
    'Item Class: Life Flasks\nRarity: Magic\nConcentrated Ultimate Life Flask\n--------\nRecovers 1000 Life over 3 Seconds\nConsumes 10 of 60 Charges on use\nCurrently has 60 Charges\n--------\n25% increased Amount Recovered\n',
  )
  assert.deepEqual(item.mods.map((m) => m.lines[0]), ['25% increased Amount Recovered'])
})

test('unidentified magic item: "Superior" is removed from the base type', () => {
  const item = parseItem(
    'Item Class: Body Armours\nRarity: Magic\nSuperior Full Plate\n--------\nQuality: +10% (augmented)\nArmour: 200 (augmented)\n--------\nItem Level: 70\n--------\nUnidentified\n',
  )
  assert.equal(item.baseType, 'Full Plate')
})

test('plain unique: explicit lines get source "unique"', () => {
  const item = parseItem(
    'Item Class: Belts\nRarity: Unique\nHeadhunter\nHeavy Belt\n--------\nItem Level: 80\n--------\n23% increased Stun Threshold (implicit)\n--------\n+37 to Strength\n+60 to maximum Life\n',
  )
  assert.deepEqual(item.mods.map((m) => m.source), ['implicit', 'unique', 'unique'])
})

test('headers with a plain hyphen (code page 437 console) still parse', () => {
  const text = readFileSync(new URL('./fixtures/real-1.0-rare-belt-advanced.txt', import.meta.url), 'utf8').replaceAll('—', '-')
  const item = parseItem(text)
  const affixes = item.mods.filter((m) => m.source === 'prefix' || m.source === 'suffix')
  assert.deepEqual(affixes.map((m) => [m.source, m.name, m.tier]), [
    ['prefix', 'Studded', 9], ['suffix', 'of the Yeti', 5], ['suffix', 'of the Tempest', 4], ['suffix', 'of Frugality', 5],
  ])
  assert.deepEqual(affixes[1].tags, ['Elemental', 'Cold', 'Resistance'])
})
