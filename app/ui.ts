// Pure render functions: PanelView → HTML string. No DOM, no Tauri, so node:test can test them.
// Every text from the item or the data goes through esc().

import { dpsDetails, dpsParts } from '../src/dps.ts'
import type { KeywordIndex, KeywordRef } from '../src/types.ts'
import type { FamilyView, HeaderView, PanelView, PoolView, SlotView, TierView } from './view.ts'

export const FOOTER_NOTE = 'Weights are community estimates from poe2db.tw · Not affiliated with or endorsed by Grinding Gear Games'

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

export function esc(s: string | number | null | undefined): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ESCAPES[c])
}

/** Multi-line stat text: escape every line and join with <br>. Keywords with a card get a hover span. */
function lines(text: string, refs?: KeywordRef[], index?: KeywordIndex): string {
  return text
    .split('\n')
    .map((line) => decorateLine(line, refs, index))
    .join('<br>')
}

function hasCard(index: KeywordIndex | undefined, id: string): boolean {
  return index !== undefined && Object.hasOwn(index, id)
}

/**
 * Escapes one plain-text line and wraps the first place of each keyword (that has a card in
 * the index) in <span class="kw" data-kw="id">. The search runs on the plain text, and every
 * part is escaped on its own, so no HTML from the data gets into the page. Longer keywords are
 * placed first. Places that overlap a keyword that is already placed are skipped.
 */
export function decorateLine(line: string, refs?: KeywordRef[], index?: KeywordIndex): string {
  if (!refs || refs.length === 0 || !index) return esc(line)
  const hits: { start: number; end: number; id: string }[] = []
  // Longer keywords first: "Fire Resistance" must win over "Fire" in the same place.
  // The refs are for the whole mod, so a short ref of one line can also match in another line.
  const ordered = refs
    .filter((r) => r && typeof r.text === 'string')
    .map((r, i) => ({ r, i }))
    .sort((a, b) => b.r.text.length - a.r.text.length || a.i - b.i)
    .map((x) => x.r)
  for (const ref of ordered) {
    if (!ref || typeof ref.text !== 'string' || ref.text === '' || !hasCard(index, ref.id)) continue
    let from = 0
    while (from <= line.length) {
      const at = line.indexOf(ref.text, from)
      if (at < 0) break
      const end = at + ref.text.length
      if (!hits.some((h) => at < h.end && end > h.start)) {
        hits.push({ start: at, end, id: ref.id })
        break
      }
      from = at + 1
    }
  }
  if (hits.length === 0) return esc(line)
  hits.sort((a, b) => a.start - b.start)
  let out = ''
  let pos = 0
  for (const h of hits) {
    out += esc(line.slice(pos, h.start))
    out += `<span class="kw" data-kw="${esc(h.id)}">${esc(line.slice(h.start, h.end))}</span>`
    pos = h.end
  }
  return out + esc(line.slice(pos))
}

/** The mod name cell. With a card for the name, it gets class "kw-name" (and no native title). */
function nameCell(name: string, ref: KeywordRef | undefined, index: KeywordIndex | undefined): string {
  if (ref && hasCard(index, ref.id)) return `<span class="tname kw-name" data-kw="${esc(ref.id)}">${esc(name)}</span>`
  return `<span class="tname" title="${esc(name)}">${esc(name)}</span>`
}

export function tierClass(tier: number): string {
  if (tier <= 1) return 't1'
  if (tier === 2) return 't2'
  if (tier === 3) return 't3'
  return 'tlow'
}

function weightText(w: number | null): string {
  return w === null ? '' : `~${w}`
}

function slotText(label: string, s: SlotView | null): string {
  return s === null ? `${label} ?` : `${label} ${s.used}/${s.limit}`
}

function closeButton(): string {
  return '<button type="button" class="close" data-action="close" title="Close (Esc)" aria-label="Close">×</button>'
}

