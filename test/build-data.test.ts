import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  assignTiers,
  buildMeta,
  compareVersions,
  parsePoe2dbVersion,
  parseRepoeVersion,
  buildRepoeIndex,
  findSpawnWeights,
  decodeEntities,
  EmptyPageError,
  extractCalcPages,
  extractModsView,
  findBalancedEnd,
  htmlToText,
  mapBaseToPage,
  modPools,
  normalizePool,
  normalizeView,
  normalizeWeight,
  parseRanges,
  readPageOpt,
  extractHoverRefs,
  hoverId,
  hoverUrl,
  keywordRefs,
  parseKeywordCard,
  USER_AGENT,
} from '../scripts/build-data.ts'
import type { PageOpt } from '../scripts/build-data.ts'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const META_FILE = fileURLToPath(new URL('../data/meta.json', import.meta.url))

// Mod objects copied from real poe2db pages (Body_Armours_str, Helmets_str_int, Amulets).
const PRIME = {
  Name: 'Prime', Level: '80', ModGenerationTypeID: '1', ModFamilyList: ['IncreasedLife'], DropChance: '1000',
  str: "<span class='mod-value'>+(225<span class=\"ndash\">—</span>250)</span> to maximum Life",
  fossil_no: ['resource', 'life'], spawn_no: ['str_armour', 'default'],
}
const VIRILE = {
  Name: 'Virile', Level: '54', ModGenerationTypeID: '1', ModFamilyList: ['IncreasedLife'], DropChance: '1000',
  str: "<span class='mod-value'>+(100<span class=\"ndash\">—</span>119)</span> to maximum Life",
}
const HALE = {
  Name: 'Hale', Level: '1', ModGenerationTypeID: '1', ModFamilyList: ['IncreasedLife'], DropChance: '1000',
  str: "<span class='mod-value'>+(10<span class=\"ndash\">—</span>19)</span> to maximum Life",
}
const OYSTER = {
  Name: "Oyster's", Level: '8', ModGenerationTypeID: '1', ModFamilyList: ['BaseLocalDefencesAndLife'], DropChance: '1000',
  str: "<span class='mod-value'>(6<span class=\"ndash\">—</span>13)</span>% increased <span class=\"KeywordPopups\" data-hover=\"?s=LZ4ujEwczH8fIdDA7bvjeiRmjWnycO2Bf8NBA%3D%3D\">Armour</span><br><span class='mod-value'>+(7<span class=\"ndash\">—</span>10)</span> to maximum Life",
}
const OF_BLOOD = {
  Name: 'of Blood', Level: '65', ModGenerationTypeID: '2', ModFamilyList: ['CurseDuration'], DropChance: 1,
  str: "<span class=\"KeywordPopups\" data-hover=\"?s=LZ4ujEwczH8fIdDA7bvjeiRmjWnycGxGuMd\">Curse</span> Skills have <span class='mod-value'>(-50<span class=\"ndash\">—</span>30)</span>% reduced Skill Effect Duration",
}
const LIZARD = {
  Name: 'of the Lizard', Level: '5', ModGenerationTypeID: '2', ModFamilyList: ['LifeRegeneration'], DropChance: '1000',
  str: "<span class='mod-value'>(2.1<span class=\"ndash\">—</span>3)</span> Life Regeneration per second",
}
const BRUTE = {
  Name: 'of the Brute', Level: '1', ModGenerationTypeID: '2', ModFamilyList: ['Strength'], DropChance: '1000',
  str: "<span class='mod-value'>+(5<span class=\"ndash\">—</span>8)</span> to <span class=\"KeywordPopups\" data-hover=\"?s=LZ4ujEwczH8fIdDA7bvjeiRmjWnydGwGvUWEYwd\">Strength</span>",
  fossil_no: ['attribute'], spawn_no: ['ring', 'amulet', 'default'],
}
const ESSENCE = {
  type: 'essence', Level: '6', DropChance: 0, ModGenerationTypeID: '1', ModFamilyList: ['IncreasedLife'], Code: 'IncreasedLife2',
  Name: "<a class=\"item_currency StackableCurrency\" href=\"Lesser_Essence_of_the_Body\"><img loading=\"lazy\" src=\"https://cdn.poe2db.tw/image/Art/2DItems/Currency/Essence/LifeEssenceLesser.webp\" alt=\"LifeEssenceLesser\" height=\"16\" />Lesser Essence of the Body</a>",
  str: "<span class='mod-value'>+(20<span class=\"ndash\">—</span>29)</span> to maximum Life",
}
const CORRUPTED_IMPLICIT = {
  Name: 'CorruptionLifeFlaskChargeGeneration1', Level: '1', ModGenerationTypeID: '5', ModFamilyList: ['FlaskCharges'], DropChance: 1,
  str: "Life Flasks gain <span class='mod-value'>(0.08<span class=\"ndash\">—</span>0.17)</span> charges per Second",
}

