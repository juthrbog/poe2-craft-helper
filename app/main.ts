/// <reference types="vite/client" />
// Wiring for the overlay panel.
//
// In Tauri: the Rust side emits "item-text" ({ text, source }) to the "panel" window and shows
// the window. We render at once (a small "Loading…" first, then the result when the page data
// has loaded). The close button and Esc call the "hide_panel" command. After every render we
// call "resize_panel" with the panel height, so the window is only as tall as the panel.
// Outside Tauri (npm run vite-dev in a browser): a dev harness with a text box for item text.
//
// Data: in Tauri, data-loader.ts first asks for a downloaded data update (get_downloaded_bundle)
// and else uses the bundled files. When the Rust side emits "data-updated", we forget the
// loaded data, load it again and render the shown item again. The footer shows the data date.
//
// Keyword cards: words in mod text with a poe2db hover card are marked (dotted underline).
// tooltip.ts shows the card when the mouse is on such a word.

import { invoke, isTauri } from '@tauri-apps/api/core'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import type { KeywordIndex } from '../src/types.ts'
import {
  appData,
  configureDataLoader,
  dataSource,
  formatDataLine,
  loadCore,
  loadKeywords,
  loadMeta,
  loadPage,
  resetData,
  statusDiffers,
  type DataStatusLike,
} from './data-loader.ts'
import { createTooltip } from './tooltip.ts'
import { renderError, renderLoading, renderPanel } from './ui.ts'
import { buildView, DEFAULT_HOTKEY } from './view.ts'
import './styles.css'

/** Payload of the "item-text" event. "hotkey" is optional: the Rust side may send the hotkey text. */
interface ItemTextPayload {
  text: string
  source: 'hotkey' | 'clipboard' | 'debug-file'
  hotkey?: string
}

const root = document.getElementById('root') as HTMLElement
const inTauri = isTauri()

let currentText: string | null = null
let currentPool = 'normal'
let hotkey = DEFAULT_HOTKEY
// Every new render gets a number, so a slow page load cannot overwrite a newer item.
let renderToken = 0
// The data line in the footer. Empty until the meta has loaded.
let dataLine = ''
// The keyword cards. Empty until they have loaded (or when the data has none).
let keywords: KeywordIndex = {}
const tooltip = createTooltip(root, () => keywords)

/** Sets the panel HTML and fits the window to it. */
function setHtml(html: string): void {
  tooltip.hide()
  root.innerHTML = html
  fitWindow()
}

/**
 * Asks the Rust side to make the window as tall as the panel needs (it caps it at the shown
 * size). The empty, see-through part of a too-tall window would take the game's mouse clicks.
 */
function fitWindow(): void {
  if (!inTauri) return
  requestAnimationFrame(() => {
    const panel = root.querySelector<HTMLElement>('.panel')
    if (!panel) return
    const body = panel.querySelector<HTMLElement>('.body')
    const hidden = body ? body.scrollHeight - body.clientHeight : 0
    const height = Math.ceil(panel.getBoundingClientRect().height + hidden)
    invoke('resize_panel', { height }).catch((e) => console.error('resize_panel failed', e))
  })
}

/** Loads the meta of the data in use and makes the footer data line. Never fails. */
async function loadDataLine(): Promise<string> {
  try {
    const [meta, source] = await Promise.all([loadMeta(), dataSource()])
    return formatDataLine(meta, source)
  } catch (e) {
    console.error('Could not load the data meta', e)
    return ''
  }
}

async function render(): Promise<void> {
  const token = ++renderToken
  if (currentText === null) return
  let data
  try {
    ;[data, dataLine, keywords] = await Promise.all([appData(), loadDataLine(), loadKeywords()])
  } catch (e) {
    if (token === renderToken) setHtml(renderError((e as Error).message, 'Data not loaded', dataLine))
    return
  }
  if (token !== renderToken) return
  let view
  try {
    view = buildView(currentText, data, currentPool, { hotkey })
  } catch (e) {
    setHtml(renderError(`Could not read this item: ${(e as Error).message}`, 'Error', dataLine))
    return
  }
  setHtml(renderPanel(view, dataLine, keywords))
  if (view.kind === 'loading') {
    try {
      await loadPage(view.page)
    } catch (e) {
      if (token === renderToken) setHtml(renderError((e as Error).message, 'Data not loaded', dataLine))
      return
    }
    if (token === renderToken) await render()
  }
}

/** Shows a new item. Resets the pool and the scroll position. */
function showItem(text: string): void {
  currentText = text
  currentPool = 'normal'
  setHtml(renderLoading())
  void render().then(() => {
    const body = root.querySelector('.body')
    if (body) body.scrollTop = 0
  })
}

function hide(): void {
  tooltip.hide()
  if (inTauri) {
    invoke('hide_panel').catch((e) => console.error('hide_panel failed', e))
  } else {
    root.innerHTML = ''
    currentText = null
  }
}

root.addEventListener('click', (ev) => {
  const target = ev.target as HTMLElement
  if (target.closest('[data-action="close"]')) {
    hide()
    return
  }
  const poolButton = target.closest<HTMLElement>('[data-pool]')
  if (poolButton) {
    const pool = poolButton.dataset.pool ?? 'normal'
    if (pool !== currentPool) {
      tooltip.hide()
      currentPool = pool
      void render()
    }
    return
  }
  const row = target.closest('.row')
  const fam = row?.closest('.fam')
  // A row with one tier has no .tiers list (see ui.ts): nothing to expand.
  const tiers = fam?.querySelector<HTMLElement>(':scope > .tiers')
  if (fam && tiers) {
    tooltip.hide()
    const open = fam.classList.toggle('open')
    tiers.hidden = !open
    fitWindow()
  }
})

