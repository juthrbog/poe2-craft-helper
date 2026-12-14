import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { loadData } from '../src/data.ts'
import { buildView, mergeSameRows, noItemMessage, poolLabel, uniqueTiers, unmatchedForPool } from '../app/view.ts'
import type { AppData, FamilyView, PanelView, TierView } from '../app/view.ts'
import { slimPageMods } from '../scripts/build-app-data.ts'
import type { PageMods } from '../src/types.ts'

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8')
const BELT = fixture('real-1.0-rare-belt-advanced.txt')
const ARMOUR = fixture('rare-body-armour-str.txt')
const RING = fixture('magic-prismatic-ring.txt')

const d = loadData()
const data: AppData = { pages: d.pages, bases: d.bases, pageMods: (p) => d.loadPageMods(p) }

function result(v: PanelView) {
  assert.equal(v.kind, 'result', JSON.stringify(v).slice(0, 300))
  if (v.kind !== 'result') throw new Error('not a result')
  return v
}

test('buildView: real 1.0 belt gives header, slots and the on-item rows', () => {
  const v = result(buildView(BELT, data, 'normal'))
  assert.equal(v.header.baseType, 'Rawhide Belt')
  assert.equal(v.header.name, 'Gloom Harness')
  assert.equal(v.header.itemClass, 'Belts')
  assert.equal(v.header.rarity, 'Rare')
  assert.equal(v.header.itemLevel, 51)
  assert.equal(v.header.page, 'Belts')
  assert.deepEqual(v.header.prefixes, { used: 1, limit: 3 })
  assert.deepEqual(v.header.suffixes, { used: 3, limit: 3 })
  assert.equal(v.header.slotsEstimated, false)
  assert.equal(v.pool, 'normal')

  const armour = v.prefixes.find((f) => f.onItem?.name === 'Studded')
  assert.ok(armour, 'Studded prefix is marked on the item')
  assert.equal(armour.onItem?.tier, 9)
  // best = the highest tier at ilvl 51. Tiers above ilvl 51 are listed first and flagged.
  assert.ok(armour.best.level <= 51 && !armour.best.aboveIlvl)
  const above = armour.tiers.filter((t) => t.aboveIlvl)
  assert.ok(above.length > 0 && above.every((t) => t.level > 51), 'tiers above the item level are listed')
  assert.deepEqual(armour.tiers.slice(0, above.length), above, 'above-ilvl tiers come first')
  assert.equal(armour.tiers[above.length], armour.best)
  const levels = armour.tiers.map((t) => t.level)
  assert.deepEqual(levels, [...levels].sort((a, b) => b - a), 'highest level first')
  const mine = armour.tiers.filter((t) => t.onItem)
  assert.deepEqual(mine.map((t) => [t.name, t.tier]), [['Studded', 9]])

  const onItemSuffixes = v.suffixes.filter((f) => f.onItem).map((f) => f.onItem!.name).sort()
  assert.deepEqual(onItemSuffixes, ['of Frugality', 'of the Tempest', 'of the Yeti'])
  assert.deepEqual(v.unmatched, [])
  assert.equal(v.unmatchedNote, null)

  // Row ids are unique (used for expand/collapse).
  const ids = [...v.prefixes, ...v.suffixes].map((f) => f.id)
  assert.equal(new Set(ids).size, ids.length)
})

test('buildView: pools come from otherPools; Normal is first and active', () => {
  const v = result(buildView(BELT, data))
  assert.equal(v.pools[0].id, 'normal')
  assert.equal(v.pools[0].active, true)
  assert.ok(v.pools.some((p) => p.id === 'essence' && p.label === 'Essence'))
  assert.ok(v.pools.every((p) => p.prefixes + p.suffixes > 0))

  const e = result(buildView(BELT, data, 'essence'))
  assert.equal(e.pool, 'essence')
  assert.equal(e.pools.find((p) => p.active)?.id, 'essence')
  // Slots stay the same in another pool.
  assert.deepEqual(e.header.prefixes, { used: 1, limit: 3 })

  // An unknown pool falls back to normal.
  assert.equal(result(buildView(BELT, data, 'no_such_pool')).pool, 'normal')
})

