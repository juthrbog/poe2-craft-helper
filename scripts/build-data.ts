// Build the local data files from poe2db.tw and the RePoE PoE2 export.
//
// Usage: node scripts/build-data.ts [--refresh]
//
// Steps:
//   1. Download https://poe2db.tw/us/Modifiers and find the item-class pages
//      (links to /us/<Page>#ModifiersCalc).
//   2. Download each page into data/raw/<Page>.html (cached; --refresh downloads again).
//   3. Read the inline "new ModsView({...})" object and write data/mods/<Page>.json.
//      Each mod is joined to the RePoE mods export to get its per-tag spawn weights.
//   4. Download RePoE base_items and item_classes, and write data/bases.json.
//   5. Write data/pages.json.
//   6. Write data/meta.json: the date of the data and the poe2db and RePoE versions.
//      The versions come from the poe2db home page and the RePoE index page (both cached too).
//   7. Download the hover card of each keyword in the mod text and of each linked mod name
//      (for example the essence of an essence mod) into data/raw/hover/<id>.html (cached),
//      and write data/keywords.json. A card that fails is logged and left out.
//
// All requests are throttled to at most one per 1.5 seconds.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AffixType, BaseIndex, BaseInfo, DataMeta, KeywordCard, KeywordIndex, KeywordRef, ModEntry, PageInfo, PageMods } from '../src/types.ts'
import { statTemplate } from '../src/lookup.ts'

export const USER_AGENT = 'poe2-craft-helper/0.3 (personal, non-commercial)'
export const POE2DB_BASE = 'https://poe2db.tw/us/'
export const REPOE_BASE = 'https://repoe-fork.github.io/poe2/'
const THROTTLE_MS = 1500

/** Version of the data file format. Increase it when the app can no longer read older files. */
export const DATA_FORMAT_VERSION = 1
export const DATA_SOURCES = ['poe2db.tw', 'repoe-fork.github.io/poe2']

// Used only if the Modifiers index page gives no links.
export const FALLBACK_PAGES = [
  'Amulets', 'Belts', 'Body_Armours_dex', 'Body_Armours_dex_int', 'Body_Armours_int', 'Body_Armours_str',
  'Body_Armours_str_dex', 'Body_Armours_str_dex_int', 'Body_Armours_str_int', 'Boots_dex', 'Boots_dex_int',
  'Boots_int', 'Boots_str', 'Boots_str_dex', 'Boots_str_int', 'Bows', 'Bucklers', 'Charms', 'Claws',
  'Crest_Shields', 'Crossbows', 'Daggers', 'Diamond', 'Emerald', 'Flails', 'Foci', 'Gloves_dex', 'Gloves_dex_int',
  'Gloves_int', 'Gloves_str', 'Gloves_str_dex', 'Gloves_str_int', 'Helmets_dex', 'Helmets_dex_int', 'Helmets_int',
  'Helmets_str', 'Helmets_str_dex', 'Helmets_str_int', 'Life_Flasks', 'Mana_Flasks', 'One_Hand_Axes',
  'One_Hand_Maces', 'One_Hand_Swords', 'Quarterstaves', 'Quivers', 'Rings', 'Ruby', 'Sapphire', 'Sceptres',
  'Spears', 'Staves', 'Talismans', 'Targes', 'Time-Lost_Diamond', 'Time-Lost_Emerald', 'Time-Lost_Ruby',
  'Time-Lost_Sapphire', 'Tower_Shields', 'Traps', 'Two_Hand_Axes', 'Two_Hand_Maces', 'Two_Hand_Swords', 'Wands',
  'Abyss_Tablet', 'Amphora_Relic', 'Breach_Tablet', 'Coffer_Relic', 'Delirium_Tablet', 'Expedition_Tablet',
  'Incense_Relic', 'Irradiated_Tablet', 'Overseer_Tablet', 'Ritual_Tablet', 'Seal_Relic', 'Tapestry_Relic',
  'Temple_Tablet', 'Urn_Relic', 'Vase_Relic',
]

// RePoE domains that hold items with poe2db modifier pages.
const BASE_DOMAINS = new Set(['item', 'flask', 'misc', 'tablet', 'sanctum_relic'])
// Released classes in those domains that are never crafted.
const SKIP_CLASSES = new Set(['HiddenItem', 'FishingRod'])

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** The page exists, but poe2db has no modifier data for it (it writes "new ModsView([])"). */
export class EmptyPageError extends Error {}

/**
 * Find "new ModsView(" in the page and return the JSON object that follows.
 * The scanner knows about strings and escapes, so braces inside strings are ignored.
 */