function fakePage(view: unknown): string {
  // Same shape as the real pages: an inline script with one ModsView object, then more script.
  return `<html><head><title>Body Armours</title></head><body>
<script>
$(function () {
  var x = { a: 1 };
new ModsView(${JSON.stringify(view)});
});
</script>
<div class="alert">{ not json }</div></body></html>`
}

const VIEW = {
  baseitem: { href: 'Body_Armours', name: 4, link_name: '<a class="ItemClasses " href="Body_Armours">Body Armours</a>', attr: [] },
  config: { normal: { icon: '', title: 'Base' } },
  gen: { '1': 'Prefix', '2': 'Suffix' },
  opt: { ModDomainsID: 1, ids: [0, 7, 16, 38], attr: [38], ItemClassesCode: 'Body Armour', ItemClassesID: 24, tags: 'str_armour' },
  normal: [PRIME, HALE, VIRILE, OYSTER, BRUTE, LIZARD],
  essence: [ESSENCE],
  bloodmark: [OF_BLOOD],
  corrupted: [CORRUPTED_IMPLICIT],
  elder: [],
  synthesis: {},
}

test('extractModsView finds and parses the inline object', () => {
  const view = extractModsView(fakePage(VIEW))
  assert.deepEqual(view, VIEW)
})

test('extractModsView ignores braces and escaped quotes inside strings', () => {
  const tricky = { opt: { tags: null }, normal: [{ Name: 'x', str: 'a } b { "c" \\ d ] [' }] }
  const html = `junk new ModsView(${JSON.stringify(tricky)}); trailing } } }`
  assert.deepEqual(extractModsView(html), tricky)
  const text = '{"a":"}"}{'
  assert.equal(findBalancedEnd(text, 0), 8)
})

test('extractModsView throws when the object is missing', () => {
  assert.throws(() => extractModsView('<html>no data</html>'), /not found/)
})

test('extractModsView reports a page with an empty list (real Crest_Shields page)', () => {
  const html = '<script>\n$(function() {\n    new ModsView([]);\n});\n</script>\n<div>{"later":1}</div>'
  assert.throws(() => extractModsView(html), EmptyPageError)
})

test('htmlToText strips tags and normalizes the em dash range', () => {
  assert.equal(htmlToText(PRIME.str), '+(225-250) to maximum Life')
  assert.equal(htmlToText(BRUTE.str), '+(5-8) to Strength')
})

test('htmlToText keeps hybrid lines apart', () => {
  assert.equal(htmlToText(OYSTER.str), '(6-13)% increased Armour\n+(7-10) to maximum Life')
  assert.equal(htmlToText('a<br/>b<BR >c'), 'a\nb\nc')
})

test('htmlToText decodes entities', () => {
  assert.equal(htmlToText('Fire &amp; Cold&nbsp;Damage &#39;x&#39; &#x2B;1'), "Fire & Cold Damage 'x' +1")
  assert.equal(decodeEntities('&lt;b&gt; &quot;q&quot; &unknown;'), '<b> "q" &unknown;')
})

test('parseRanges reads plain, negative, decimal and multi-line ranges', () => {
  assert.deepEqual(parseRanges(htmlToText(PRIME.str)), [[225, 250]])
  assert.deepEqual(parseRanges(htmlToText(OF_BLOOD.str)), [[-50, 30]])
  assert.deepEqual(parseRanges(htmlToText(LIZARD.str)), [[2.1, 3]])
  assert.deepEqual(parseRanges(htmlToText(CORRUPTED_IMPLICIT.str)), [[0.08, 0.17]])
  assert.deepEqual(parseRanges(htmlToText(OYSTER.str)), [[6, 13], [7, 10]])
})

