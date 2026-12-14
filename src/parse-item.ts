// Parser for the item text that Path of Exile 2 puts on the clipboard (Ctrl+C).
//
// It handles two formats:
// - Advanced format (PoE2 1.0 Ctrl+C, older Ctrl+Alt+C): each mod has a header like
//   { Prefix Modifier "Virile" (Tier: 8) — Life } followed by its stat lines.
// - Plain format: only stat lines. Lines may end with a marker such as " (implicit)".
//
// For Magic items the base type is mixed into the name line ("Crackling Temple Maul of the Brute").
// The parser cannot split it without the base index, so it sets baseType = null and
// name = the full line. lookup.ts resolves the base later.

import type { ParsedItem, ParsedMod } from './types.ts'

const SECTION_SEPARATOR = /^-{8,}$/
// Dash characters that can separate parts of a mod header: em dash, en dash.
// '-' too: a console that is not UTF-8 (code page 437) turns the em dash into a hyphen.
const HEADER_DASH = /\s+[—–-]\s+/
const UNSCALABLE_SUFFIX = /\s+[—–-]\s+Unscalable Value$/

// Line markers in the order we check them. The first match wins.
const LINE_MARKERS: Array<{ suffix: string; source: ParsedMod['source'] }> = [
  { suffix: ' (implicit)', source: 'implicit' },
  { suffix: ' (enchant)', source: 'enchant' },
  { suffix: ' (added rune)', source: 'rune' },
  { suffix: ' (rune)', source: 'rune' },
  { suffix: ' (desecrated)', source: 'desecrated' },
  { suffix: ' (crafted)', source: 'crafted' },
  { suffix: ' (fractured)', source: 'unknown' },
  { suffix: ' (scourge)', source: 'unknown' },
]

// Single-line sections (or lines) that are flags, not mods.
const FLAG_LINES = new Set([
  'Corrupted',
  'Twice Corrupted',
  'Mirrored',
  'Unmodifiable',
  'Fractured Item',
  'Sanctified',
  'Split',
  'Synthesised Item',
])

// Usage help text that the game adds after the mods. Never a mod.
const HELP_TEXT = [
  /^Place into an allocated Jewel Socket/,
  /^Can be used in /,
  /^Used automatically when /,
  /^Right click /i,
  /^Right-click /i,
  /^Travel to /,
  /^Place into /,
]

const UNIDENTIFIED =/^Unidentified(?:\s*\(Tier\s*\d+\))?$/
const UNREVEALED_DESECRATED = /^Desecrated (Prefix|Suffix)$/

function splitSections(text: string): string[][] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim())
  const sections: string[][] = []
  let current: string[] = []
  for (const line of lines) {
    if (SECTION_SEPARATOR.test(line)) {
      sections.push(current)
      current = []
    } else if (line !== '') {
      current.push(line)
    }
  }
  sections.push(current)
  return sections.filter((s) => s.length > 0)
}

function isHeaderLine(line: string): boolean {
  return line.startsWith('{') && line.endsWith('}')
}

/** Removes the known end markers from a stat line. Returns the clean line and the marker source. */
function stripMarkers(line: string): { line: string; source: ParsedMod['source'] | null } {
  let out = line.replace(UNSCALABLE_SUFFIX, '')
  let source: ParsedMod['source'] | null = null
  // A line can carry more than one marker, e.g. "... (desecrated) (fractured)". Strip all of them.
  let changed = true
  while (changed) {
    changed = false
    for (const m of LINE_MARKERS) {
      if (out.endsWith(m.suffix)) {
        out = out.slice(0, -m.suffix.length)
        if (source === null || source === 'unknown') source = m.source
        changed = true
      }
    }
  }
  return { line: out.replace(UNSCALABLE_SUFFIX, ''), source }
}

interface HeaderInfo {
  source: ParsedMod['source']
  name: string | null
  tier: number | null
  tags: string[]
}