export function extractModsView(html: string): Record<string, unknown> {
  const marker = 'new ModsView('
  const at = html.indexOf(marker)
  if (at < 0) throw new Error('ModsView object not found')
  let start = at + marker.length
  while (start < html.length && /\s/.test(html[start])) start++
  if (html[start] === '[') throw new EmptyPageError('poe2db has no modifier data for this page (new ModsView([]))')
  if (html[start] !== '{') throw new Error('ModsView argument is not an object')
  const end = findBalancedEnd(html, start)
  return JSON.parse(html.slice(start, end + 1)) as Record<string, unknown>
}

/** Return the index of the brace that closes the object that opens at `start`. */
export function findBalancedEnd(text: string, start: number): number {
  let depth = 0
  let quote: string | null = null
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (quote !== null) {
      if (escaped) escaped = false
      else if (c === '\\') escaped = true
      else if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'") quote = c
    else if (c === '{' || c === '[') depth++
    else if (c === '}' || c === ']') {
      depth--
      if (depth === 0) return i
      if (depth < 0) break
    }
  }
  throw new Error('Unbalanced ModsView object')
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', minus: '−',
}

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ent: string) => {
    if (ent[0] === '#') {
      const code = ent[1] === 'x' || ent[1] === 'X' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole
    }
    const named = NAMED_ENTITIES[ent.toLowerCase()]
    return named ?? whole
  })
}

const NUM = '([-−+]?\\d+(?:\\.\\d+)?)'
const RANGE_RE = new RegExp(`\\(\\s*${NUM}\\s*[–—-]\\s*${NUM}\\s*\\)`, 'g')

function toNumber(s: string): number {
  return Number(s.replace('−', '-'))
}

/**
 * Convert poe2db mod HTML to plain text.
 * <br> becomes a new line. Range separators become a plain hyphen, like the game text: "+(5-8) to Strength".
 */
export function htmlToText(html: string): string {
  const withBreaks = html.replace(/<br\s*\/?>/gi, '\n')
  const stripped = decodeEntities(withBreaks.replace(/<[^>]*>/g, ''))
  const normalized = stripped.replace(RANGE_RE, (_m, a: string, b: string) => `(${a}-${b})`)
  return normalized
    .split('\n')
    .map((line) => line.replace(/[ \t ]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n')
}

/** Find all "(a-b)" ranges in mod text, in order. Fixed numbers are not ranges. */
export function parseRanges(text: string): [number, number][] {
  const out: [number, number][] = []
  for (const m of text.matchAll(RANGE_RE)) out.push([toNumber(m[1]), toNumber(m[2])])
  return out
}

/** poe2db weights are community estimates. 1 (or 0, or missing) means "unknown". */
export function normalizeWeight(dropChance: unknown): number | null {
  if (dropChance === null || dropChance === undefined || dropChance === '') return null
  const n = typeof dropChance === 'number' ? dropChance : parseInt(String(dropChance), 10)
  if (!Number.isFinite(n) || n <= 1) return null
  return n
}

/**
 * Tier rule from poe2db ModsView.js: group by type + family; take the distinct levels
 * sorted high to low; tier = index + 1. Mutates and returns the list.
 */
export function assignTiers<T extends { type: string; family: string; level: number; tier: number }>(mods: T[]): T[] {
  const levels = new Map<string, Set<number>>()
  for (const m of mods) {
    const key = `${m.type}\u0000${m.family}`
    let set = levels.get(key)
    if (!set) levels.set(key, (set = new Set()))
    set.add(m.level)
  }
  const sorted = new Map<string, number[]>()
  for (const [key, set] of levels) sorted.set(key, [...set].sort((a, b) => b - a))
  for (const m of mods) m.tier = sorted.get(`${m.type}\u0000${m.family}`)!.indexOf(m.level) + 1
  return mods
}

const META_KEYS = new Set(['baseitem', 'config', 'gen', 'opt'])

interface RawMod {
  Name?: unknown
  Code?: unknown
  Level?: unknown
  ModGenerationTypeID?: unknown
  ModFamilyList?: unknown
  DropChance?: unknown
  str?: unknown
  fossil_no?: unknown
  spawn_no?: unknown
}

function asModArray(v: unknown): RawMod[] | null {
  if (!v || typeof v !== 'object') return null
  const list = Array.isArray(v) ? v : Object.values(v as object)
  if (!list.every((m) => m && typeof m === 'object' && !Array.isArray(m))) return null
  if (list.length > 0 && !list.some((m) => 'ModGenerationTypeID' in (m as object))) return null
  return list as RawMod[]
}

/** Return the pool lists of a ModsView object: { normal: [...], desecrated: [...], ... }. */
export function modPools(view: Record<string, unknown>): Record<string, RawMod[]> {
  const out: Record<string, RawMod[]> = {}
  for (const [key, value] of Object.entries(view)) {
    if (META_KEYS.has(key)) continue
    const list = asModArray(value)
    if (list) out[key] = list
  }
  return out
}

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

// ---------------------------------------------------------------------------
// RePoE join (spawn weights per base tag)
// ---------------------------------------------------------------------------

export interface RepoeMod {
  name?: string
  generation_type?: string
  required_level?: number
  groups?: string[]
  text?: string
  spawn_weights?: { tag: string; weight: number }[]
}

export type RepoeModIndex = Map<string, RepoeMod[]>

/** Index RePoE prefix/suffix mods by "type|name|level". */
export function buildRepoeIndex(mods: Record<string, RepoeMod>): RepoeModIndex {
  const idx: RepoeModIndex = new Map()
  for (const m of Object.values(mods)) {
    if (m.generation_type !== 'prefix' && m.generation_type !== 'suffix') continue
    const key = `${m.generation_type}|${m.name ?? ''}|${m.required_level ?? 0}`
    const list = idx.get(key)
    if (list) list.push(m)
    else idx.set(key, [m])
  }
  return idx
}

/** RePoE text has markup like "[Evasion|Evasion] Rating". Turn it into a number-free stat shape. */
function repoeTemplate(text: string): string {
  return text
    .replace(/\[(?:[^\]|]*\|)?([^\]]*)\]/g, '$1')
    .split('\n')
    .map(statTemplate)
    .join('\n')
}