test('parseRanges accepts en dash, em dash and hyphen; fixed numbers are not ranges', () => {
  assert.deepEqual(parseRanges('(1–2) and (3—4) and (5-6) and (-7--3)'), [[1, 2], [3, 4], [5, 6], [-7, -3]])
  assert.deepEqual(parseRanges('Removes 15% of Life Recovered'), [])
  assert.deepEqual(parseRanges(htmlToText("Removes <span class='mod-value'>15</span>% of Life")), [])
})

test('normalizeWeight: 1, 0 and missing are unknown', () => {
  assert.equal(normalizeWeight('1000'), 1000)
  assert.equal(normalizeWeight(250), 250)
  assert.equal(normalizeWeight(1), null)
  assert.equal(normalizeWeight('1'), null)
  assert.equal(normalizeWeight(0), null)
  assert.equal(normalizeWeight(undefined), null)
  assert.equal(normalizeWeight('abc'), null)
})

test('assignTiers: tier 1 is the highest level in the family', () => {
  const mods = assignTiers([
    { type: 'prefix', family: 'Life', level: 1, tier: 0 },
    { type: 'prefix', family: 'Life', level: 80, tier: 0 },
    { type: 'prefix', family: 'Life', level: 54, tier: 0 },
    { type: 'prefix', family: 'Life', level: 54, tier: 0 },
    { type: 'suffix', family: 'Life', level: 1, tier: 0 },
    { type: 'prefix', family: 'Mana', level: 1, tier: 0 },
  ])
  assert.deepEqual(mods.map((m) => m.tier), [3, 1, 2, 2, 1, 1])
})

test('normalizePool builds ModEntry objects and drops non prefix/suffix mods', () => {
  const mods = normalizePool('normal', [PRIME, HALE, VIRILE, OYSTER, BRUTE, CORRUPTED_IMPLICIT])
  assert.equal(mods.length, 5)
  const prime = mods.find((m) => m.name === 'Prime')!
  assert.deepEqual(prime, {
    name: 'Prime', type: 'prefix', pool: 'normal', family: 'IncreasedLife', level: 80, tier: 1,
    text: '+(225-250) to maximum Life', ranges: [[225, 250]], weight: 1000,
    spawnTags: ['str_armour', 'default'], craftTags: ['resource', 'life'],
  })
  assert.equal(mods.find((m) => m.name === 'Virile')!.tier, 2)
  assert.equal(mods.find((m) => m.name === 'Hale')!.tier, 3)
  assert.equal(mods.find((m) => m.name === 'of the Brute')!.type, 'suffix')
})

test('normalizeView computes tiers inside each pool and cleans essence names', () => {
  const view = extractModsView(fakePage(VIEW))
  assert.deepEqual(Object.keys(modPools(view)).sort(), ['bloodmark', 'corrupted', 'elder', 'essence', 'normal', 'synthesis'])
  const mods = normalizeView(view)
  const essence = mods.filter((m) => m.pool === 'essence')
  assert.equal(essence.length, 1)
  assert.equal(essence[0].name, 'Lesser Essence of the Body')
  assert.equal(essence[0].tier, 1) // only one level in its own pool
  assert.equal(essence[0].weight, null)
  const blood = mods.find((m) => m.pool === 'bloodmark')!
  assert.equal(blood.weight, null)
  assert.deepEqual(blood.ranges, [[-50, 30]])
  assert.equal(mods.filter((m) => m.pool === 'corrupted').length, 0)
  assert.equal(mods.filter((m) => m.pool === 'normal').length, 6)
})

test('readPageOpt reads class code, tag and jewel base name', () => {
  assert.deepEqual(readPageOpt('Body_Armours_str', VIEW), { page: 'Body_Armours_str', classCode: 'Body Armour', tags: 'str_armour', baseItemName: null })
  const ruby = { opt: { ModDomainsID: '11', ItemClassesCode: 'Jewel', tags: null, BaseItemName: 'Ruby' } }
  assert.deepEqual(readPageOpt('Ruby', ruby), { page: 'Ruby', classCode: 'Jewel', tags: null, baseItemName: 'Ruby' })
  assert.deepEqual(readPageOpt('Life_Flasks', { opt: { ItemClassesCode: 'LifeFlask' } }), { page: 'Life_Flasks', classCode: 'LifeFlask', tags: null, baseItemName: null })
})