/** dataLine: the date and source of the data, for example "Data: 2026-12-13 · poe2db 1.0.0 · bundled". */
function footer(dataLine?: string): string {
  const data = dataLine ? `<div class="data-line">${esc(dataLine)}</div>` : ''
  return `<footer class="foot"><div>${esc(FOOTER_NOTE)}${data}</div><div class="esc-hint">Esc to close</div></footer>`
}

function headerHtml(h: HeaderView, withSlots: boolean): string {
  const meta = [h.itemClass, h.rarity, h.itemLevel === null ? 'ilvl ?' : `ilvl ${h.itemLevel}`].filter((x) => x !== null)
  const parts = [`<div class="base">${esc(h.baseType)}</div>`]
  if (h.name) parts.push(`<div class="name">${esc(h.name)}</div>`)
  parts.push(`<div class="meta">${meta.map(esc).join(' · ')}</div>`)
  if (h.page) parts.push(`<div class="meta">poe2db page: <span class="page">${esc(h.page)}</span></div>`)
  if (h.dps) {
    const split = dpsParts(h.dps)
    parts.push(
      `<div class="dps" title="DPS of the weapon only, without skills, passives or critical hits">DPS ${esc(h.dps.total.toFixed(1))}` +
        (split ? ` <span class="dps-split">${esc(split)}</span>` : '') +
        `</div><div class="meta">${esc(dpsDetails(h.dps))}</div>`,
    )
  }
  if (withSlots) {
    const est = h.slotsEstimated ? ' <span class="muted">(estimate)</span>' : ''
    parts.push(`<div class="slots">${esc(slotText('Prefixes', h.prefixes))} · ${esc(slotText('Suffixes', h.suffixes))}${est}</div>`)
  }
  return `<header class="hdr">${closeButton()}${parts.join('')}</header>`
}

function poolsHtml(pools: PoolView[]): string {
  if (pools.length <= 1) return ''
  const buttons = pools.map(
    (p) =>
      `<button type="button" class="pool${p.active ? ' active' : ''}" data-pool="${esc(p.id)}" title="${esc(`${p.prefixes} prefixes, ${p.suffixes} suffixes`)}">${esc(p.label)}</button>`,
  )
  return `<nav class="pools" aria-label="Mod pool">${buttons.join('')}</nav>`
}

/** "[on item: Studded T9]". Plain item text has no mod names: then "[on item: T9]" or "[on item]". */
export function onItemText(f: FamilyView): string {
  if (!f.onItem) return ''
  const name = f.onItem.name && f.onItem.name !== '?' ? f.onItem.name : ''
  const tier = f.onItem.tier === null ? '' : `T${f.onItem.tier}`
  const label = [name, tier].filter((x) => x !== '').join(' ')
  return label === '' ? '[on item]' : `[on item: ${label}]`
}

function tierRow(t: TierView, index: KeywordIndex | undefined): string {
  const cls = ['tier', t.aboveIlvl ? 'above' : '', t.onItem ? 'mine' : ''].filter((c) => c !== '').join(' ')
  return (
    `<div class="${cls}">` +
    `<span class="badge ${t.aboveIlvl ? 'tlow' : tierClass(t.tier)}">T${esc(t.tier)}</span>` +
    nameCell(t.name, t.nameRef, index) +
    `<span class="lvl">ilvl ${esc(t.level)}</span>` +
    `<span class="stat">${lines(t.text, t.keywords, index)}</span>` +
    `<span class="w">${esc(weightText(t.weight))}</span>` +
    `</div>`
  )
}

/** True when the row has more than one tier to show. A single tier does not expand. */
export function isExpandable(f: FamilyView): boolean {
  return f.tiers.length > 1
}

