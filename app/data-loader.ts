// Loads the mod data for the panel. The data comes from one of two places:
// - "downloaded": a data update that the Rust side downloaded (command get_downloaded_bundle).
//   It is one JSON object { meta, pages, bases, mods }.
// - "bundled": the files that scripts/build-app-data.ts writes to app/public/data/. They are
//   part of the app. The page fetches them one by one.
// The loader asks for the downloaded bundle once. If there is none (or it is not valid, or we
// are not in Tauri), it uses the bundled files. Every file is loaded once and kept in memory.
// resetData() forgets everything, for the "data-updated" event.
// Keyword cards (hover text, added in 0.3.0) come from the bundle's "keywords" key or from
// data/keywords.json. When they are missing, the panel works without hover cards.
//
// This file has no Tauri imports, so node:test can test it. main.ts gives the Tauri parts
// with configureDataLoader().

import type { BaseIndex, DataBundle, DataMeta, KeywordCard, KeywordIndex, PageInfo, PageMods } from '../src/types.ts'
import type { AppData } from './view.ts'

export type DataSource = 'bundled' | 'downloaded'

const DATA_URL = 'data/'

export interface DataLoaderOptions {
  /** Returns the downloaded bundle as JSON text, or null. Missing outside Tauri. */
  getDownloadedBundle?: () => Promise<string | null>
  /** Loads one bundled file (path relative to data/). The default uses fetch(). */
  fetchJson?: (path: string) => Promise<unknown>
}

interface Store {
  source: DataSource
  bundle: DataBundle | null
}

let options: DataLoaderOptions = {}
let store: Promise<Store> | null = null
let core: Promise<{ pages: PageInfo[]; bases: BaseIndex }> | null = null
let metaPromise: Promise<DataMeta | null> | null = null
let keywordsPromise: Promise<KeywordIndex> | null = null
const pageCache = new Map<string, PageMods>()
const pagePending = new Map<string, Promise<PageMods>>()
// Increased by resetData(), so a load that started before the reset does not fill the new cache.
let generation = 0

export function configureDataLoader(opts: DataLoaderOptions): void {
  options = opts
  resetData()
}

/** Forgets all loaded data. The next call loads it again, maybe from another source. */
export function resetData(): void {
  generation++
  store = null
  core = null
  metaPromise = null
  keywordsPromise = null
  pageCache.clear()
  pagePending.clear()
}

async function defaultFetchJson(path: string): Promise<unknown> {
  const res = await fetch(DATA_URL + path)
  if (!res.ok) throw new Error(`Could not load ${path} (HTTP ${res.status}). Run "npm run app-data".`)
  return await res.json()
}

