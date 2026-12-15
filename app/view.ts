// Turns item text plus the data into a PanelView: a plain object that app/ui.ts renders.
// No DOM and no Tauri here, so node:test can run it.

import { parseItem } from '../src/parse-item.ts'
import {
  canRollOnBase,
  findBase,
  noDataReason,
  possibleMods,
  possibleModsFromPool,
  resolvePage,
  slotLimits,
  statTemplate,
} from '../src/lookup.ts'
import { weaponDps } from '../src/dps.ts'
import type { WeaponDps } from '../src/dps.ts'
import type { BaseIndex, FamilyGroup, KeywordRef, ModTier, PageInfo, PageMods, ParsedItem, PossibleModsResult } from '../src/types.ts'

export interface AppData {
  pages: PageInfo[]
  bases: BaseIndex
  /** Mods of one page, or undefined when they are not loaded yet. */
  pageMods: (page: string) => PageMods | undefined
}

export interface TierView {
  tier: number
  name: string
  level: number
  text: string
  weight: number | null
  /** True for the tier that is on the item. */
  onItem: boolean
  /** True when the tier needs a higher item level than the item has. */
  aboveIlvl: boolean
  /** Words in text that have a hover card (see app/ui.ts). Missing when there are none. */
  keywords?: KeywordRef[]
  /** Hover card for the mod name, for example the essence of an essence mod. */
  nameRef?: KeywordRef
}

export interface FamilyView {
  /** Stable id for expand/collapse, e.g. "prefix-3". */
  id: string
  family: string
  type: 'prefix' | 'suffix'
  best: TierView
  /**
   * Every tier, highest level first: the tiers above the item level (aboveIlvl), then the ones
   * the item can roll. Identical tiers are shown once. With only one tier the row does not expand.
   */
  tiers: TierView[]
  onItem: { name: string; tier: number | null } | null
}

export interface PoolView {
  id: string
  label: string
  prefixes: number
  suffixes: number
  active: boolean
}

export interface SlotView {
  used: number
  limit: number
}

export interface HeaderView {
  baseType: string
  name: string | null
  itemClass: string | null
  rarity: string | null
  itemLevel: number | null
  page: string | null
  prefixes: SlotView | null
  suffixes: SlotView | null
  /** True when the slot count comes from plain text without mod headers. */
  slotsEstimated: boolean
  /** DPS of the weapon itself. null for items that do not attack. */
  dps: WeaponDps | null
}

export type PanelView =
  | { kind: 'error'; title: string; message: string; header: HeaderView | null }
  | { kind: 'loading'; header: HeaderView; page: string }
  | {
      kind: 'result'
      header: HeaderView
      pool: string
      pools: PoolView[]
      notes: string[]
      prefixes: FamilyView[]
      suffixes: FamilyView[]
      unmatched: string[]
      unmatchedNote: string | null
    }

export interface BuildOptions {
  /** The hotkey text for the "no item" message. */
  hotkey?: string
}

export const DEFAULT_HOTKEY = 'Alt+D'

export function noItemMessage(hotkey: string = DEFAULT_HOTKEY): string {
  return `No item text on the clipboard. Hover an item in game and press ${hotkey}.`
}

/** "perfect_essence" → "Perfect Essence". */
export function poolLabel(pool: string): string {
  return pool
    .split('_')
    .filter((w) => w !== '')
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ')
}

function shapeOf(text: string): string {
  return text.split('\n').map(statTemplate).join('\n')
}

function headerOf(item: ParsedItem, baseName: string | null, page: string | null, res: PossibleModsResult | null): HeaderView {
  const limits = slotLimits(item)
  const slot = (open: number | null, limit: number | undefined): SlotView | null =>
    open === null || limit === undefined ? null : { used: limit - open, limit }
  const advanced = item.mods.some((m) => m.source === 'prefix' || m.source === 'suffix')
  return {
    baseType: baseName ?? item.baseType ?? item.name ?? item.itemClass ?? 'Unknown item',
    name: item.name && item.name !== (baseName ?? item.baseType) ? item.name : null,
    itemClass: item.itemClass,
    rarity: item.rarity,
    itemLevel: item.itemLevel,
    page,
    prefixes: res ? slot(res.openPrefixes, limits?.prefixes) : null,
    suffixes: res ? slot(res.openSuffixes, limits?.suffixes) : null,
    slotsEstimated: res !== null && !advanced && item.mods.length > 0 && res.openPrefixes !== null,
    dps: weaponDps(item.raw),
  }
}