test('extractCalcPages finds absolute and relative links once each', () => {
  const html = `<a href="/us/Rings#ModifiersCalc">Rings</a> <a class="x" href="Abyss_Tablet#ModifiersCalc"><img src="a.webp"/>Abyss Tablet</a>
    <a href="/us/Rings#ModifiersCalc">Rings again</a> <a href="/us/Rings">plain</a> <a href="/us/Time-Lost_Ruby#ModifiersCalc">Time-Lost Ruby</a>`
  assert.deepEqual(extractCalcPages(html), [
    { page: 'Rings', title: 'Rings' },
    { page: 'Abyss_Tablet', title: 'Abyss Tablet' },
    { page: 'Time-Lost_Ruby', title: 'Time-Lost Ruby' },
  ])
})

test('mapBaseToPage uses class, armour tag and jewel base name', () => {
  const pages: PageOpt[] = [
    { page: 'Body_Armours_str', classCode: 'Body Armour', tags: 'str_armour', baseItemName: null },
    { page: 'Body_Armours_str_dex', classCode: 'Body Armour', tags: 'str_dex_armour', baseItemName: null },
    { page: 'Rings', classCode: 'Ring', tags: null, baseItemName: null },
    { page: 'Ruby', classCode: 'Jewel', tags: null, baseItemName: 'Ruby' },
    { page: 'Time-Lost_Ruby', classCode: 'Jewel', tags: null, baseItemName: 'Time-Lost Ruby' },
  ]
  assert.equal(mapBaseToPage({ name: 'Rusted Cuirass', item_class: 'Body Armour', tags: ['str_armour', 'body_armour', 'armour', 'default'] }, pages), 'Body_Armours_str')
  assert.equal(mapBaseToPage({ name: 'Chain Mail', item_class: 'Body Armour', tags: ['str_dex_armour', 'default'] }, pages), 'Body_Armours_str_dex')
  assert.equal(mapBaseToPage({ name: 'Gold Ring', item_class: 'Ring', tags: ['ring', 'default'] }, pages), 'Rings')
  assert.equal(mapBaseToPage({ name: 'Time-Lost Ruby', item_class: 'Jewel', tags: ['jewel'] }, pages), 'Time-Lost_Ruby')
  assert.equal(mapBaseToPage({ name: 'Ruby', item_class: 'Jewel', tags: ['jewel'] }, pages), 'Ruby')
  assert.equal(mapBaseToPage({ name: 'Odd Armour', item_class: 'Body Armour', tags: ['int_armour'] }, pages), null)
  assert.equal(mapBaseToPage({ name: 'Rod', item_class: 'FishingRod', tags: [] }, pages), null)
})

// --- regressions from review ------------------------------------------------

test('normalizePool: mods with no family do not share one family by name', () => {
  const a = { Name: 'of Blood', Level: '1', ModGenerationTypeID: '2', ModFamilyList: [], str: 'Grants Skill: Withering Presence' }
  const b = { Name: 'of Blood', Level: '1', ModGenerationTypeID: '2', ModFamilyList: [], str: 'Grants Skill: Heart of Ice' }
  const mods = normalizePool('bloodmark', [a, b])
  assert.notEqual(mods[0].family, mods[1].family)
})

test('findSpawnWeights joins poe2db mods to RePoE by type, name, level, tags and stat shape', () => {
  const repoe = {
    A: { name: "Illusion's", generation_type: 'prefix', required_level: 75, groups: ['DefencesPercent'], text: '(101-110)% increased [Evasion|Evasion] Rating',
      spawn_weights: [{ tag: 'str_armour', weight: 0 }, { tag: 'shield', weight: 1 }, { tag: 'default', weight: 0 }] },
    B: { name: "Illusion's", generation_type: 'prefix', required_level: 75, groups: ['DefencesPercent'], text: '(101-110)% increased [Armour|Armour]',
      spawn_weights: [{ tag: 'str_armour', weight: 1 }, { tag: 'shield', weight: 1 }, { tag: 'default', weight: 0 }] },
    C: { name: 'Unique thing', generation_type: 'unique', required_level: 1, spawn_weights: [] },
  }
  const idx = buildRepoeIndex(repoe)
  const tags = ['str_armour', 'shield', 'default']
  assert.deepEqual(findSpawnWeights('prefix', "Illusion's", 75, 'DefencesPercent', tags, '(101-110)% increased Evasion Rating', idx), [
    ['str_armour', 0], ['shield', 1], ['default', 0],
  ])
  assert.equal(findSpawnWeights('prefix', 'Nope', 75, null, [], 'x', idx), null)
  // Same keys, different weights, no text to choose: unknown.
  assert.equal(findSpawnWeights('prefix', "Illusion's", 75, 'DefencesPercent', tags, 'something else', idx), null)
})

