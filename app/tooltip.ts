// Hover cards for keywords in mod text (<span class="kw">) and for mod names (<span class="kw-name">).
//
// We use one tooltip element of our own, not the native title attribute: Windows often does not
// show native tooltips in a window that is not active, and the panel never takes the focus.
//
// The window is only as tall as the panel (resize_panel), so the tooltip must stay inside the
// panel. placeTooltip() does that math. It is pure, so node:test can test it. The rest of the
// file uses the DOM and runs only in the page.

import type { KeywordCard, KeywordIndex } from '../src/types.ts'

export interface Box {
  left: number
  top: number
  width: number
  height: number
}

export interface Placement {
  left: number
  top: number
  /** Width to give the tooltip (never wider than the bounds). */
  width: number
  /** The tooltip scrolls inside when its content is taller than this. */
  maxHeight: number
  side: 'below' | 'above' | 'over'
}

/** Space between the word and the tooltip, and between the tooltip and the panel edge. */
export const GAP = 4
export const MAX_WIDTH = 320
/** Below this height on both sides, the tooltip covers the word instead (side "over"). */
export const MIN_SIDE_HEIGHT = 60

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(v, hi))
}

/**
 * Where to put a tooltip of size `tip` for the word at `anchor`, fully inside `bounds`.
 * First choice: below the word. Then above it. If it fits on neither side, it goes on the side
 * with more space and gets a max height (it scrolls). If both sides are very small, it covers
 * the word and may use the whole height of the bounds.
 */
export function placeTooltip(anchor: Box, tip: { width: number; height: number }, bounds: Box, gap: number = GAP): Placement {
  const inner = {
    left: bounds.left + gap,
    top: bounds.top + gap,
    right: bounds.left + bounds.width - gap,
    bottom: bounds.top + bounds.height - gap,
  }
  const innerHeight = Math.max(0, inner.bottom - inner.top)
  const width = Math.max(0, Math.min(tip.width, inner.right - inner.left))
  const left = clamp(anchor.left, inner.left, inner.right - width)

  const below = inner.bottom - (anchor.top + anchor.height + gap)
  const above = anchor.top - gap - inner.top
  if (tip.height <= below) return { left, top: anchor.top + anchor.height + gap, width, maxHeight: below, side: 'below' }
  if (tip.height <= above) return { left, top: anchor.top - gap - tip.height, width, maxHeight: above, side: 'above' }

  const need = Math.min(tip.height, MIN_SIDE_HEIGHT)
  if (below >= above && below >= need) return { left, top: anchor.top + anchor.height + gap, width, maxHeight: below, side: 'below' }
  if (above > below && above >= need) return { left, top: inner.top, width, maxHeight: above, side: 'above' }

  // Not enough room on either side: cover the word, centred on it, inside the bounds.
  const height = Math.min(tip.height, innerHeight)
  const top = clamp(anchor.top + anchor.height / 2 - height / 2, inner.top, inner.bottom - height)
  return { left, top, width, maxHeight: innerHeight, side: 'over' }
}

/** The card text split into paragraphs (blank lines between them). */
export function paragraphs(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p !== '')
}

// ---------------------------------------------------------------------------
// DOM part
// ---------------------------------------------------------------------------

export interface Tooltip {
  /** Hides the tooltip (no effect when it is hidden). */
  hide(): void
  /** Shows the card of a .kw or .kw-name element. Returns false when there is no card. */
  showFor(el: HTMLElement): boolean
  /** True while the tooltip is shown. */
  visible(): boolean
}

const SELECTOR = '.kw, .kw-name'
/** Time to move the mouse from the word onto the tooltip (to scroll it) before it hides. */
const HIDE_DELAY_MS = 150

function rectOf(el: Element): Box {
  const r = el.getBoundingClientRect()
  return { left: r.left, top: r.top, width: r.width, height: r.height }
}