function familyHtml(f: FamilyView, index: KeywordIndex | undefined): string {
  const b = f.best
  const below = f.tiers.filter((t) => !t.aboveIlvl).length - 1
  const above = f.tiers.filter((t) => t.aboveIlvl).length
  const more = [below > 0 ? `+${below} lower` : '', above > 0 ? `${above} above ilvl` : ''].filter((x) => x !== '').join(', ')
  const expandable = isExpandable(f)
  const row = expandable
    ? `<div class="row" role="button" tabindex="-1">`
    : `<div class="row single">`
  return (
    `<div class="fam${f.onItem ? ' on-item' : ''}" data-row="${esc(f.id)}">` +
    row +
    // The hint title is on the badge only, not on the row: a native tooltip over the keyword
    // words would cover the keyword card.
    `<span class="badge ${tierClass(b.tier)}"${expandable ? ' title="Click the row for all tiers"' : ''}>T${esc(b.tier)}</span>` +
    nameCell(b.name, b.nameRef, index) +
    `<span class="lvl">ilvl ${esc(b.level)}</span>` +
    `<span class="stat">${lines(b.text, b.keywords, index)}` +
    (f.onItem ? ` <span class="onitem">${esc(onItemText(f))}</span>` : '') +
    (more ? ` <span class="more">${esc(more)}</span>` : '') +
    `</span>` +
    `<span class="w">${esc(weightText(b.weight))}</span>` +
    `</div>` +
    (expandable ? `<div class="tiers" hidden>${f.tiers.map((t) => tierRow(t, index)).join('')}</div>` : '') +
    `</div>`
  )
}

function sectionHtml(title: string, families: FamilyView[], index: KeywordIndex | undefined): string {
  const body =
    families.length === 0 ? '<div class="empty">None at this item level.</div>' : families.map((f) => familyHtml(f, index)).join('')
  return `<section class="sec"><h2>${esc(title)} <span class="count">${families.length}</span></h2>${body}</section>`
}

/**
 * Renders the whole panel for a view. dataLine goes in the footer (see formatDataLine).
 * keywords: the hover cards. Words without a card in it are not marked.
 */
export function renderPanel(view: PanelView, dataLine?: string, keywords?: KeywordIndex): string {
  if (view.kind === 'error') {
    return `<div class="panel">${view.header ? headerHtml(view.header, false) : ''}${body(errorBox(view.title, view.message, view.header === null))}${footer(dataLine)}</div>`
  }
  if (view.kind === 'loading') {
    return `<div class="panel">${headerHtml(view.header, false)}${body('<div class="loading">Loading…</div>')}${footer(dataLine)}</div>`
  }
  const notes = view.notes.map((n) => `<div class="note">${esc(n)}</div>`).join('')
  const unmatched =
    view.unmatched.length === 0
      ? ''
      : `<div class="unmatched"><div>${esc(view.unmatchedNote ?? '')}</div><ul>${view.unmatched.map((u) => `<li>${esc(u)}</li>`).join('')}</ul></div>`
  return (
    `<div class="panel">` +
    headerHtml(view.header, true) +
    poolsHtml(view.pools) +
    body(notes + sectionHtml('Prefixes', view.prefixes, keywords) + sectionHtml('Suffixes', view.suffixes, keywords) + unmatched) +
    footer(dataLine) +
    `</div>`
  )
}

/** The part of the panel that scrolls. The header, pool switch and footer stay in view. */
function body(html: string): string {
  return `<div class="body">${html}</div>`
}

function errorBox(title: string, message: string, withClose: boolean): string {
  return `<div class="error">${withClose ? closeButton() : ''}<div class="error-title">${esc(title)}</div><div class="error-msg">${esc(message)}</div></div>`
}

/** A small panel shown while the data loads, before the item can be parsed. */
export function renderLoading(): string {
  return `<div class="panel"><header class="hdr">${closeButton()}</header>${body('<div class="loading">Loading…</div>')}</div>`
}

/** Renders a panel with only an error message. */
export function renderError(msg: string, title: string = 'Nothing to show', dataLine?: string): string {
  return `<div class="panel">${body(errorBox(title, msg, true))}${footer(dataLine)}</div>`
}