test('normalizePool stores spawn weights when a RePoE index is given', () => {
  const idx = buildRepoeIndex({
    X: { name: 'of the Brute', generation_type: 'suffix', required_level: 1, groups: ['Strength'], text: '+(5-8) to [Strength|Strength]',
      spawn_weights: [{ tag: 'ring', weight: 1 }, { tag: 'amulet', weight: 1 }, { tag: 'default', weight: 0 }] },
  })
  const [m] = normalizePool('normal', [BRUTE], idx)
  assert.deepEqual(m.spawnWeights, [['ring', 1], ['amulet', 1], ['default', 0]])
  assert.equal(normalizePool('normal', [BRUTE])[0].spawnWeights, undefined)
})

test('parsePoe2dbVersion: highest Version_ link in the menu', () => {
  const html = '<li><a href="/us/Version_0.4.0">Version 0.4.0</a></li><a href="Version_1.0.0">Running for</a><a href="/us/Version_0.10.1b">x</a>'
  assert.equal(parsePoe2dbVersion(html), '1.0.0')
  assert.equal(parsePoe2dbVersion('<a href="/us/Version_0.10.1">a</a><a href="/us/Version_0.9.3">b</a>'), '0.10.1')
  assert.equal(parsePoe2dbVersion('<html>no version here</html>'), null)
})

test('parseRepoeVersion: version from the index title', () => {
  assert.equal(parseRepoeVersion('<title>RePoE - PoE2 version 1.0.0.2.8</title>'), '1.0.0.2.8')
  assert.equal(parseRepoeVersion('<title>RePoE</title>'), null)
})

test('compareVersions', () => {
  assert.ok(compareVersions('1.0.10', '1.0.9') > 0)
  assert.ok(compareVersions('0.4.0', '1.0.0') < 0)
  assert.equal(compareVersions('1.0', '1.0.0'), 0)
})

test('buildMeta: data date is the UTC date of the newest fetch', () => {
  const meta = buildMeta({
    // 2026-12-13 19:48 in New York is 2026-12-14 00:48 UTC.
    fetchTimes: [new Date('2026-12-10T08:00:00Z'), new Date('2026-12-14T00:48:00Z'), new Date('2026-12-12T23:00:00Z')],
    homeHtml: '<a href="/us/Version_1.0.0">Version 1.0.0</a>',
    repoeIndexHtml: '<title>RePoE - PoE2 version 1.0.0.2.8</title>',
    builtAt: new Date('2026-12-15T10:00:00Z'),
  })
  assert.deepEqual(meta, {
    formatVersion: 1,
    builtAt: '2026-12-15T10:00:00.000Z',
    dataDate: '2026-12-14',
    poe2dbVersion: '1.0.0',
    repoeVersion: '1.0.0.2.8',
    sources: ['poe2db.tw', 'repoe-fork.github.io/poe2'],
  })
  const bare = buildMeta({ fetchTimes: [], homeHtml: null, repoeIndexHtml: null, builtAt: new Date('2026-01-02T03:04:05Z') })
  assert.equal(bare.dataDate, '2026-01-02')
  assert.equal(bare.poe2dbVersion, null)
  assert.equal(bare.repoeVersion, null)
})

test('data/meta.json from the last build has the right shape', { skip: !existsSync(META_FILE) && 'run npm run build-data' }, () => {
  const meta = JSON.parse(readFileSync(META_FILE, 'utf8'))
  assert.equal(meta.formatVersion, 1)
  assert.match(meta.dataDate, /^\d{4}-\d{2}-\d{2}$/)
  assert.ok(!Number.isNaN(Date.parse(meta.builtAt)))
  assert.deepEqual(meta.sources, ['poe2db.tw', 'repoe-fork.github.io/poe2'])
})

// --- Keyword hover cards ----------------------------------------------------

const HOVER_DIR = fileURLToPath(new URL('./fixtures/hover/', import.meta.url))
const KEYWORDS_FILE = fileURLToPath(new URL('../data/keywords.json', import.meta.url))
const hoverFixture = (name: string) => readFileSync(HOVER_DIR + name, 'utf8')