test('buildView: str body armour with a desecrated line and an essence mod', () => {
  const v = result(buildView(ARMOUR, data))
  assert.equal(v.header.baseType, 'Soldier Cuirass')
  assert.equal(v.header.page, 'Body_Armours_str')
  assert.equal(v.header.itemLevel, 80)
  assert.deepEqual(v.header.prefixes, { used: 3, limit: 3 })
  assert.deepEqual(v.header.suffixes, { used: 3, limit: 3 })
  const onItem = v.prefixes.filter((f) => f.onItem).map((f) => f.onItem!.name).sort()
  assert.deepEqual(onItem, ['Hardened', 'Impenetrable', 'Unmoving'])
  assert.equal(v.unmatched.length, 1)
  assert.match(v.unmatched[0], /of the Essence/)
  assert.match(v.unmatchedNote ?? '', /still use a slot/)
  assert.ok(v.pools.some((p) => p.id === 'desecrated'))
  assert.ok(v.pools.some((p) => p.id === 'perfect_essence' && p.label === 'Perfect Essence'))
})

test('buildView: loading state when the page mods are not loaded yet', () => {
  const lazy: AppData = { ...data, pageMods: () => undefined }
  const v = buildView(BELT, lazy)
  assert.equal(v.kind, 'loading')
  if (v.kind !== 'loading') return
  assert.equal(v.page, 'Belts')
  assert.equal(v.header.baseType, 'Rawhide Belt')
})

test('buildView: error cases', () => {
  for (const text of ['', '   \n', 'hello world, not an item']) {
    const v = buildView(text, data)
    assert.equal(v.kind, 'error')
    if (v.kind === 'error') assert.equal(v.message, noItemMessage('Alt+D'))
  }
  const custom = buildView('', data, 'normal', { hotkey: 'Ctrl+Shift+F' })
  assert.ok(custom.kind === 'error' && custom.message.endsWith('press Ctrl+Shift+F.'))

  // A known base with no poe2db page.
  const crest = Object.values(data.bases).find((b) => b.itemClass === 'Crest Shields' && b.page === null)
  assert.ok(crest, 'test data has a Crest Shield base')
  const v = buildView(`Item Class: Crest Shields\nRarity: Rare\nDoom Ward\n${crest.name}\n--------\nItem Level: 70\n`, data)
  assert.equal(v.kind, 'error')
  if (v.kind === 'error') {
    assert.match(v.message, /No mod data for .*Crest Shields/)
    assert.equal(v.header?.baseType, crest.name)
  }

  // Unknown item class.
  const u = buildView('Item Class: Fishing Rods\nRarity: Normal\nThing\n--------\nItem Level: 1\n', data)
  assert.ok(u.kind === 'error' && /no matching poe2db page/.test(u.message))
})

test('buildView: notes for unidentified, corrupted and unique items', () => {
  const unid = result(buildView(fixture('unidentified-rare-wand.txt'), data))
  assert.ok(unid.notes.some((n) => n.startsWith('Unidentified')))
  assert.equal(unid.header.prefixes, null)
  const uniq = result(buildView(fixture('unique-belt-corrupted.txt'), data))
  assert.ok(uniq.notes.some((n) => n.startsWith('Unique item')))
  assert.ok(uniq.notes.some((n) => n.startsWith('Corrupted')))
})

test('buildView: every fixture builds a view without throwing', () => {
  for (const f of ['plain-rare-bow.txt', 'plain-rare-jewel.txt', 'magic-two-hand-mace.txt', 'normal-helmet-superior.txt', 'hand-plain-rare-ring-crlf.txt']) {
    const v = buildView(fixture(f), data)
    assert.equal(v.kind, 'result', f)
  }
})

test('poolLabel', () => {
  assert.equal(poolLabel('normal'), 'Normal')
  assert.equal(poolLabel('perfect_essence'), 'Perfect Essence')
})

test('app data: slim page files give the same view as the full files', () => {
  const slim = new Map<string, PageMods>()
  const slimData: AppData = {
    pages: data.pages,
    bases: data.bases,
    pageMods: (p) => {
      if (!slim.has(p)) slim.set(p, slimPageMods(d.loadPageMods(p)))
      return slim.get(p)
    },
  }
  for (const text of [BELT, ARMOUR]) {
    for (const pool of ['normal', 'essence', 'desecrated']) {
      assert.deepEqual(buildView(text, slimData, pool), buildView(text, data, pool), pool)
    }
  }
  const m = slimPageMods(d.loadPageMods('Belts')).mods[0] as unknown as Record<string, unknown>
  assert.equal('spawnTags' in m, false)
  assert.equal('craftTags' in m, false)
})