function getJson<T>(path: string): Promise<T> {
  return (options.fetchJson ?? defaultFetchJson)(path) as Promise<T>
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * Reads the downloaded bundle text. Returns null when there is no text or when it is not a
 * valid bundle of format 1. Then the app uses the bundled files.
 */
export function parseBundle(text: string | null | undefined): DataBundle | null {
  if (typeof text !== 'string' || text === '') return null
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (!isObject(value)) return null
  const { meta, pages, bases, mods } = value
  if (!isObject(meta) || meta.formatVersion !== 1 || typeof meta.dataDate !== 'string') return null
  if (!Array.isArray(pages) || !isObject(bases) || !isObject(mods)) return null
  return value as unknown as DataBundle
}

/** Picks the data source: the downloaded bundle if it is valid, else the bundled files. */
export function chooseSource(bundleText: string | null | undefined): Store {
  const bundle = parseBundle(bundleText)
  return bundle ? { source: 'downloaded', bundle } : { source: 'bundled', bundle: null }
}

function getStore(): Promise<Store> {
  if (!store) {
    const get = options.getDownloadedBundle
    store = (get ? get() : Promise.resolve(null)).then(chooseSource, (e) => {
      console.error('get_downloaded_bundle failed; using the bundled data', e)
      return chooseSource(null)
    })
  }
  return store
}

/** Which data the panel uses now. */
export async function dataSource(): Promise<DataSource> {
  return (await getStore()).source
}

/** Loads pages.json and bases.json. Call it early: every item needs them. */
export function loadCore(): Promise<{ pages: PageInfo[]; bases: BaseIndex }> {
  if (!core) {
    const p = getStore().then((s) =>
      s.bundle
        ? { pages: s.bundle.pages, bases: s.bundle.bases }
        : Promise.all([getJson<PageInfo[]>('pages.json'), getJson<BaseIndex>('bases.json')]).then(([pages, bases]) => ({ pages, bases })),
    )
    core = p
    // Let a later call try again after a failure.
    p.catch(() => {
      if (core === p) core = null
    })
  }
  return core
}

/** The meta of the data in use. null when the bundled files have no meta.json. */
export function loadMeta(): Promise<DataMeta | null> {
  if (!metaPromise) {
    const p = getStore().then((s) => (s.bundle ? s.bundle.meta : getJson<DataMeta>('meta.json').catch(() => null)))
    metaPromise = p
  }
  return metaPromise
}

/**
 * Keeps only the well-formed cards ({ title: string, text: string }) of a keywords object.
 * Anything else gives an empty index.
 */
export function cleanKeywords(value: unknown): KeywordIndex {
  const out: KeywordIndex = {}
  if (!isObject(value)) return out
  for (const [id, card] of Object.entries(value)) {
    if (id === '__proto__') continue
    if (isObject(card) && typeof card.title === 'string' && typeof card.text === 'string') {
      out[id] = { title: card.title, text: card.text } satisfies KeywordCard
    }
  }
  return out
}

/** The keyword cards of the data in use. Never fails: no cards gives an empty index. */
export function loadKeywords(): Promise<KeywordIndex> {
  if (!keywordsPromise) {
    // The card ids are stable hashes, so the bundled keywords.json also fits a downloaded
    // bundle that has no (or empty) "keywords" key.
    const fromFile = (): Promise<KeywordIndex> => getJson<unknown>('keywords.json').then(cleanKeywords)
    keywordsPromise = getStore()
      .then((s) => {
        if (!s.bundle) return fromFile()
        const cards = cleanKeywords(s.bundle.keywords)
        return Object.keys(cards).length > 0 ? cards : fromFile()
      })
      .catch((e) => {
        console.warn('No keyword cards; hover text is off', e)
        return {}
      })
  }
  return keywordsPromise
}

/** Loads the mods of one poe2db page. */
export function loadPage(page: string): Promise<PageMods> {
  const cached = pageCache.get(page)
  if (cached) return Promise.resolve(cached)
  if (!/^[A-Za-z0-9_-]+$/.test(page)) return Promise.reject(new Error(`Bad page name: ${page}`))
  let pending = pagePending.get(page)
  if (!pending) {
    const gen = generation
    const p = getStore()
      .then((s) => {
        if (!s.bundle) return getJson<PageMods>(`mods/${page}.json`)
        const mods = Object.hasOwn(s.bundle.mods, page) ? s.bundle.mods[page] : undefined
        if (!mods) throw new Error(`No data for page ${page} in the downloaded data.`)
        return mods
      })
      .then((mods) => {
        if (gen === generation) pageCache.set(page, mods)
        return mods
      })
      .finally(() => {
        if (pagePending.get(page) === p) pagePending.delete(page)
      })
    pending = p
    pagePending.set(page, pending)
  }
  return pending
}

/** AppData for buildView. pageMods gives only pages that are already loaded. */
export async function appData(): Promise<AppData> {
  const { pages, bases } = await loadCore()
  return { pages, bases, pageMods: (page) => pageCache.get(page) }
}

/** The data line in the panel footer: "Data: 2026-12-13 · poe2db 1.0.0 · bundled". */
export function formatDataLine(meta: DataMeta | null, source: DataSource): string {
  const parts = [`Data: ${meta?.dataDate ?? 'unknown date'}`]
  if (meta?.poe2dbVersion) parts.push(`poe2db ${meta.poe2dbVersion}`)
  parts.push(source)
  return parts.join(' · ')
}

/** The part of the "get_data_status" answer (and the "data-updated" payload) the page uses. */
export interface DataStatusLike {
  source?: string
  meta?: { dataDate?: string; builtAt?: string } | null
}

/**
 * True if the Rust side uses other data than the page loaded. The page checks this once after
 * its "data-updated" listener is ready: an update that finished before that has no event.
 */
export function statusDiffers(status: DataStatusLike | null | undefined, source: DataSource, meta: DataMeta | null): boolean {
  if (!status || (status.source !== 'bundled' && status.source !== 'downloaded')) return false
  if (status.source !== source) return true
  const a = status.meta ?? null
  if (!a || !meta) return false
  return a.dataDate !== meta.dataDate || (a.builtAt ?? '') !== (meta.builtAt ?? '')
}