// Real mod objects from the Rings page (perfect_essence pool) and the Diamond page (liquid pool).
const ABYSS_ESSENCE_MOD = {
  Name: '<a class="item_currency StackableCurrency" data-hover="?s=LZ4ujEwczH1eI1RJbDusNOYnyCnyc%2BhHPEcF4wUdI6cCZGP9L2Co%2FarLbMKBKX9AjpQEAy6TKhor4zKPmwFz23RBNjnu1slYpXG" href="Essence_of_the_Abyss"><img loading="lazy" decoding="async" src="https://cdn.poe2db.tw/image/Art/2DItems/Currency/Essence/AbyssalEssence.webp" alt="AbyssalEssence" height="16" />Essence of the Abyss</a>',
  Level: '1', ModGenerationTypeID: '2', ModFamilyList: ['AbyssalMark'],
  str: '<span class="KeywordPopups" data-hover="?s=LZ4ujEwczH8fIdDA7bvjeiRmjWnyc%2BlGvsXELkXIrSbDZCwtIyT">Mark of the Abyssal Lord</span>',
}
const NESTED_KEYWORD = '<span class="KeywordPopups" data-hover="?s=LZ4ujEwczH8fIdDA7bvjeiRmjWnycOoBP8PE5w4NKOrA4mSr72fsOqpJg%3D%3D"><span class=\'mod-value\'>+1</span> Suffix Modifier allowed</span>'

test('USER_AGENT names the tool and says non-commercial', () => {
  assert.equal(USER_AGENT, 'poe2-craft-helper/0.3 (personal, non-commercial)')
})

test('hoverId: short, stable, and the same for the escaped and the plain value', () => {
  const a = hoverId('?s=LZ4ujEwczH8fIdDA7bvjeiRmjWnycOoBP8PE5w4NKOrA4mSr72fsOqpJg%3D%3D')
  assert.match(a, /^[0-9a-f]{12}$/)
  assert.equal(hoverId('?s=LZ4ujEwczH8fIdDA7bvjeiRmjWnycOoBP8PE5w4NKOrA4mSr72fsOqpJg=='), a)
  assert.notEqual(hoverId('?s=LZ4ujEwczH8fIdDA7bvjeiRmjWnycGxGuMd'), a)
})

test('hoverUrl keeps the data-hover value as it is in the page', () => {
  assert.equal(hoverUrl('?s=LZ4a%2Fb%3D%3D'), 'https://poe2db.tw/us/hover?s=LZ4a%2Fb%3D%3D')
  // Some keywords link to a card file on the poe2db CDN.
  const cdn = 'https://cdn.poe2db.tw/cache2/us/Poe_Data_KeywordPopups_hover/506ad8c8564ff0db7ba6b6af40c541950f4b44fcc79b3abc1f46be8afee70f46'
  assert.equal(hoverUrl(cdn), cdn)
  assert.match(hoverId(cdn), /^[0-9a-f]{12}$/)
  assert.equal(hoverUrl('https://example.com/hover'), null)
  assert.equal(hoverUrl('https://poe2db.tw.example.com/x'), null)
})

test('extractHoverRefs: nested tags, images and elements without data-hover', () => {
  assert.deepEqual(extractHoverRefs(NESTED_KEYWORD), [
    { text: '+1 Suffix Modifier allowed', hover: '?s=LZ4ujEwczH8fIdDA7bvjeiRmjWnycOoBP8PE5w4NKOrA4mSr72fsOqpJg%3D%3D' },
  ])
  const name = extractHoverRefs(ABYSS_ESSENCE_MOD.Name)
  assert.equal(name.length, 1)
  assert.equal(name[0].text, 'Essence of the Abyss')
  assert.deepEqual(extractHoverRefs(PRIME.str), [])
  assert.deepEqual(extractHoverRefs(OYSTER.str).map((r) => r.text), ['Armour'])
})

test('keywordRefs: order of appearance, no duplicates, only text that is in the mod line', () => {
  const html =
    '<span class="KeywordPopups" data-hover="?s=B">Cold</span> and <span class="KeywordPopups" data-hover="?s=A">Fire</span>, ' +
    '<span class="KeywordPopups" data-hover="?s=A">Fire</span> again, <span class="KeywordPopups" data-hover="?s=A">Rare</span>'
  const hovers = new Map<string, string>()
  const refs = keywordRefs(html, htmlToText(html), hovers)
  assert.deepEqual(refs.map((r) => r.text), ['Cold', 'Fire', 'Rare'])
  assert.equal(refs[1].id, refs[2].id) // poe2db uses one card for "Magic", "Rare" and "Rarity"
  assert.equal(hovers.get(refs[0].id), '?s=B')
  assert.equal(hovers.size, 2)
  assert.deepEqual(keywordRefs(html, 'nothing here'), [])
})