test('buildView: in another pool, mods shown on the item are not also listed as unmatched', () => {
  const normal = result(buildView(ARMOUR, data, 'normal'))
  assert.equal(normal.unmatched.length, 1)
  const pe = result(buildView(ARMOUR, data, 'perfect_essence'))
  const shown = [...pe.prefixes, ...pe.suffixes].filter((f) => f.onItem).map((f) => f.onItem!.name)
  for (const u of pe.unmatched) {
    for (const name of shown) assert.ok(!u.includes(`"${name}"`), `${u} is also highlighted`)
  }
  if (shown.includes('of the Essence')) assert.equal(pe.unmatched.length, 0)
  assert.equal(pe.unmatchedNote === null, pe.unmatched.length === 0)
})

test('unmatchedForPool keeps everything in the normal pool', () => {
  const fams = [{ type: 'suffix', onItem: { name: 'of X', tier: 1 } }] as FamilyView[]
  const list = ['suffix "of X": +1 to Y', 'prefix "of X": +1 to Z', 'plain line']
  assert.deepEqual(unmatchedForPool(list, 'normal', fams), list)
  assert.deepEqual(unmatchedForPool(list, 'essence', fams), ['prefix "of X": +1 to Z', 'plain line'])
})

test('buildView: magic Prismatic Ring (Virile, of Banishment)', () => {
  const v = result(buildView(RING, data))
  assert.equal(v.header.baseType, 'Prismatic Ring')
  assert.equal(v.header.name, 'Virile Prismatic Ring of Banishment')
  assert.deepEqual(v.header.prefixes, { used: 1, limit: 1 })
  assert.deepEqual(v.header.suffixes, { used: 1, limit: 1 })
  assert.deepEqual([...v.prefixes, ...v.suffixes].filter((f) => f.onItem).map((f) => f.onItem!.name).sort(), ['Virile', 'of Banishment'])
  assert.deepEqual(v.unmatched, [])
  assert.ok(v.pools.some((p) => p.id === 'essence'))
  assert.ok(v.pools.some((p) => p.id === 'perfect_essence'))
})

test('buildView: Rings essence pools have no duplicate tiers', () => {
  for (const pool of ['essence', 'perfect_essence']) {
    const v = result(buildView(RING, data, pool))
    assert.equal(v.pool, pool)
    for (const f of [...v.prefixes, ...v.suffixes]) {
      const keys = f.tiers.map((t) => JSON.stringify([t.tier, t.name, t.level, t.text, t.aboveIlvl]))
      assert.equal(new Set(keys).size, keys.length, `${pool} ${f.family}`)
      assert.ok(f.tiers.includes(f.best), 'best is one of the tiers')
    }
  }
  // Perfect essences have one tier per family: the rows have nothing more to show.
  const pe = result(buildView(RING, data, 'perfect_essence'))
  const abyss = pe.prefixes.find((f) => f.best.name === 'Essence of the Abyss')
  assert.ok(abyss, 'the Essence of the Abyss prefix is in the perfect essence pool')
  assert.equal(abyss.best.text, 'Mark of the Abyssal Lord')
  assert.equal(abyss.tiers.length, 1)
  // Normal essences still have several tiers.
  const e = result(buildView(RING, data, 'essence'))
  assert.ok(e.prefixes.some((f) => f.tiers.length > 1))
})

