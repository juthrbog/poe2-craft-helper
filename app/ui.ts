// Pure render functions: PanelView → HTML string. No DOM, no Tauri, so node:test can test them.
// Every text from the item or the data goes through esc().

import type { FamilyView, HeaderView, PanelView, PoolView, SlotView, TierView } from './view.ts'

export const FOOTER_NOTE = 'Weights are community estimates from poe2db.tw · Not affiliated with or endorsed by Grinding Gear Games'

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

export function esc(s: string | number | null | undefined): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ESCAPES[c])
}

/** Multi-line stat text: escape every line and join with <br>. */
function lines(text: string): string {
  return text.split('\n').map(esc).join('<br>')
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

function tierRow(t: TierView): string {
  const cls = ['tier', t.aboveIlvl ? 'above' : '', t.onItem ? 'mine' : ''].filter((c) => c !== '').join(' ')
  return (
    `<div class="${cls}">` +
    `<span class="badge ${t.aboveIlvl ? 'tlow' : tierClass(t.tier)}">T${esc(t.tier)}</span>` +
    `<span class="tname" title="${esc(t.name)}">${esc(t.name)}</span>` +
    `<span class="lvl">ilvl ${esc(t.level)}</span>` +
    `<span class="stat">${lines(t.text)}</span>` +
    `<span class="w">${esc(weightText(t.weight))}</span>` +
    `</div>`
  )
}

function familyHtml(f: FamilyView): string {
  const b = f.best
  const below = f.tiers.filter((t) => !t.aboveIlvl).length - 1
  const above = f.tiers.filter((t) => t.aboveIlvl).length
  const more = [below > 0 ? `+${below} lower` : '', above > 0 ? `${above} above ilvl` : ''].filter((x) => x !== '').join(', ')
  return (
    `<div class="fam${f.onItem ? ' on-item' : ''}" data-row="${esc(f.id)}">` +
    `<div class="row" role="button" tabindex="-1" title="${esc(`${b.name}: click for all tiers`)}">` +
    `<span class="badge ${tierClass(b.tier)}">T${esc(b.tier)}</span>` +
    `<span class="tname" title="${esc(b.name)}">${esc(b.name)}</span>` +
    `<span class="lvl">ilvl ${esc(b.level)}</span>` +
    `<span class="stat">${lines(b.text)}` +
    (f.onItem ? ` <span class="onitem">${esc(onItemText(f))}</span>` : '') +
    (more ? ` <span class="more">${esc(more)}</span>` : '') +
    `</span>` +
    `<span class="w">${esc(weightText(b.weight))}</span>` +
    `</div>` +
    `<div class="tiers" hidden>${f.tiers.map(tierRow).join('')}</div>` +
    `</div>`
  )
}

function sectionHtml(title: string, families: FamilyView[]): string {
  const body = families.length === 0 ? '<div class="empty">None at this item level.</div>' : families.map(familyHtml).join('')
  return `<section class="sec"><h2>${esc(title)} <span class="count">${families.length}</span></h2>${body}</section>`
}

/** Renders the whole panel for a view. dataLine goes in the footer (see formatDataLine). */
export function renderPanel(view: PanelView, dataLine?: string): string {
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
    body(notes + sectionHtml('Prefixes', view.prefixes) + sectionHtml('Suffixes', view.suffixes) + unmatched) +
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