/**
 * Find the spawn weights of one poe2db mod in RePoE. Match: type + name + level,
 * then narrow by the same spawn tag list, the same family and the same stat shape.
 * Returns null when there is no match, or when the left-over matches disagree on the weights.
 */
export function findSpawnWeights(
  type: AffixType,
  name: string,
  level: number,
  family: string | null,
  spawnTags: string[],
  text: string,
  idx: RepoeModIndex,
): [string, number][] | null {
  let cands = idx.get(`${type}|${name}|${level}`) ?? []
  const narrow = (pred: (m: RepoeMod) => boolean) => {
    const next = cands.filter(pred)
    if (next.length > 0) cands = next
  }
  const tagKey = spawnTags.join(',')
  narrow((m) => (m.spawn_weights ?? []).map((w) => w.tag).join(',') === tagKey)
  narrow((m) => (m.groups?.[0] ?? null) === family)
  if (cands.length > 1) {
    const shape = text.split('\n').map(statTemplate).join('\n')
    narrow((m) => repoeTemplate(m.text ?? '') === shape)
  }
  if (cands.length === 0) return null
  const lists = cands.map((m) => (m.spawn_weights ?? []).map((w): [string, number] => [w.tag, w.weight]))
  const first = JSON.stringify(lists[0])
  if (lists.some((l) => JSON.stringify(l) !== first)) return null
  return lists[0]
}

// ---------------------------------------------------------------------------
// Keyword hover cards
// ---------------------------------------------------------------------------

/** A link in poe2db HTML that has a hover card. hover: the data-hover value, e.g. "?s=LZ4...%3D". */
export interface HoverRef { text: string; hover: string }

/**
 * The stable id of a hover card: a short hash of the "s" parameter of the data-hover value,
 * decoded one time. The same card always gets the same id, also when the page escapes it
 * in another way.
 */
export function hoverId(hover: string): string {
  const m = /[?&]s=([^&]*)/.exec(hover)
  let s = m ? m[1] : hover
  try {
    s = decodeURIComponent(s)
  } catch {
    // keep the raw value
  }
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 12)
}

/**
 * The address of the hover card. The data-hover value is used as it is in the page.
 * Two forms are known: "?s=..." (a parameter for https://poe2db.tw/us/hover) and a full URL
 * on the poe2db CDN (https://cdn.poe2db.tw/cache2/us/Poe_Data_KeywordPopups_hover/<hash>).
 * Returns null for a full URL that is not on poe2db.tw.
 */
export function hoverUrl(hover: string): string | null {
  if (/^https?:\/\//i.test(hover)) {
    try {
      const host = new URL(hover).hostname.toLowerCase()
      return host === 'poe2db.tw' || host.endsWith('.poe2db.tw') ? hover : null
    } catch {
      return null
    }
  }
  return `${POE2DB_BASE}hover${hover.startsWith('?') ? hover : `?${hover}`}`
}

const VOID_TAGS = new Set(['br', 'img', 'hr', 'input', 'meta', 'link', 'wbr'])

