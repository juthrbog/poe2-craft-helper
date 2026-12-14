import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { loadData } from '../src/data.ts'
import { buildView, noItemMessage, poolLabel, unmatchedForPool } from '../app/view.ts'
import type { AppData, FamilyView, PanelView } from '../app/view.ts'
import { slimPageMods } from '../scripts/build-app-data.ts'
import type { PageMods } from '../src/types.ts'

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8')
const BELT = fixture('real-1.0-rare-belt-advanced.txt')
const ARMOUR = fixture('rare-body-armour-str.txt')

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
