// Find the poe2db page for an item, and list the prefixes and suffixes it can roll.

import type {
  AffixType,
  BaseIndex,
  BaseInfo,
  FamilyGroup,
  KeywordRef,
  ModEntry,
  ModTier,
  PageInfo,
  PageMods,
  ParsedItem,
  ParsedMod,
  PossibleModsResult,
} from './types.ts'

// ---------------------------------------------------------------------------
// Base and page lookup
// ---------------------------------------------------------------------------

/** Lower-case, singular-ish form of an item class, so "Tablets" matches "Tablet". */
function classKey(s: string): string {
  return s.trim().toLowerCase().replace(/s$/, '')
}

function sameClass(a: string | null, b: string): boolean {
  return a !== null && classKey(a) === classKey(b)
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Finds the longest base name that is a whole-word part of `text`.
 * When `itemClass` is given, only bases of that class count.
 */
export function findBaseInText(text: string, bases: BaseIndex, itemClass: string | null): BaseInfo | null {
  const hay = text.toLowerCase()
  let best: BaseInfo | null = null
  for (const [key, base] of Object.entries(bases)) {
    if (key.startsWith('[')) continue // [DNT] and unused bases
    if (itemClass && !sameClass(itemClass, base.itemClass)) continue
    if (best && key.length <= best.name.length) continue
    if (!hay.includes(key)) continue
    if (!new RegExp(`(^|[^a-z'])${escapeRegExp(key)}($|[^a-z'])`).test(hay)) continue
    best = base
  }
  return best
}

/** Finds the base of an item: exact base type first, then the longest base name in the name lines. */
export function findBase(item: ParsedItem, bases: BaseIndex): BaseInfo | null {
  if (item.baseType) {
    const exact = bases[item.baseType.toLowerCase()]
    if (exact) return exact
  }
  // Magic items carry the base inside the name line. Older texts can also have a
  // quality word like "Expert Composite Bow", so try a substring match for every rarity.
  for (const text of [item.baseType, item.name]) {
    if (!text) continue
    const found = findBaseInText(text, bases, item.itemClass) ?? findBaseInText(text, bases, null)
    if (found) return found
  }
  return null
}

/** The armour attribute tag from the defence properties, e.g. armour + evasion → "str_dex_armour". */
export function armourTagFromDefences(d: ParsedItem['defences']): string | null {
  const parts: string[] = []
  if (d.armour) parts.push('str')
  if (d.evasion) parts.push('dex')
  if (d.energyShield) parts.push('int')
  return parts.length > 0 ? `${parts.join('_')}_armour` : null
}

/** Maps an item to its poe2db page. Returns null when there is no page with mod data. */
export function resolvePage(item: ParsedItem, bases: BaseIndex, pages: PageInfo[]): PageInfo | null {
  const base = findBase(item, bases)
  if (base) {
    if (base.page === null) return null // known base, but poe2db has no mod data for it
    const page = pages.find((p) => p.page === base.page)
    if (page) return page
  }
  return pageFromItemClass(item, pages)
}

/** Fallback: pick the page from the "Item Class:" line (and the defences for armour). */
export function pageFromItemClass(item: ParsedItem, pages: PageInfo[]): PageInfo | null {
  if (!item.itemClass) return null
  const candidates = pages.filter((p) => sameClass(item.itemClass, p.itemClass))
  if (candidates.length === 0) return null
  if (candidates.length === 1) return candidates[0]
  if (candidates.some((p) => p.tag !== null)) {
    const tag = armourTagFromDefences(item.defences)
    return candidates.find((p) => p.tag === tag) ?? null
  }
  // Jewels, relics, tablets: the page title is the base name ("Time-Lost Ruby", "Urn Relic").
  const text = `${item.baseType ?? ''} ${item.name ?? ''}`.toLowerCase()
  let best: PageInfo | null = null
  for (const p of candidates) {
    const t = p.title.toLowerCase()
    if (text.includes(t) && (!best || t.length > best.title.length)) best = p
  }
  return best
}

/** Why a known base has no poe2db page. */
export function noDataReason(base: BaseInfo): string {
  if (base.itemClass === 'Crest Shields') return 'poe2db has no modifier data for Crest Shields yet.'
  if (base.tags.includes('str_dex_int_armour')) return 'poe2db has no modifier page for str/dex/int hybrid helmets, boots or gloves.'
  if (base.tags.includes('armour') && !base.tags.some((t) => t.endsWith('_armour'))) {
    return 'this base has no attribute tag (str/dex/int), so no poe2db armour page fits it.'
  }
  return 'poe2db has no modifier data for this base.'
}

// ---------------------------------------------------------------------------
// Possible mods
// ---------------------------------------------------------------------------

/**
 * Turns a stat line into a shape without numbers, so that the item line
 * "+116(100-119) to maximum Life" and the data line "+(225-250) to maximum Life"
 * both become "+# to maximum life".
 */
export function statTemplate(line: string): string {
  return line
    .toLowerCase()
    .replace(/[–—]/g, '-')
    .replace(/-?\d+(?:\.\d+)?\s*\(\s*-?\d+(?:\.\d+)?\s*-\s*-?\d+(?:\.\d+)?\s*\)/g, '#') // value(min-max)
    .replace(/\(\s*-?\d+(?:\.\d+)?\s*-\s*-?\d+(?:\.\d+)?\s*\)/g, '#') // (min-max)
    .replace(/-?\d+(?:\.\d+)?/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
}

function modTemplate(text: string): string {
  return text.split('\n').map(statTemplate).join('\n')
}

/** Mod slot limits by rarity. Rare jewels can have at most 2 prefixes and 2 suffixes. */
export function slotLimits(item: ParsedItem): { prefixes: number; suffixes: number } | null {
  switch (item.rarity) {
    case 'Normal':
      return { prefixes: 0, suffixes: 0 }
    case 'Magic':
      return { prefixes: 1, suffixes: 1 }
    case 'Rare':
      return sameClass(item.itemClass, 'Jewels') ? { prefixes: 2, suffixes: 2 } : { prefixes: 3, suffixes: 3 }
    default:
      return null
  }
}

const EXPLICIT_PLAIN_SOURCES = new Set<ParsedMod['source']>(['unknown', 'desecrated', 'crafted'])

interface Match {
  groupKey: string
  name: string
  tier: number | null
  type: AffixType
}

function groupKeyOf(m: ModEntry): string {
  return `${m.type}|${m.family}|${modTemplate(m.text)}`
}

function familyKeyOf(type: AffixType, family: string): string {
  return `${type}|${family}`
}

/**
 * True when a base with these tags can roll the mod. Rule from the game data: walk the mod's
 * spawn weights in order; the first tag the base has decides; weight 0 means "cannot roll".
 * Every base has the "default" tag. With no base tags or no spawn weights, the mod is kept.
 */
export function canRollOnBase(m: ModEntry, baseTags: string[] | null): boolean {
  if (!baseTags || !m.spawnWeights) return true
  const tags = new Set(baseTags)
  tags.add('default')
  for (const [tag, weight] of m.spawnWeights) if (tags.has(tag)) return weight > 0
  return false
}

/**
 * Lists every prefix and suffix from the 'normal' pool that the item can roll at its item level.
 * When `baseTags` is given (from bases.json), mods the base cannot roll are left out. This
 * matters for pages that hold more than one kind of base, e.g. shields (armour, evasion, ...)
 * or Mana_Flasks (which also lists a life-flask-only mod).
 *
 * Groups: one group per mod type + family + stat shape. Most families have one stat shape.
 * A few families (for example "ReducedAilmentDuration") hold several different stats
 * that cannot roll together; each stat gets its own group with the same family name.
 */
export function possibleMods(page: PageMods, item: ParsedItem, baseTags: string[] | null = null): PossibleModsResult {
  const ilvl = item.itemLevel
  const fits = (m: ModEntry) => (ilvl === null || m.level <= ilvl) && canRollOnBase(m, baseTags)

  // Build the groups from the normal pool.
  const groups = new Map<string, FamilyGroup>()
  for (const m of page.mods) {
    if (m.pool !== 'normal' || !fits(m)) continue
    const key = groupKeyOf(m)
    let g = groups.get(key)
    if (!g) {
      g = { family: m.family, type: m.type, tiers: [], onItem: null }
      groups.set(key, g)
    }
    const tier: ModTier = { name: m.name, level: m.level, tier: m.tier, text: m.text, ranges: m.ranges, weight: m.weight }
    if (m.keywords && m.keywords.length > 0) tier.keywords = m.keywords
    if (m.nameRef) tier.nameRef = m.nameRef
    g.tiers.push(tier)
  }
  for (const g of groups.values()) {
    g.tiers.sort((a, b) => b.level - a.level || a.tier - b.tier)
    addGroupRefs(g)
  }

  // Find which mods are on the item.
  const { matches, unmatched } = matchItemMods(page, item, groups)
  for (const match of matches) {
    const g = groups.get(match.groupKey)
    if (g && !g.onItem) g.onItem = { name: match.name, tier: match.tier }
  }

  // Count used slots: every prefix/suffix mod on the item uses one slot.
  const limits = slotLimits(item)
  let openPrefixes: number | null = null
  let openSuffixes: number | null = null
  if (limits && !item.unidentified) {
    const advanced = item.mods.some((m) => m.source === 'prefix' || m.source === 'suffix')
    let usedP = 0
    let usedS = 0
    if (advanced || item.rarity === 'Normal') {
      usedP = item.mods.filter((m) => m.source === 'prefix').length
      usedS = item.mods.filter((m) => m.source === 'suffix').length
    } else {
      // Plain text: count the distinct families we matched. This is an estimate.
      const seen = new Set<string>()
      for (const m of matches) {
        const fam = m.groupKey.split('|').slice(0, 2).join('|')
        if (seen.has(fam)) continue
        seen.add(fam)
        if (m.type === 'prefix') usedP++
        else usedS++
      }
    }
    openPrefixes = Math.max(0, limits.prefixes - usedP)
    openSuffixes = Math.max(0, limits.suffixes - usedS)
  }

  // Other pools (desecrated, essence, ...): counts only.
  const otherPools: PossibleModsResult['otherPools'] = {}
  for (const m of page.mods) {
    if (m.pool === 'normal' || !fits(m)) continue
    const c = (otherPools[m.pool] ??= { prefixes: 0, suffixes: 0 })
    if (m.type === 'prefix') c.prefixes++
    else c.suffixes++
  }

  const sortGroups = (list: FamilyGroup[]) =>
    list.sort((a, b) => (b.tiers[0]?.level ?? 0) - (a.tiers[0]?.level ?? 0) || a.family.localeCompare(b.family))
  const all = [...groups.values()]
  return {
    page: page.page,
    itemLevel: ilvl,
    prefixes: sortGroups(all.filter((g) => g.type === 'prefix')),
    suffixes: sortGroups(all.filter((g) => g.type === 'suffix')),
    openPrefixes,
    openSuffixes,
    otherPools,
    unmatched,
  }
}

/** Lists the possible mods of another pool (for example 'desecrated' or 'essence') in the same shape. */
export function possibleModsFromPool(page: PageMods, item: ParsedItem, pool: string, baseTags: string[] | null = null): PossibleModsResult {
  const swapped: PageMods = {
    ...page,
    mods: page.mods.filter((m) => m.pool === pool).map((m) => ({ ...m, pool: 'normal' })),
  }
  const res = possibleMods(swapped, item, baseTags)
  const full = possibleMods(page, item, baseTags)
  return { ...res, openPrefixes: full.openPrefixes, openSuffixes: full.openSuffixes, otherPools: full.otherPools, unmatched: full.unmatched }
}

/**
 * Guesses the tier of a plain stat line from its numbers, e.g. "+25 to Strength" → "of the Goliath".
 * Only single-line tiers. Returns null when no tier range holds all the numbers.
 */
export function tierFromValue(tiers: ModTier[], line: string): ModTier | null {
  // Remove the "(min-max)" part of advanced lines so only the rolled values stay.
  const clean = line.replace(/\(\s*-?\d+(?:\.\d+)?\s*[-–—]\s*-?\d+(?:\.\d+)?\s*\)/g, '')
  const values = (clean.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number)
  const shape = statTemplate(line)
  for (const t of tiers) {
    if (t.text.includes('\n') || statTemplate(t.text) !== shape) continue
    if (t.ranges.length === 0) {
      // Fixed value, e.g. "15% reduced Attribute Requirements".
      const fixed = (t.text.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number)
      if (fixed.length === values.length && fixed.every((f, i) => Math.abs(f) === Math.abs(values[i]))) return t
      continue
    }
    if (t.ranges.length !== values.length) continue
    const inRange = t.ranges.every(([a, b], i) => {
      const lo = Math.min(a, b)
      const hi = Math.max(a, b)
      const v = lo >= 0 ? Math.abs(values[i]) : values[i]
      return v >= lo && v <= hi
    })
    if (inRange) return t
  }
  return null
}

const RANGE_IN_TEXT = /\(\s*(-?\d+(?:\.\d+)?)\s*[-–—]\s*(-?\d+(?:\.\d+)?)\s*\)/g

/** One line of a (hybrid) tier as its own single-line tier, so tierFromValue can check its numbers. */
function tierLine(t: ModTier, line: string): ModTier {
  const ranges = [...line.matchAll(RANGE_IN_TEXT)].map((m): [number, number] => [Number(m[1]), Number(m[2])])
  return { ...t, text: line, ranges }
}

/**
 * Plain text gives one line per stat, so a hybrid mod shows as two lines. Find hybrid groups
 * whose every line is on the item, with values inside one tier. Only claim the hybrid when at
 * least one of its lines cannot be a single-stat mod (no single group with a fitting tier);
 * else two single mods are just as likely, and we keep the single-stat reading.
 * Returns the claimed item line indexes and the matches.
 */
function claimHybrids(
  lines: { index: number; line: string; template: string }[],
  groups: Map<string, FamilyGroup>,
): { claimed: Set<number>; matches: Match[] } {
  const claimed = new Set<number>()
  const matches: Match[] = []
  const singleFits = (line: string, template: string) => {
    for (const [key, g] of groups) {
      if (key.split('|')[2] === template && tierFromValue(g.tiers, line)) return true
    }
    return false
  }
  const hybrids = [...groups.entries()]
    .filter(([key]) => key.split('|')[2].includes('\n'))
    .sort((a, b) => b[0].split('|')[2].split('\n').length - a[0].split('|')[2].split('\n').length)
  for (const [key, g] of hybrids) {
    const parts = key.split('|')[2].split('\n')
    const picked: number[] = []
    for (const part of parts) {
      const hit = lines.find((l) => l.template === part && !claimed.has(l.index) && !picked.includes(l.index))
      if (!hit) break
      picked.push(hit.index)
    }
    if (picked.length !== parts.length) continue
    const itemLines = picked.map((i) => lines.find((l) => l.index === i)!)
    const tier = g.tiers.find((t) => {
      const tLines = t.text.split('\n')
      return tLines.length === parts.length && tLines.every((tl, i) => tierFromValue([tierLine(t, tl)], itemLines[i].line) !== null)
    })
    if (!tier) continue
    if (itemLines.every((l) => singleFits(l.line, l.template))) continue
    for (const i of picked) claimed.add(i)
    matches.push({ groupKey: key, name: tier.name, tier: tier.tier, type: g.type })
  }
  return { claimed, matches }
}

function matchItemMods(page: PageMods, item: ParsedItem, groups: Map<string, FamilyGroup>): { matches: Match[]; unmatched: string[] } {
  const out: Match[] = []
  const unmatched: string[] = []
  // Group keys by family, so a mod from another pool (essence, desecrated) can mark
  // the normal family it blocks.
  const keysByFamily = new Map<string, string[]>()
  for (const key of groups.keys()) {
    const [type, family] = key.split('|')
    const fk = familyKeyOf(type as AffixType, family)
    const list = keysByFamily.get(fk) ?? []
    list.push(key)
    keysByFamily.set(fk, list)
  }

  const toMatch = (m: ModEntry, name: string, tier: number | null, lineTemplates: string[]): Match | null => {
    const direct = groupKeyOf({ ...m })
    if (groups.has(direct)) return { groupKey: direct, name, tier, type: m.type }
    const keys = keysByFamily.get(familyKeyOf(m.type, m.family)) ?? []
    if (keys.length === 0) return null
    // Same family, other stat shape (e.g. an essence mod): prefer a group that shares a line.
    const key = keys.find((k) => lineTemplates.some((t) => k.split('|')[2].split('\n').includes(t))) ?? keys[0]
    return { groupKey: key, name, tier, type: m.type }
  }

  // Plain explicit lines: claim hybrid mods first, so their lines are not read as single mods.
  const plainLines: { index: number; line: string; template: string }[] = []
  item.mods.forEach((mod, index) => {
    if (EXPLICIT_PLAIN_SOURCES.has(mod.source) && mod.name === null && mod.lines.length === 1) {
      plainLines.push({ index, line: mod.lines[0], template: statTemplate(mod.lines[0]) })
    }
  })
  const hybrids = claimHybrids(plainLines, groups)
  out.push(...hybrids.matches)

  for (const [index, mod] of item.mods.entries()) {
    if (hybrids.claimed.has(index)) continue
    const templates = mod.lines.map(statTemplate)
    const unrevealed = mod.name === null && /^Desecrated (Prefix|Suffix)$/.test(mod.lines[0] ?? '')
    if ((mod.source === 'prefix' || mod.source === 'suffix') && !unrevealed) {
      // Advanced format: match by mod name, then by stat shape if the name is used twice.
      // Names can change between patches and essence mods have other names in the
      // game ("of the Essence") than on poe2db, so the stat shape must agree too.
      // Order: name + full shape, name + one line, shape only (any pool).
      // A name alone is used only when the mod has no stat lines: if the text disagrees,
      // the mod is from an older patch and a name match would mark the wrong family.
      const full = templates.join('\n')
      const sameType = page.mods
        .filter((m) => m.type === mod.source)
        .sort((a, b) => Number(b.pool === 'normal') - Number(a.pool === 'normal'))
      const byName = mod.name === null ? [] : sameType.filter((m) => m.name === mod.name)
      const sharesLine = (m: ModEntry) => m.text.split('\n').some((l) => templates.includes(statTemplate(l)))
      const best =
        byName.find((m) => modTemplate(m.text) === full) ??
        byName.find(sharesLine) ??
        sameType.find((m) => modTemplate(m.text) === full) ??
        sameType.find(sharesLine) ??
        (templates.length === 0 ? byName[0] : undefined)
      const match = best ? toMatch(best, mod.name ?? best.name, mod.tier, templates) : null
      if (match) out.push(match)
      else if (best) unmatched.push(`${describeMod(mod)} (${best.pool.replace(/_/g, ' ')} mod, no normal family)`)
      else unmatched.push(`${describeMod(mod)} (not in current data)`)
      continue
    }
    if (EXPLICIT_PLAIN_SOURCES.has(mod.source) && mod.name === null && templates.length === 1) {
      // Plain format: one stat line per mod. Match the stat shape against the normal groups.
      const t = templates[0]
      const keys = [...groups.keys()]
      const single = keys.find((k) => k.split('|')[2] === t)
      const hybrid = single ? undefined : keys.find((k) => k.split('|')[2].split('\n').includes(t))
      const key = single ?? hybrid
      if (key) {
        const g = groups.get(key)!
        if (out.some((o) => o.groupKey === key)) continue // second line of the same hybrid mod
        const tier = single ? tierFromValue(g.tiers, mod.lines[0]) : null
        out.push({ groupKey: key, name: tier?.name ?? '?', tier: tier?.tier ?? null, type: g.type })
        continue
      }
      // Desecrated or other pool lines in plain text.
      const other = page.mods.find((m) => m.pool !== 'normal' && modTemplate(m.text).split('\n').includes(t))
      const match = other ? toMatch(other, other.name, null, templates) : null
      if (match) out.push(match)
      else if (other) unmatched.push(`${describeMod(mod)} (${other.pool.replace(/_/g, ' ')} mod, no normal family)`)
      else unmatched.push(describeMod(mod))
    }
  }
  return { matches: out, unmatched }
}

/** Sets the keywords (all tiers, no duplicates) and the nameRef (first tier that has one) of a group. */
function addGroupRefs(g: FamilyGroup): void {
  const keywords: KeywordRef[] = []
  const seen = new Set<string>()
  for (const t of g.tiers) {
    for (const k of t.keywords ?? []) {
      const key = `${k.id}\u0000${k.text}`
      if (seen.has(key)) continue
      seen.add(key)
      keywords.push(k)
    }
    if (!g.nameRef && t.nameRef) g.nameRef = t.nameRef
  }
  if (keywords.length > 0) g.keywords = keywords
}

function describeMod(mod: ParsedMod): string {
  const text = mod.lines.join(' / ')
  return mod.name ? `${mod.source} "${mod.name}": ${text}` : text
}