/**
 * Find the elements with a data-hover attribute in poe2db HTML, in order.
 * text: the visible text of the element (as htmlToText gives it). Nested tags inside the
 * element (for example a mod-value span) are allowed. Elements with no text are left out.
 */
export function extractHoverRefs(html: string): HoverRef[] {
  const out: HoverRef[] = []
  // Each open element: its tag name, its data-hover value (or null) and the index where its content starts.
  const stack: { tag: string; hover: string | null; start: number }[] = []
  for (const m of html.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g)) {
    const [whole, closing, rawTag, attrs] = m
    const tag = rawTag.toLowerCase()
    const at = m.index!
    if (closing) {
      const i = stack.map((e) => e.tag).lastIndexOf(tag)
      if (i < 0) continue
      const el = stack[i]
      stack.length = i
      if (el.hover === null) continue
      const text = htmlToText(html.slice(el.start, at)).replace(/\s+/g, ' ').trim()
      if (text) out.push({ text, hover: el.hover })
      continue
    }
    if (VOID_TAGS.has(tag) || attrs.trimEnd().endsWith('/')) continue
    const hm = /\bdata-hover\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(attrs)
    stack.push({ tag, hover: hm ? decodeEntities(hm[1] ?? hm[2]) : null, start: at + whole.length })
  }
  // An element is listed when it closes, so an outer element comes after the ones inside it.
  return out
}

/**
 * Keyword refs of one mod line: the hover elements whose text is in the plain mod text.
 * Order of appearance, no duplicates (same text and id). hovers (optional) collects id -> data-hover value.
 */