test('normalizePool stores keywords and the nameRef of essence mods', () => {
  const hovers = new Map<string, string>()
  const [abyss] = normalizePool('perfect_essence', [ABYSS_ESSENCE_MOD], null, hovers)
  assert.equal(abyss.name, 'Essence of the Abyss')
  assert.deepEqual(abyss.keywords, [{ text: 'Mark of the Abyssal Lord', id: hoverId('?s=LZ4ujEwczH8fIdDA7bvjeiRmjWnyc%2BlGvsXELkXIrSbDZCwtIyT') }])
  assert.equal(abyss.nameRef?.text, 'Essence of the Abyss')
  assert.equal(hovers.size, 2)
  const [oyster, prime] = normalizePool('normal', [OYSTER, PRIME])
  assert.deepEqual(oyster.keywords?.map((k) => k.text), ['Armour'])
  assert.equal(oyster.nameRef, undefined)
  assert.equal('keywords' in prime, false)
})

test('parseKeywordCard: keyword card with one paragraph (Mark of the Abyssal Lord)', () => {
  assert.deepEqual(parseKeywordCard(hoverFixture('mark-of-the-abyssal-lord.html')), {
    title: 'Mark of the Abyssal Lord',
    text: 'Desecrating an item with the Mark of the Abyssal Lord modifier always removes that modifier, replacing it with an Unrevealed Desecrated modifier of a higher tier.',
  })
})

test('parseKeywordCard: two paragraphs, entities and dashes (Resistances)', () => {
  const card = parseKeywordCard(hoverFixture('resistances.html'))!
  assert.equal(card.title, 'Resistances')
  const paras = card.text.split('\n\n')
  assert.equal(paras.length, 2)
  assert.match(paras[0], /^Resistances reduce damage taken of the corresponding damage type — Fire, Cold, Lightning or Chaos — up to a Maximum\./)
  assert.match(paras[0], /Equipment, Passives & Quest items\.$/)
  assert.match(paras[1], /^Your Elemental Resistances are lowered/)
  assert.ok(!/[<>]| {2}/.test(card.text))
})

test('parseKeywordCard: single line breaks stay inside a paragraph', () => {
  const card = parseKeywordCard(hoverFixture('allowed-modifier-count.html'))!
  assert.equal(card.title, 'Changes to Allowed Modifier Count')
  assert.equal(card.text.split('\n\n').length, 1)
  assert.equal(card.text.split('\n').length, 3)
  assert.match(card.text, /\n• An item with \+1 Suffix Modifier allowed/)
})

test('parseKeywordCard: currency card (Essence of the Abyss) without stack and usage lines', () => {
  assert.deepEqual(parseKeywordCard(hoverFixture('essence-of-the-abyss.html')), {
    title: 'Essence of the Abyss',
    text: 'Removes a random modifier and augments a Rare item with a new guaranteed modifier\n\nEquipment: Mark of the Abyssal Lord',
  })
})

test('parseKeywordCard: empty or unknown HTML gives null', () => {
  assert.equal(parseKeywordCard(''), null)
  assert.equal(parseKeywordCard('<div class="d-flex"></div>'), null)
})

test('data/keywords.json from the last build has the cards', { skip: !existsSync(KEYWORDS_FILE) && 'run npm run build-data' }, () => {
  const index = JSON.parse(readFileSync(KEYWORDS_FILE, 'utf8')) as Record<string, { title: string; text: string }>
  const cards = Object.entries(index)
  assert.ok(cards.length > 100, `only ${cards.length} cards`)
  for (const [id, c] of cards) {
    assert.match(id, /^[0-9a-f]{12}$/)
    assert.equal(typeof c.title, 'string')
    assert.ok(c.title.length > 0)
    assert.equal(typeof c.text, 'string')
  }
  const titles = new Set(cards.map(([, c]) => c.title))
  for (const t of ['Mark of the Abyssal Lord', 'Resistances', 'Essence of the Abyss']) assert.ok(titles.has(t), t)
})
