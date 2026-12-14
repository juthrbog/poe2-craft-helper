// Copy the data files into the overlay app, in a smaller form.
//
// Usage: node scripts/build-app-data.ts
//
// Reads data/pages.json, data/bases.json, data/meta.json and data/mods/*.json (made by build-data.ts).
// Writes minified copies to app/public/data/. Vite serves that folder and copies it into
// the app build. The script removes the fields that src/lookup.ts never reads:
// - page files: "source" and "fetchedAt"
// - mods: "spawnTags" and "craftTags"
// - spawn weights after the "default" entry (every base has the "default" tag, so the
//   lookup never reads past it)
// meta.json is copied as it is. buildBundle() gives the same data as one object, for
// scripts/publish-data.ts.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BaseIndex, DataBundle, DataMeta, ModEntry, PageInfo, PageMods } from '../src/types.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const SRC_DIR = path.join(ROOT, 'data')
export const OUT_DIR = path.join(ROOT, 'app', 'public', 'data')

export function slimMod(m: ModEntry): ModEntry {
  const out: Record<string, unknown> = {
    name: m.name,
    type: m.type,
    pool: m.pool,
    family: m.family,
    level: m.level,
    tier: m.tier,
    text: m.text,
    ranges: m.ranges,
    weight: m.weight,
  }
  if (m.spawnWeights) {
    const cut = m.spawnWeights.findIndex(([tag]) => tag === 'default')
    out.spawnWeights = cut === -1 ? m.spawnWeights : m.spawnWeights.slice(0, cut + 1)
  }
  // spawnTags and craftTags are left out on purpose. lookup.ts does not read them.
  return out as unknown as ModEntry
}

export function slimPageMods(p: PageMods): PageMods {
  const out: Record<string, unknown> = { page: p.page, itemClass: p.itemClass, tag: p.tag, mods: p.mods.map(slimMod) }
  return out as unknown as PageMods
}

function readJson<T>(file: string): T {
  if (!fs.existsSync(file)) throw new Error(`Missing data file: ${file}. Run "npm run build-data" first.`)
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T
}

function writeJson(file: string, value: unknown): number {
  const text = JSON.stringify(value)
  fs.writeFileSync(file, text)
  return Buffer.byteLength(text)
}

function readMeta(srcDir: string): DataMeta {
  const meta = readJson<DataMeta>(path.join(srcDir, 'meta.json'))
  if (meta.formatVersion !== 1 || typeof meta.dataDate !== 'string') throw new Error('data/meta.json is not valid. Run "npm run build-data" again.')
  return meta
}

function modFiles(srcDir: string): string[] {
  return fs.readdirSync(path.join(srcDir, 'mods')).filter((f) => f.endsWith('.json')).sort()
}

export function buildAppData(srcDir: string = SRC_DIR, outDir: string = OUT_DIR): { files: number; bytes: number } {
  const pages = readJson<PageInfo[]>(path.join(srcDir, 'pages.json'))
  const bases = readJson<BaseIndex>(path.join(srcDir, 'bases.json'))
  const meta = readMeta(srcDir)

  // Start from an empty folder so that files of removed pages do not stay.
  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(path.join(outDir, 'mods'), { recursive: true })

  let files = 0
  let bytes = 0
  bytes += writeJson(path.join(outDir, 'pages.json'), pages)
  bytes += writeJson(path.join(outDir, 'bases.json'), bases)
  bytes += writeJson(path.join(outDir, 'meta.json'), meta)
  files += 3
  for (const f of modFiles(srcDir)) {
    const page = readJson<PageMods>(path.join(srcDir, 'mods', f))
    bytes += writeJson(path.join(outDir, 'mods', f), slimPageMods(page))
    files++
  }
  return { files, bytes }
}

/** All data in one object: { meta, pages, bases, mods: { <Page>: PageMods } }, in the slim shapes. */
export function buildBundle(srcDir: string = SRC_DIR): DataBundle {
  const meta = readMeta(srcDir)
  const pages = readJson<PageInfo[]>(path.join(srcDir, 'pages.json'))
  const bases = readJson<BaseIndex>(path.join(srcDir, 'bases.json'))
  const mods: Record<string, PageMods> = {}
  for (const f of modFiles(srcDir)) {
    const page = slimPageMods(readJson<PageMods>(path.join(srcDir, 'mods', f)))
    mods[f.slice(0, -'.json'.length)] = page
  }
  return { meta, pages, bases, mods }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const { files, bytes } = buildAppData()
  console.log(`Wrote ${files} files (${(bytes / 1024 / 1024).toFixed(2)} MB) to ${path.relative(ROOT, OUT_DIR)}`)
}