export function keywordRefs(html: string, plainText: string, hovers: Map<string, string> | null = null): KeywordRef[] {
  const out: KeywordRef[] = []
  const seen = new Set<string>()
  const found = extractHoverRefs(html)
  // extractHoverRefs gives an outer element after its inner ones. Sort by the place of the text.
  const placed = found
    .map((r) => ({ r, at: plainText.indexOf(r.text) }))
    .filter((x) => x.at >= 0)
    .sort((a, b) => a.at - b.at)
  for (const { r } of placed) {
    const id = hoverId(r.hover)
    const key = `${id}\u0000${r.text}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ text: r.text, id })
    if (hovers && !hovers.has(id)) hovers.set(id, r.hover)
  }
  return out
}

const BLOCK_TAG_RE = /<\/?(?:div|p|h[1-6]|li|ul|ol|table|tr)\b[^>]*>/gi

/** HTML to plain text with paragraphs: <br> is a line break, an empty line or a block element ends a paragraph. */
function cardHtmlToText(html: string): string {
  const LINE = '\u0001'
  const marked = html
    .replace(/\s+/g, ' ')
    .replace(/<br\s*\/?>/gi, LINE)
    .replace(BLOCK_TAG_RE, LINE + LINE)
    .replace(/<[^>]*>/g, '')
  const lines = decodeEntities(marked).split(LINE).map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim())
  const paragraphs: string[][] = [[]]
  for (const line of lines) {
    if (line) paragraphs[paragraphs.length - 1].push(line)
    else if (paragraphs[paragraphs.length - 1].length > 0) paragraphs.push([])
  }
  return paragraphs
    .filter((p) => p.length > 0)
    .map((p) => p.join('\n'))
    .join('\n\n')
}

// Lines of currency cards that do not help in a crafting tool.
const CARD_NOISE = [/^Stack Size:/i, /^Stackable Currency$/i, /^Right click this item\b/i, /^Shift click to unstack/i]

/**
 * Read a poe2db hover card. Two kinds are known:
 * - keyword cards: <h5 class="card-header"> title, then <div class="keyword-body"> text.
 * - item cards (currency, gems): <div class="itemName"> title, then the item stats.
 * Returns null when the HTML has no title (poe2db sends an empty page for an unknown id).
 */
export function parseKeywordCard(html: string): KeywordCard | null {
  let title = ''
  let body = ''
  const header = /<h5\b[^>]*class="[^"]*card-header[^"]*"[^>]*>([\s\S]*?)<\/h5>/i.exec(html)
  if (header) {
    title = htmlToText(header[1]).replace(/\s+/g, ' ').trim()
    body = html.slice(header.index + header[0].length)
  } else {
    const name = /<div\b[^>]*class="[^"]*\bitemName\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(html)
    if (name) {
      title = htmlToText(name[1].replace(/<br\s*\/?>/gi, ' ')).split('\n').map((l) => l.trim()).filter(Boolean).join(' ')
      // Leave out the item picture and everything before the name.
      body = html.slice(name.index + name[0].length).replace(/<div\b[^>]*class="[^"]*\bitemboximage\b[\s\S]*$/i, '')
    }
  }
  if (!title) return null
  const text = cardHtmlToText(body)
    .split('\n\n')
    .map((p) => p.split('\n').filter((l) => !CARD_NOISE.some((re) => re.test(l))).join('\n'))
    .filter((p) => p.length > 0)
    .join('\n\n')
  return { title, text }
}

/** Turn one poe2db pool into ModEntry objects with tiers. Non prefix/suffix mods are dropped.
 *  hovers (optional): collects id -> data-hover value of every keyword and name ref. */
export function normalizePool(pool: string, raw: RawMod[], repoe: RepoeModIndex | null = null, hovers: Map<string, string> | null = null): ModEntry[] {
  const out: ModEntry[] = []
  for (const m of raw) {
    const gen = String(m.ModGenerationTypeID ?? '')
    let type: AffixType
    if (gen === '1') type = 'prefix'
    else if (gen === '2') type = 'suffix'
    else continue
    const html = typeof m.str === 'string' ? m.str : ''
    const text = htmlToText(html)
    const nameHtml = typeof m.Name === 'string' ? m.Name : ''
    const name = htmlToText(nameHtml)
    const keywords = keywordRefs(html, text, hovers)
    const nameRef = keywordRefs(nameHtml, name, hovers)[0]
    const families = stringList(m.ModFamilyList)
    // No family: use Code, else the stat shape. Not the name: unrelated mods share names like "of Blood".
    const family = families[0] ?? (typeof m.Code === 'string' && m.Code ? m.Code : (modShape(text) || name))
    const parsedLevel = parseInt(String(m.Level ?? '0'), 10)
    const level = Number.isFinite(parsedLevel) ? parsedLevel : 0
    const spawnTags = stringList(m.spawn_no)
    const weights = repoe ? findSpawnWeights(type, name, level, families[0] ?? null, spawnTags, text, repoe) : null
    out.push({
      name,
      type,
      pool,
      family,
      level,
      tier: 0,
      text,
      ranges: parseRanges(text),
      weight: normalizeWeight(m.DropChance),
      spawnTags,
      craftTags: stringList(m.fossil_no),
      ...(weights ? { spawnWeights: weights } : {}),
      ...(keywords.length > 0 ? { keywords } : {}),
      ...(nameRef ? { nameRef } : {}),
    })
  }
  return assignTiers(out)
}

function modShape(text: string): string {
  return text.split('\n').map(statTemplate).join('\n')
}

/** Normalize every pool of a ModsView object. Tiers are computed inside each pool. */
export function normalizeView(view: Record<string, unknown>, repoe: RepoeModIndex | null = null, hovers: Map<string, string> | null = null): ModEntry[] {
  const out: ModEntry[] = []
  for (const [pool, raw] of Object.entries(modPools(view))) out.push(...normalizePool(pool, raw, repoe, hovers))
  return out
}

export interface PageOpt {
  page: string
  classCode: string
  tags: string | null
  baseItemName: string | null
}

export function readPageOpt(page: string, view: Record<string, unknown>): PageOpt {
  const opt = (view.opt ?? {}) as Record<string, unknown>
  return {
    page,
    classCode: typeof opt.ItemClassesCode === 'string' ? opt.ItemClassesCode : '',
    tags: typeof opt.tags === 'string' && opt.tags ? opt.tags : null,
    baseItemName: typeof opt.BaseItemName === 'string' && opt.BaseItemName ? opt.BaseItemName : null,
  }
}

/** Find links "<Page>#ModifiersCalc" in the poe2db Modifiers index page. */
export function extractCalcPages(html: string): { page: string; title: string }[] {
  const out: { page: string; title: string }[] = []
  const seen = new Set<string>()
  const re = /<a\b[^>]*href="(?:https?:\/\/poe2db\.tw)?(?:\/us\/)?([^"#?\/]+)#ModifiersCalc"[^>]*>([\s\S]*?)<\/a>/gi
  for (const m of html.matchAll(re)) {
    const page = decodeURIComponent(m[1])
    if (seen.has(page)) continue
    seen.add(page)
    const title = htmlToText(m[2]).replace(/\s+/g, ' ').trim() || page.replace(/_/g, ' ')
    out.push({ page, title })
  }
  return out
}

export interface RepoeBase {
  name: string
  item_class: string
  tags?: string[]
  domain?: string
  release_state?: string
}

/**
 * Pick the poe2db page for one base item.
 * Rules: same item class code; if a page names a base item (jewels, relics), the name must match;
 * if pages of the class carry a tag (armour split by attribute), the base must have that tag.
 */
export function mapBaseToPage(base: RepoeBase, pages: PageOpt[]): string | null {
  const sameClass = pages.filter((p) => p.classCode === base.item_class)
  if (sameClass.length === 0) return null
  const byName = sameClass.filter((p) => p.baseItemName !== null)
  if (byName.length > 0) {
    const hit = byName.find((p) => p.baseItemName!.toLowerCase() === base.name.toLowerCase())
    if (hit) return hit.page
  }
  const generic = sameClass.filter((p) => p.baseItemName === null)
  const tags = new Set(base.tags ?? [])
  const tagged = generic.filter((p) => p.tags !== null)
  if (tagged.length > 0) {
    const hit = tagged.find((p) => tags.has(p.tags!))
    if (hit) return hit.page
  }
  const untagged = generic.filter((p) => p.tags === null)
  if (untagged.length === 1) return untagged[0].page
  if (generic.length === 1) return generic[0].page
  return null
}

// ---------------------------------------------------------------------------
// Data meta (data/meta.json)
// ---------------------------------------------------------------------------

/** Compare dotted version numbers: "1.0.10" > "1.0.9". Letters after a number count as text. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.')
  const pb = b.split('.')
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? '0'
    const y = pb[i] ?? '0'
    const nx = parseInt(x, 10)
    const ny = parseInt(y, 10)
    if (nx !== ny) return (Number.isNaN(nx) ? -1 : nx) - (Number.isNaN(ny) ? -1 : ny)
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

/**
 * Find the game version in poe2db HTML. The menu links to the patch notes page,
 * for example href="/us/Version_1.0.0". If there are more links, the highest version wins.
 */
export function parsePoe2dbVersion(html: string): string | null {
  let best: string | null = null
  for (const m of html.matchAll(/Version_(\d+(?:\.\d+)+[a-z]?)\b/g)) {
    if (best === null || compareVersions(m[1], best) > 0) best = m[1]
  }
  return best
}

/** Find the game version in the RePoE index page title: "RePoE - PoE2 version 1.0.0.2.8". */
export function parseRepoeVersion(html: string): string | null {
  const m = /PoE2 version\s+(\d+(?:\.\d+)+)/i.exec(html)
  return m ? m[1] : null
}

/** "YYYY-MM-DD" in UTC. */
export function utcDate(d: Date): string {
  return d.toISOString().slice(0, 10)
}

/**
 * Make the content of data/meta.json.
 * fetchTimes: the download times of the source files (the file times in data/raw/).
 * dataDate is the UTC date of the newest one. With no times, the build time is used.
 */
export function buildMeta(opts: { fetchTimes: Date[]; homeHtml: string | null; repoeIndexHtml: string | null; builtAt?: Date }): DataMeta {
  const builtAt = opts.builtAt ?? new Date()
  const times = opts.fetchTimes.filter((t) => Number.isFinite(t.getTime()))
  const newest = times.length > 0 ? new Date(Math.max(...times.map((t) => t.getTime()))) : builtAt
  return {
    formatVersion: DATA_FORMAT_VERSION,
    builtAt: builtAt.toISOString(),
    dataDate: utcDate(newest),
    poe2dbVersion: opts.homeHtml ? parsePoe2dbVersion(opts.homeHtml) : null,
    repoeVersion: opts.repoeIndexHtml ? parseRepoeVersion(opts.repoeIndexHtml) : null,
    sources: [...DATA_SOURCES],
  }
}

// ---------------------------------------------------------------------------
// Download and build
// ---------------------------------------------------------------------------

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DATA = path.join(ROOT, 'data')
const RAW = path.join(DATA, 'raw')
const MODS = path.join(DATA, 'mods')
const HOVER = path.join(RAW, 'hover')

let lastRequest = 0

async function throttledFetch(url: string): Promise<string> {
  const wait = lastRequest + THROTTLE_MS - Date.now()
  if (wait > 0) await new Promise((r) => setTimeout(r, wait))
  lastRequest = Date.now()
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/json' } })
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
  return await res.text()
}

async function cachedGet(url: string, file: string, refresh: boolean): Promise<string> {
  if (!refresh && fs.existsSync(file)) return fs.readFileSync(file, 'utf8')
  let lastError: unknown
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const body = await throttledFetch(url)
      fs.writeFileSync(file, body)
      console.log(`downloaded ${url}`)
      return body
    } catch (e) {
      lastError = e
      console.warn(`failed ${url} (attempt ${attempt}): ${(e as Error).message}`)
    }
  }
  throw lastError
}

function writeJson(file: string, value: unknown): void {
  fs.writeFileSync(file, JSON.stringify(value, null, 1) + '\n')
}

/**
 * Download (or read from data/raw/hover/) the card of each hover id. A card that fails is logged
 * and left out. A response without a card is not saved, so the next run tries it again.
 */
async function buildKeywordIndex(hovers: Map<string, string>, refresh: boolean): Promise<{ index: KeywordIndex; failed: { id: string; url: string; error: string }[]; downloaded: number }> {
  fs.mkdirSync(HOVER, { recursive: true })
  const index: KeywordIndex = {}
  const failed: { id: string; url: string; error: string }[] = []
  let downloaded = 0
  const ids = [...hovers.keys()].sort()
  for (const [n, id] of ids.entries()) {
    const file = path.join(HOVER, `${id}.html`)
    const url = hoverUrl(hovers.get(id)!)
    if (url === null) {
      failed.push({ id, url: hovers.get(id)!, error: 'not a poe2db.tw address' })
      continue
    }
    if (!refresh && fs.existsSync(file)) {
      const card = parseKeywordCard(fs.readFileSync(file, 'utf8'))
      if (card) {
        index[id] = card
        continue
      }
    }
    let error = 'no card in the response'
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const body = await throttledFetch(url)
        const card = parseKeywordCard(body)
        if (card) {
          fs.writeFileSync(file, body)
          index[id] = card
          error = ''
          break
        }
        error = 'no card in the response'
      } catch (e) {
        error = (e as Error).message
        console.warn(`failed ${url} (attempt ${attempt}): ${error}`)
      }
    }
    downloaded++
    if (error) failed.push({ id, url, error })
    if (downloaded % 25 === 0) console.log(`hover cards: ${n + 1}/${ids.length} (${downloaded} downloaded, ${failed.length} failed)`)
  }
  const sorted: KeywordIndex = {}
  for (const id of Object.keys(index).sort()) sorted[id] = index[id]
  return { index: sorted, failed, downloaded }
}

async function main(): Promise<void> {
  const refresh = process.argv.includes('--refresh')
  fs.mkdirSync(RAW, { recursive: true })
  fs.mkdirSync(MODS, { recursive: true })

  // Item class display names ("Body Armour" -> "Body Armours"), as in the game's "Item Class:" line.
  // Raw files that the data comes from. Their file times give the data date in meta.json.
  const usedRaw: string[] = [path.join(RAW, 'repoe_item_classes.min.json'), path.join(RAW, 'repoe_mods.min.json'), path.join(RAW, 'Modifiers.html')]

  const classesRaw = await cachedGet(`${REPOE_BASE}item_classes.min.json`, path.join(RAW, 'repoe_item_classes.min.json'), refresh)
  const itemClasses = JSON.parse(classesRaw) as Record<string, { name?: string }>
  const className = (code: string): string => itemClasses[code]?.name || code

  // Mod spawn weights per tag, to drop mods a base cannot roll (shields, flasks).
  const repoeModsRaw = await cachedGet(`${REPOE_BASE}mods.min.json`, path.join(RAW, 'repoe_mods.min.json'), refresh)
  const repoeIndex = buildRepoeIndex(JSON.parse(repoeModsRaw) as Record<string, RepoeMod>)

  const indexHtml = await cachedGet(`${POE2DB_BASE}Modifiers`, path.join(RAW, 'Modifiers.html'), refresh)
  let calcPages = extractCalcPages(indexHtml)
  if (calcPages.length === 0) {
    console.warn('No pages found in the Modifiers index; using the built-in list.')
    calcPages = FALLBACK_PAGES.map((page) => ({ page, title: page.replace(/_/g, ' ') }))
  }
  console.log(`${calcPages.length} modifier pages`)

  const fetchedAt = new Date().toISOString()
  const pageInfos: PageInfo[] = []
  const pageOpts: PageOpt[] = []
  const failed: { page: string; error: string }[] = []
  const counts: string[] = []
  const hovers = new Map<string, string>() // hover card id -> data-hover value

  for (const { page, title } of calcPages) {
    try {
      const html = await cachedGet(POE2DB_BASE + encodeURIComponent(page), path.join(RAW, `${page}.html`), refresh)
      const view = extractModsView(html)
      const opt = readPageOpt(page, view)
      const mods = normalizeView(view, repoeIndex, hovers)
      const noJoin = mods.filter((m) => m.pool === 'normal' && !m.spawnWeights).length
      if (noJoin > 0) console.warn(`${page}: ${noJoin} normal mods have no RePoE spawn weights`)
      const itemClass = className(opt.classCode)
      const pageMods: PageMods = {
        page,
        itemClass,
        tag: opt.tags,
        source: `${POE2DB_BASE}${page}#ModifiersCalc`,
        fetchedAt: fs.statSync(path.join(RAW, `${page}.html`)).mtime.toISOString() || fetchedAt,
        mods,
      }
      writeJson(path.join(MODS, `${page}.json`), pageMods)
      pageInfos.push({ page, itemClass, tag: opt.tags, title })
      usedRaw.push(path.join(RAW, `${page}.html`))
      pageOpts.push(opt)
      const normal = mods.filter((m) => m.pool === 'normal')
      const p = normal.filter((m) => m.type === 'prefix').length
      counts.push(`${page} ${normal.length} (${p}/${normal.length - p})`)
    } catch (e) {
      failed.push({ page, error: (e as Error).message })
      console.warn(`page ${page} failed: ${(e as Error).message}`)
    }
  }
  writeJson(path.join(DATA, 'pages.json'), pageInfos)

  // Base items
  const basesRaw = await cachedGet(`${REPOE_BASE}base_items.min.json`, path.join(RAW, 'repoe_base_items.min.json'), refresh)
  const allBases = JSON.parse(basesRaw) as Record<string, RepoeBase>
  const bases: BaseIndex = {}
  const unmapped: string[] = []
  for (const b of Object.values(allBases)) {
    if (b.release_state !== 'released' || !BASE_DOMAINS.has(b.domain ?? '') || !b.name) continue
    if (b.name.startsWith('[')) continue // "[DNT]" and "[DNT-UNUSED]" placeholder bases
    // Keep bases without a page too (page: null), so the CLI can say "no data for this item".
    if (SKIP_CLASSES.has(b.item_class)) continue
    const key = b.name.toLowerCase()
    const page = mapBaseToPage(b, pageOpts)
    const info: BaseInfo = { name: b.name, itemClass: className(b.item_class), tags: b.tags ?? [], page }
    const existing = bases[key]
    if (existing && existing.page !== null) continue // keep the first mapped one
    bases[key] = info
  }
  for (const b of Object.values(bases)) if (b.page === null) unmapped.push(`${b.name} [${b.itemClass}; ${b.tags.join(',')}]`)
  const sortedBases: BaseIndex = {}
  for (const key of Object.keys(bases).sort()) sortedBases[key] = bases[key]
  writeJson(path.join(DATA, 'bases.json'), sortedBases)
  usedRaw.push(path.join(RAW, 'repoe_base_items.min.json'))

  // Version pages. They are optional: without them the versions in meta.json are null.
  const optionalGet = async (url: string, file: string): Promise<string | null> => {
    try {
      return await cachedGet(url, path.join(RAW, file), refresh)
    } catch (e) {
      console.warn(`no version info from ${url}: ${(e as Error).message}`)
      return null
    }
  }
  const homeHtml = await optionalGet(POE2DB_BASE, 'home.html')
  const repoeIndexHtml = await optionalGet(REPOE_BASE, 'repoe_index.html')
  const meta = buildMeta({
    fetchTimes: usedRaw.filter((f) => fs.existsSync(f)).map((f) => fs.statSync(f).mtime),
    // The Modifiers page has the same menu as the home page, so it can also give the version.
    homeHtml: [homeHtml, indexHtml].filter((h) => h !== null).join('\n'),
    repoeIndexHtml,
  })
  writeJson(path.join(DATA, 'meta.json'), meta)

  // Hover cards of the keywords and the linked mod names.
  console.log(`\n${hovers.size} hover cards`)
  const keywords = await buildKeywordIndex(hovers, refresh)
  writeJson(path.join(DATA, 'keywords.json'), keywords.index)

  console.log('\nNormal pool per page: total (prefix/suffix)')
  console.log(counts.join('; '))
  console.log(`\npages ok: ${pageInfos.length}, failed: ${failed.length}`)
  for (const f of failed) console.log(`  FAILED ${f.page}: ${f.error}`)
  console.log(`bases: ${Object.keys(sortedBases).length}, without page: ${unmapped.length}`)
  for (const u of unmapped.slice(0, 30)) console.log(`  no page: ${u}`)
  console.log(`meta: data ${meta.dataDate}, poe2db ${meta.poe2dbVersion ?? '?'}, RePoE ${meta.repoeVersion ?? '?'}`)
  console.log(`hover cards: ${Object.keys(keywords.index).length} of ${hovers.size} (${keywords.downloaded} downloaded now), failed: ${keywords.failed.length}`)
  for (const f of keywords.failed) console.log(`  FAILED card ${f.id}: ${f.error} (${f.url})`)
  if (failed.length > 0) {
    // The data is not complete. Do not publish it (publish-data also checks the page count).
    console.error(`\n${failed.length} page(s) failed. The data is not complete. Run the script again.`)
    process.exitCode = 1
  }
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e)
    process.exitCode = 1
  })
}