const HEADER_MAIN = /^(?<kind>[^"(]+?)(?:\s+"(?<name>[^"]*)")?(?:\s*\(Tier:\s*(?<tier>\d+)\))?(?:\s*\(Rank:\s*(?<rank>\d+)\))?$/

/** Parses a header like { Desecrated Prefix Modifier "of Amanamu" (Tier: 1) — Elemental, Fire }. */
export function parseModHeader(line: string): HeaderInfo {
  const inner = line.slice(1, -1).trim()
  const parts = inner.split(HEADER_DASH).map((p) => p.trim())
  const main = parts[0] ?? ''
  // The parts after the first dash are tags, and maybe a "22% Increased" note.
  const tagPart = parts.slice(1).find((p) => !/%\s*Increased$/i.test(p))
  const tags = tagPart ? tagPart.split(/\s*,\s*/).filter((t) => t !== '') : []

  const m = HEADER_MAIN.exec(main)
  const kind = (m?.groups?.kind ?? main).trim()
  const name = m?.groups?.name ?? null
  const tier = m?.groups?.tier ? Number(m.groups.tier) : null

  return { source: headerKindToSource(kind), name: name === '' ? null : name, tier, tags }
}

function headerKindToSource(kind: string): ParsedMod['source'] {
  const k = kind.toLowerCase()
  // Prefix/suffix wins over desecrated/fractured/crafted: the mod still uses an affix slot.
  if (/\bprefix modifier$/.test(k)) return 'prefix'
  if (/\bsuffix modifier$/.test(k)) return 'suffix'
  if (k.includes('implicit')) return 'implicit'
  if (k.includes('unique modifier')) return 'unique'
  if (k.includes('enhancement') || k.includes('enchant')) return 'enchant'
  if (k.includes('desecrated')) return 'desecrated'
  if (k.includes('crafted')) return 'crafted'
  if (k.includes('rune')) return 'rune'
  return 'unknown'
}

function unrevealedMod(line: string): ParsedMod | null {
  const m = UNREVEALED_DESECRATED.exec(line)
  if (!m) return null
  // An unrevealed desecrated mod still takes an affix slot, so we report it as prefix/suffix
  // with no name. The line text "Desecrated Prefix" tells callers that it is unrevealed.
  return {
    source: m[1] === 'Prefix' ? 'prefix' : 'suffix',
    name: null,
    tier: null,
    tags: [],
    lines: [line],
  }
}

/** Parses a section that has advanced mod headers. Lines before the first header are parsed as plain lines. */
function parseAdvancedSection(section: string[]): ParsedMod[] {
  const mods: ParsedMod[] = []
  let current: ParsedMod | null = null
  for (const raw of section) {
    if (isHeaderLine(raw)) {
      const h = parseModHeader(raw)
      current = { source: h.source, name: h.name, tier: h.tier, tags: h.tags, lines: [] }
      mods.push(current)
      continue
    }
    const unrevealed = unrevealedMod(stripMarkers(raw).line)
    if (unrevealed) {
      // "Desecrated Prefix" is its own mod, never a stat line of the mod above it.
      mods.push(unrevealed)
      current = null
      continue
    }
    if (current) {
      // Stat lines belong to the last header. Markers like " (desecrated)" are removed;
      // the header already tells us the mod kind.
      current.lines.push(stripMarkers(raw).line)
    } else {
      mods.push(...parsePlainLines([raw]))
    }
  }
  return mods
}

/** Parses plain stat lines. Each line becomes one mod, because hybrid mods cannot be grouped without headers. */
function parsePlainLines(section: string[], defaultSource: ParsedMod['source'] = 'unknown'): ParsedMod[] {
  const mods: ParsedMod[] = []
  for (const raw of section) {
    const { line, source } = stripMarkers(raw)
    const unrevealed = unrevealedMod(line)
    if (unrevealed) {
      mods.push(unrevealed)
      continue
    }
    mods.push({ source: source ?? defaultSource, name: null, tier: null, tags: [], lines: [line] })
  }
  return mods
}

function isFlagSection(section: string[]): boolean {
  return section.every(
    (l) =>
      FLAG_LINES.has(l) ||
      UNIDENTIFIED.test(l) ||
      l.startsWith('Note:') ||
      l.startsWith('Grants Skill:') ||
      l.startsWith('Requires:') ||
      l.startsWith('Item Level:') ||
      l.startsWith('Sockets:') ||
      HELP_TEXT.some((re) => re.test(l)),
  )
}

// Property lines come before the mods, e.g. "Quality: +20% (augmented)", "Armour: 400",
// "Physical Damage: 10-20", "Radius: Small". Flask and charm properties have no colon.
const PROPERTY_LINE = /^[A-Z][A-Za-z' ]*:\s/
const USAGE_PROPERTY = [/^Recovers /, /^Consumes /, /^Currently has /, /^Lasts /, /^Used when /]

/** True when every line looks like an item property, not a mod. */
export function isPropertySection(section: string[]): boolean {
  return section.every((l) => PROPERTY_LINE.test(l) || USAGE_PROPERTY.some((re) => re.test(l)))
}

function allLinesMarked(section: string[]): boolean {
  return section.every((l) => {
    const { source } = stripMarkers(l)
    return source !== null || UNREVEALED_DESECRATED.test(l)
  })
}

function parseNameLines(
  rarity: string | null,
  nameLines: string[],
  unidentified: boolean,
): { name: string | null; baseType: string | null } {
  const stripSuperior = (s: string) => s.replace(/^Superior\s+/, '')
  if (nameLines.length === 0) return { name: null, baseType: null }
  if (nameLines.length >= 2) {
    // Rare / Unique: name line, then base type line.
    return { name: nameLines[0], baseType: nameLines[nameLines.length - 1] }
  }
  const line = nameLines[0]
  if (rarity === 'Magic') {
    // An unidentified magic item shows only its base, so the line is the base type.
    if (unidentified) return { name: line, baseType: stripSuperior(line) }
    return { name: line, baseType: null }
  }
  // Normal item, or an unidentified Rare/Unique that shows only its base.
  return { name: null, baseType: stripSuperior(line) }
}

export function parseItem(text: string): ParsedItem {
  const raw = text
  const sections = splitSections(text)
  const item: ParsedItem = {
    itemClass: null,
    rarity: null,
    name: null,
    baseType: null,
    itemLevel: null,
    corrupted: false,
    unidentified: false,
    defences: { armour: false, evasion: false, energyShield: false },
    mods: [],
    raw,
  }
  if (sections.length === 0) return item

  // Header section.
  const header = sections[0]
  const nameLines: string[] = []
  for (const line of header) {
    if (line.startsWith('Item Class:')) item.itemClass = line.slice('Item Class:'.length).trim()
    else if (line.startsWith('Rarity:')) item.rarity = line.slice('Rarity:'.length).trim()
    else nameLines.push(line)
  }

  // Flags and properties from all other sections.
  let itemLevelIndex = -1
  for (let i = 1; i < sections.length; i++) {
    for (const line of sections[i]) {
      const il = /^Item Level:\s*(\d+)/.exec(line)
      if (il) {
        item.itemLevel = Number(il[1])
        if (itemLevelIndex === -1) itemLevelIndex = i
      }
      if (line === 'Corrupted' || line === 'Twice Corrupted') item.corrupted = true
      if (UNIDENTIFIED.test(line)) item.unidentified = true
      // Defence properties come before the mods. Only lines like "Armour: 174" count, not mod lines.
      if (/^Armour:\s/.test(line)) item.defences.armour = true
      if (/^Evasion Rating:\s/.test(line)) item.defences.evasion = true
      if (/^Energy Shield:\s/.test(line)) item.defences.energyShield = true
    }
  }

  const names = parseNameLines(item.rarity, nameLines, item.unidentified)
  item.name = names.name
  item.baseType = names.baseType

  // Mod sections come after the Item Level section.
  const start = itemLevelIndex === -1 ? 1 : itemLevelIndex + 1
  let seenPlainExplicit = false
  const advanced = sections.some((s) => s.some(isHeaderLine))
  for (let i = start; i < sections.length; i++) {
    const section = sections[i]
    if (isFlagSection(section)) continue
    // Without an Item Level line we start at section 1, so property sections must be skipped.
    if (itemLevelIndex === -1 && isPropertySection(section)) continue
    if (section.some(isHeaderLine)) {
      item.mods.push(...parseAdvancedSection(section))
      continue
    }
    if (allLinesMarked(section)) {
      item.mods.push(...parsePlainLines(section))
      continue
    }
    // Plain format: the first unmarked section is the explicit mods.
    // Later unmarked sections are flavour text or usage help, so we skip them.
    // In the advanced format, explicit mods always have headers, so we never treat
    // unmarked text as mods there.
    if (!advanced && !seenPlainExplicit && !item.unidentified) {
      seenPlainExplicit = true
      item.mods.push(...parsePlainLines(section, item.rarity === 'Unique' ? 'unique' : 'unknown'))
    }
  }

  return item
}