/** The visible part of the panel: the panel box cut to the window. */
function panelBounds(root: HTMLElement): Box {
  const panel = root.querySelector('.panel') ?? root
  const r = rectOf(panel)
  const left = Math.max(0, r.left)
  const top = Math.max(0, r.top)
  const right = Math.min(window.innerWidth, r.left + r.width)
  const bottom = Math.min(window.innerHeight, r.top + r.height)
  return { left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) }
}

/**
 * Sets up the tooltip for the words in `root`. getIndex gives the current cards (they can
 * change after a data update). The tooltip element goes in document.body, so a new render of
 * root does not remove it; call hide() before a render.
 */
export function createTooltip(root: HTMLElement, getIndex: () => KeywordIndex): Tooltip {
  const tip = document.createElement('div')
  tip.className = 'kw-tip'
  tip.setAttribute('role', 'tooltip')
  tip.hidden = true
  document.body.appendChild(tip)

  let anchor: HTMLElement | null = null
  let hideTimer: ReturnType<typeof setTimeout> | null = null

  const cancelHide = () => {
    if (hideTimer !== null) clearTimeout(hideTimer)
    hideTimer = null
  }
  const hide = () => {
    cancelHide()
    anchor = null
    tip.hidden = true
    tip.replaceChildren()
  }
  const hideSoon = () => {
    cancelHide()
    hideTimer = setTimeout(hide, HIDE_DELAY_MS)
  }

  const fill = (card: KeywordCard) => {
    const title = document.createElement('div')
    title.className = 'kw-tip-title'
    title.textContent = card.title
    const parts = paragraphs(card.text).map((p) => {
      const el = document.createElement('p')
      el.textContent = p
      return el
    })
    tip.replaceChildren(title, ...parts)
  }

  const showFor = (el: HTMLElement): boolean => {
    const id = el.dataset.kw
    const index = getIndex()
    const card = id !== undefined && Object.hasOwn(index, id) ? index[id] : undefined
    if (!card) {
      hide()
      return false
    }
    cancelHide()
    anchor = el
    fill(card)
    const bounds = panelBounds(root)
    // Measure at the width it will have, with no height limit.
    tip.style.left = '0px'
    tip.style.top = '0px'
    tip.style.maxHeight = 'none'
    tip.style.width = ''
    tip.style.maxWidth = `${Math.max(0, Math.min(MAX_WIDTH, bounds.width - 2 * GAP))}px`
    tip.style.visibility = 'hidden'
    tip.hidden = false
    tip.scrollTop = 0
    const size = tip.getBoundingClientRect()
    const p = placeTooltip(rectOf(el), { width: Math.ceil(size.width), height: Math.ceil(size.height) }, bounds)
    tip.style.width = `${p.width}px`
    tip.style.left = `${p.left}px`
    tip.style.top = `${p.top}px`
    tip.style.maxHeight = `${p.maxHeight}px`
    tip.dataset.side = p.side
    tip.style.visibility = ''
    return true
  }

  root.addEventListener('mouseover', (ev) => {
    const el = (ev.target as Element).closest<HTMLElement>(SELECTOR)
    if (el && root.contains(el)) {
      if (el !== anchor || tip.hidden) showFor(el)
      else cancelHide()
    }
  })
  root.addEventListener('mouseout', (ev) => {
    if (!anchor) return
    const to = ev.relatedTarget as Node | null
    if (to && (anchor.contains(to) || tip.contains(to))) return
    hideSoon()
  })
  tip.addEventListener('mouseenter', cancelHide)
  tip.addEventListener('mouseleave', (ev) => {
    const to = ev.relatedTarget as Node | null
    if (anchor && to && anchor.contains(to)) return
    hideSoon()
  })
  // Scroll events do not bubble: listen in the capture phase for the .body scroll.
  root.addEventListener('scroll', hide, true)
  window.addEventListener('blur', hide)
  window.addEventListener('resize', hide)

  return { hide, showFor, visible: () => !tip.hidden }
}