window.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    ev.preventDefault()
    tooltip.hide()
    hide()
  }
})

if (inTauri) {
  configureDataLoader({ getDownloadedBundle: () => invoke<string | null>('get_downloaded_bundle') })
}

/** Starts loading pages.json, bases.json and the meta now, so the first item renders fast. */
let preloadToken = 0
function preload(): void {
  const token = ++preloadToken
  loadCore().catch((e) => console.error(e))
  void loadKeywords()
  void loadDataLine().then((line) => {
    // A preload after a data update may finish first. Keep the newest line.
    if (token === preloadToken) dataLine = line
  })
}
preload()

if (inTauri) {
  document.documentElement.classList.add('tauri')
  void (async () => {
    const win = getCurrentWebviewWindow()
    await win.listen<ItemTextPayload>('item-text', (event) => {
      const p = event.payload
      if (p.hotkey) hotkey = p.hotkey
      showItem(typeof p.text === 'string' ? p.text : '')
    })
    // The Rust side downloaded new data, or went back to the bundled data.
    const reloadData = () => {
      resetData()
      preload()
      if (currentText !== null) void render()
    }
    await win.listen('data-updated', () => {
      console.info('data-updated: loading the data again')
      reloadData()
    })
    // An update may have finished before the listener was ready. Then there was no event,
    // so compare what we loaded with what the Rust side uses now.
    try {
      const [status, source, meta] = await Promise.all([invoke<DataStatusLike>('get_data_status'), dataSource(), loadMeta()])
      if (statusDiffers(status, source, meta)) {
        console.info('data changed before the listener was ready: loading the data again')
        reloadData()
      }
    } catch (e) {
      console.error('get_data_status failed', e)
    }
    // Tell the Rust side that the listener is ready (used by the debug-file hook).
    // Errors are ignored: the Rust side also has a timer fallback.
    invoke('ui_ready').catch(() => {})
  })()
} else {
  startDevHarness()
}

// ---------------------------------------------------------------------------
// Dev harness (browser only)
// ---------------------------------------------------------------------------

function startDevHarness(): void {
  document.documentElement.classList.add('dev')
  const harness = document.createElement('div')
  harness.className = 'harness'
  harness.innerHTML = `
    <h1>PoE2 Craft Helper: dev harness</h1>
    <p>Not running inside Tauri. Paste item text and press Render.</p>
    <textarea id="dev-text" spellcheck="false" placeholder="Item Class: Belts&#10;Rarity: Rare&#10;..."></textarea>
    <div class="harness-buttons">
      <button type="button" id="dev-render">Render</button>
      <button type="button" id="dev-belt">Sample: belt</button>
      <button type="button" id="dev-armour">Sample: body armour</button>
      <button type="button" id="dev-empty">Empty clipboard</button>
    </div>`
  document.body.insertBefore(harness, root)
  const textArea = harness.querySelector('#dev-text') as HTMLTextAreaElement
  harness.querySelector('#dev-render')!.addEventListener('click', () => showItem(textArea.value))
  harness.querySelector('#dev-empty')!.addEventListener('click', () => showItem(''))
  const sample = (load: () => Promise<{ default: string }>) => async () => {
    textArea.value = (await load()).default
    showItem(textArea.value)
  }
  // The sample texts are only in the dev server build, not in app-dist.
  if (import.meta.env.DEV) {
    harness.querySelector('#dev-belt')!.addEventListener('click', sample(() => import('../test/fixtures/real-1.0-rare-belt-advanced.txt?raw')))
    harness.querySelector('#dev-armour')!.addEventListener('click', sample(() => import('../test/fixtures/rare-body-armour-str.txt?raw')))
  } else {
    for (const id of ['#dev-belt', '#dev-armour']) harness.querySelector(id)!.remove()
  }
  runDebugFlags().catch((e) => console.error('debug flags failed', e))
}

/**
 * Debug flags for the dev harness (browser only), used for screenshots in a headless browser:
 * ?item=<item text>&pool=<pool id>&tip=<keyword text>&hideHarness=1
 * renders the item in that pool and shows the card of the first marked word with that text
 * (a .kw or .kw-name element). The page sets data-debug-done on <html> when it is ready.
 */
async function runDebugFlags(): Promise<void> {
  const q = new URLSearchParams(location.search)
  const item = q.get('item')
  if (item === null) return
  if (q.get('hideHarness') === '1') document.querySelector<HTMLElement>('.harness')?.remove()
  currentText = item
  currentPool = q.get('pool') ?? 'normal'
  await render()
  const tip = q.get('tip')
  let status = 'rendered'
  if (tip) {
    const el = [...root.querySelectorAll<HTMLElement>('.kw, .kw-name')]
      // Only a visible word: the tier lists of closed rows are hidden.
      .find((e) => e.textContent?.trim() === tip && e.getClientRects().length > 0)
    if (!el) {
      status = 'tip-not-found'
    } else {
      el.scrollIntoView({ block: 'nearest' })
      // Let the scroll event (it hides the tooltip) pass first.
      await new Promise((r) => setTimeout(r, 100))
      status = tooltip.showFor(el) ? 'tip-shown' : 'tip-no-card'
    }
  }
  document.documentElement.dataset.debugDone = status
}