/** Plain item text has no mod names (name "?"): then match by tier number only. */
function isOnItemTier(t: ModTier, onItem: FamilyGroup['onItem']): boolean {
  if (onItem === null) return false
  if (onItem.name === '?' || onItem.name === '') return onItem.tier !== null && onItem.tier === t.tier
  return onItem.name === t.name && (onItem.tier === null || onItem.tier === t.tier)
}

/**
 * The unmatched list always comes from the normal pool. In another pool view, drop the entries
 * that this pool's list already shows as on the item (for example an essence mod), so the note
 * does not contradict the highlighted row.
 */
export function unmatchedForPool(unmatched: string[], activePool: string, families: FamilyView[]): string[] {
  if (activePool === 'normal') return unmatched
  const shown = new Set(families.filter((f) => f.onItem).map((f) => `${f.type} "${f.onItem!.name}"`))
  return unmatched.filter((u) => {
    const m = /^(prefix|suffix) "([^"]*)"/.exec(u)
    return !(m && shown.has(`${m[1]} "${m[2]}"`))
  })
}

function tierView(t: ModTier, onItem: FamilyGroup['onItem'], aboveIlvl: boolean): TierView {
  const v: TierView = {
    tier: t.tier,
    name: t.name,
    level: t.level,
    text: t.text,
    weight: t.weight,
    onItem: isOnItemTier(t, onItem),
    aboveIlvl,
  }
  if (t.keywords && t.keywords.length > 0) v.keywords = t.keywords
  if (t.nameRef) v.nameRef = t.nameRef
  return v
}

/**
 * Drops tiers that look the same as an earlier one (same tier, name, level, text and weight).
 * Some pools (for example essences) list one mod more than once.
 */
export function uniqueTiers(tiers: TierView[]): TierView[] {
  const seen = new Map<string, TierView>()
  const out: TierView[] = []
  for (const t of tiers) {
    const key = JSON.stringify([t.tier, t.name, t.level, t.text, t.weight, t.aboveIlvl])
    const first = seen.get(key)
    if (first) {
      // Keep the "on item" mark if any copy has it.
      if (t.onItem) first.onItem = true
      continue
    }
    const copy = { ...t }
    seen.set(key, copy)
    out.push(copy)
  }
  return out
}

/**
 * Merges rows of the same type that show the same tiers (same name, level and text). In the
 * essence pools one essence can be in more than one family: "Essence of the Infinite" gives
 * Strength, Dexterity or Intelligence, and poe2db lists it once for each family. The merged row
 * keeps the first family's name and is "on item" when any of the merged rows is.
 */
export function mergeSameRows(rows: FamilyView[]): FamilyView[] {
  const byKey = new Map<string, FamilyView>()
  const out: FamilyView[] = []
  for (const f of rows) {
    const key = JSON.stringify([f.type, f.tiers.map((t) => [t.name, t.level, t.text, t.aboveIlvl])])
    const first = byKey.get(key)
    if (!first) {
      byKey.set(key, f)
      out.push(f)
      continue
    }
    if (!first.onItem && f.onItem) {
      first.onItem = f.onItem
      first.tiers.forEach((t, i) => {
        if (f.tiers[i]?.onItem) t.onItem = true
      })
    }
  }
  return out
}

function familyViews(groups: FamilyGroup[], allGroups: FamilyGroup[], ilvl: number | null, merge: boolean): FamilyView[] {
  const rows = groups
    .filter((g) => g.tiers.length > 0)
    .map((g) => {
      // Tiers above the item level come from the same family and stat shape in the "all levels" result.
      const shape = shapeOf(g.tiers[0].text)
      const full = allGroups.find((a) => a.type === g.type && a.family === g.family && a.tiers.length > 0 && shapeOf(a.tiers[0].text) === shape)
      const above = ilvl === null || !full ? [] : full.tiers.filter((t) => t.level > ilvl)
      const reachable = g.tiers.map((t) => tierView(t, g.onItem, false))
      // Highest level first, like the tier numbers: the greyed tiers above the item level come first.
      const tiers = uniqueTiers([...above.map((t) => tierView(t, g.onItem, true)), ...reachable])
      // best is the first tier the item can roll (the same object as in tiers).
      const best = tiers.find((t) => !t.aboveIlvl)!
      return { id: '', family: g.family, type: g.type, best, tiers, onItem: g.onItem }
    })
  return (merge ? mergeSameRows(rows) : rows).map((f, i) => ({ ...f, id: `${f.type}-${i}` }))
}

