// Load the data files made by scripts/build-data.ts.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BaseIndex, PageInfo, PageMods } from './types.ts'

export const DEFAULT_DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data')

function readJson<T>(file: string): T {
  if (!fs.existsSync(file)) {
    throw new Error(`Missing data file: ${file}. Run "npm run build-data" first.`)
  }
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T
}

/** List of poe2db item-class pages (data/pages.json). */
export function loadPages(dataDir: string = DEFAULT_DATA_DIR): PageInfo[] {
  return readJson<PageInfo[]>(path.join(dataDir, 'pages.json'))
}

/** Base items keyed by lower-case name (data/bases.json). */
export function loadBases(dataDir: string = DEFAULT_DATA_DIR): BaseIndex {
  return readJson<BaseIndex>(path.join(dataDir, 'bases.json'))
}

const modsCache = new Map<string, PageMods>()

/** Mods of one page (data/mods/<Page>.json). Results are cached in memory. */
export function loadPageMods(page: string, dataDir: string = DEFAULT_DATA_DIR): PageMods {
  if (!/^[A-Za-z0-9_\-]+$/.test(page)) throw new Error(`Bad page name: ${page}`)
  const file = path.join(dataDir, 'mods', `${page}.json`)
  const cached = modsCache.get(file)
  if (cached) return cached
  const mods = readJson<PageMods>(file)
  modsCache.set(file, mods)
  return mods
}

/** Everything at once, for the CLI. */
export function loadData(dataDir: string = DEFAULT_DATA_DIR): { pages: PageInfo[]; bases: BaseIndex; loadPageMods: (page: string) => PageMods } {
  return {
    pages: loadPages(dataDir),
    bases: loadBases(dataDir),
    loadPageMods: (page: string) => loadPageMods(page, dataDir),
  }
}