test('buildView: Rings essence pools have no two identical rows', () => {
  for (const pool of ['essence', 'perfect_essence']) {
    const v = result(buildView(RING, data, pool))
    for (const side of [v.prefixes, v.suffixes]) {
      const keys = side.map((f) => JSON.stringify(f.tiers.map((t) => [t.name, t.level, t.text, t.aboveIlvl])))
      assert.equal(new Set(keys).size, keys.length, `${pool}: identical rows`)
      const ids = side.map((f) => f.id)
      assert.equal(new Set(ids).size, ids.length, 'row ids are unique')
    }
  }
  // Essence of the Infinite (Strength, Dexterity or Intelligence) is in three families on poe2db.
  const e = result(buildView(RING, data, 'essence'))
  const inf = e.suffixes.filter((f) => f.best.name.endsWith('Essence of the Infinite'))
  assert.equal(inf.length, 1, 'one row for Essence of the Infinite')
  assert.equal(inf[0].tiers.length, 3)
  // Essence of the Abyss can be a prefix or a suffix: one row on each side is correct.
  const pe = result(buildView(RING, data, 'perfect_essence'))
  assert.equal(pe.prefixes.filter((f) => f.best.name === 'Essence of the Abyss').length, 1)
  assert.equal(pe.suffixes.filter((f) => f.best.name === 'Essence of the Abyss').length, 1)
  // The normal pool is not merged.
  const n = result(buildView(RING, data, 'normal'))
  assert.ok(n.prefixes.length > 0)
})

test('mergeSameRows keeps the first row and takes the on-item mark', () => {
  const tier = (onItem = false): TierView => ({ tier: 1, name: 'E', level: 10, text: '+1 to X', weight: null, onItem, aboveIlvl: false })
  const row = (family: string, onItem: boolean, type: 'prefix' | 'suffix' = 'suffix'): FamilyView => {
    const t = tier(onItem)
    return { id: '', family, type, best: t, tiers: [t], onItem: onItem ? { name: 'E', tier: 1 } : null }
  }
  const out = mergeSameRows([row('Str', false), row('Dex', true), row('Int', false, 'prefix')])
  assert.deepEqual(out.map((f) => [f.family, f.type]), [['Str', 'suffix'], ['Int', 'prefix']])
  assert.deepEqual(out[0].onItem, { name: 'E', tier: 1 })
  assert.equal(out[0].best.onItem, true)
})

test('buildView: identical essence tiers are shown once (body armour Essence of Enhancement)', () => {
  const v = result(buildView(ARMOUR, data, 'essence'))
  const f = v.prefixes.find((x) => x.best.name.endsWith('Essence of Enhancement'))
  assert.ok(f, 'Essence of Enhancement is in the essence pool')
  assert.deepEqual(
    f.tiers.map((t) => t.name),
    ['Greater Essence of Enhancement', 'Essence of Enhancement', 'Lesser Essence of Enhancement'],
  )
})

test('uniqueTiers keeps the first copy and the on-item mark', () => {
  const t = (name: string, onItem = false): TierView => ({ tier: 1, name, level: 10, text: '+1 to X', weight: null, onItem, aboveIlvl: false })
  const out = uniqueTiers([t('A'), t('A', true), t('B'), t('A')])
  assert.deepEqual(out.map((x) => [x.name, x.onItem]), [['A', true], ['B', false]])
  // A tier above the item level is not the same as a reachable one.
  assert.equal(uniqueTiers([t('A'), { ...t('A'), aboveIlvl: true }]).length, 2)
})

test('buildView: keywords and nameRef of the mods reach the tier views', () => {
  const rings = d.loadPageMods('Rings')
  const withRefs: PageMods = {
    ...rings,
    mods: rings.mods.map((m) =>
      m.name === 'Essence of the Abyss'
        ? { ...m, keywords: [{ text: 'Mark of the Abyssal Lord', id: 'k-mark' }], nameRef: { text: 'Essence of the Abyss', id: 'k-ess' } }
        : { ...m, keywords: undefined, nameRef: undefined },
    ),
  }
  const refData: AppData = { ...data, pageMods: (p) => (p === 'Rings' ? withRefs : data.pageMods(p)) }
  const v = result(buildView(RING, refData, 'perfect_essence'))
  const abyss = v.prefixes.find((f) => f.best.name === 'Essence of the Abyss')!
  assert.deepEqual(abyss.best.keywords, [{ text: 'Mark of the Abyssal Lord', id: 'k-mark' }])
  assert.deepEqual(abyss.best.nameRef, { text: 'Essence of the Abyss', id: 'k-ess' })
  const other = v.suffixes.find((f) => f.best.name === 'Essence of Hysteria')!
  assert.equal('keywords' in other.best, false, 'no empty keywords key')
  assert.equal('nameRef' in other.best, false)
})