function notesOf(item: ParsedItem): string[] {
  const notes: string[] = []
  if (item.itemLevel === null) notes.push('Item level not found: showing mods of every level.')
  if (item.unidentified) notes.push('Unidentified: the mods on the item are hidden.')
  if (item.corrupted) notes.push('Corrupted: most currency cannot change this item.')
  if (item.rarity === 'Unique') notes.push('Unique item: it does not roll these mods. The list is for the base type.')
  return notes
}

/**
 * Builds the panel view for the item text. Returns kind "loading" when the mods of the page
 * are not loaded yet: the caller loads them and calls buildView again.
 */
export function buildView(text: string, data: AppData, pool: string = 'normal', opts: BuildOptions = {}): PanelView {
  const hotkey = opts.hotkey ?? DEFAULT_HOTKEY
  if (!text || text.trim() === '') {
    return { kind: 'error', title: 'No item', message: noItemMessage(hotkey), header: null }
  }
  const item = parseItem(text)
  if (!item.itemClass && !item.rarity) {
    return { kind: 'error', title: 'No item', message: noItemMessage(hotkey), header: null }
  }

  const base = findBase(item, data.bases)
  const page = resolvePage(item, data.bases, data.pages)
  if (!page) {
    const why = base && base.page === null ? noDataReason(base) : 'no matching poe2db page was found.'
    const what = base ? `${base.name} (${base.itemClass})` : (item.baseType ?? item.name ?? item.itemClass ?? 'this item')
    return { kind: 'error', title: 'No mod data', message: `No mod data for ${what}: ${why}`, header: headerOf(item, base?.name ?? null, null, null) }
  }

  const mods = data.pageMods(page.page)
  if (!mods) return { kind: 'loading', header: headerOf(item, base?.name ?? null, page.page, null), page: page.page }

  const pools = new Set(mods.mods.map((m) => m.pool))
  const activePool = pool !== 'normal' && pools.has(pool) ? pool : 'normal'
  const baseTags = base && base.page === page.page ? base.tags : null
  const res =
    activePool === 'normal' ? possibleMods(mods, item, baseTags) : possibleModsFromPool(mods, item, activePool, baseTags)
  // The same lookup without the item level gives the tiers above the item level (shown greyed).
  const noIlvl: ParsedItem = { ...item, itemLevel: null }
  const all =
    item.itemLevel === null
      ? res
      : activePool === 'normal'
        ? possibleMods(mods, noIlvl, baseTags)
        : possibleModsFromPool(mods, noIlvl, activePool, baseTags)

  const normalCount = possibleModsCount(mods, item, baseTags)
  const poolViews: PoolView[] = [
    { id: 'normal', label: 'Normal', prefixes: normalCount.prefixes, suffixes: normalCount.suffixes, active: activePool === 'normal' },
  ]
  for (const [id, n] of Object.entries(res.otherPools)) {
    if (n.prefixes + n.suffixes === 0) continue
    poolViews.push({ id, label: poolLabel(id), prefixes: n.prefixes, suffixes: n.suffixes, active: id === activePool })
  }

  const merge = activePool !== 'normal'
  const prefixes = familyViews(res.prefixes, all.prefixes, item.itemLevel, merge)
  const suffixes = familyViews(res.suffixes, all.suffixes, item.itemLevel, merge)
  const unmatched = unmatchedForPool(res.unmatched ?? [], activePool, [...prefixes, ...suffixes])
  const advanced = item.mods.some((m) => m.source === 'prefix' || m.source === 'suffix')
  const unmatchedNote =
    unmatched.length === 0
      ? null
      : advanced
        ? 'On the item but not in the list. These still use a slot:'
        : `${unmatched.length} mod line(s) not recognised. The slot count can be wrong:`

  const notes = notesOf(item)

  return {
    kind: 'result',
    header: headerOf(item, base?.name ?? null, page.page, res),
    pool: activePool,
    pools: poolViews,
    notes,
    prefixes,
    suffixes,
    unmatched,
    unmatchedNote,
  }
}

/** Number of normal-pool mods (not families) the base can roll at the item level. */
function possibleModsCount(mods: PageMods, item: ParsedItem, baseTags: string[] | null): { prefixes: number; suffixes: number } {
  const out = { prefixes: 0, suffixes: 0 }
  for (const m of mods.mods) {
    if (m.pool !== 'normal') continue
    if (item.itemLevel !== null && m.level > item.itemLevel) continue
    if (!canRollOnBase(m, baseTags)) continue
    if (m.type === 'prefix') out.prefixes++
    else out.suffixes++
  }
  return out
}
