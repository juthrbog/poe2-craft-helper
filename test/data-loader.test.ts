import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  appData,
  chooseSource,
  cleanKeywords,
  configureDataLoader,
  dataSource,
  formatDataLine,
  loadCore,
  loadKeywords,
  loadMeta,
  loadPage,
  parseBundle,
  resetData,
  statusDiffers,
} from '../app/data-loader.ts'
import type { DataBundle, DataMeta, PageMods } from '../src/types.ts'

const META: DataMeta = {
  formatVersion: 1,
  builtAt: '2026-12-13T20:00:00.000Z',
  dataDate: '2026-12-13',
  poe2dbVersion: '1.0.0',
  repoeVersion: '1.0.0.2.8',
  sources: ['poe2db.tw', 'repoe-fork.github.io/poe2'],
}

const beltsMods = (tag: string): PageMods => ({ page: 'Belts', itemClass: 'Belts', tag: null, source: tag, fetchedAt: '', mods: [] })

const BUNDLE: DataBundle = {
  meta: { ...META, dataDate: '2026-12-20', poe2dbVersion: '1.0.1' },
  pages: [{ page: 'Belts', itemClass: 'Belts', tag: null, title: 'Belts' }],
  bases: { 'heavy belt': { name: 'Heavy Belt', itemClass: 'Belts', tags: ['belt'], page: 'Belts' } },
  mods: { Belts: beltsMods('downloaded') },
}

/** Fake bundled files: what fetch('data/...') would give. Records every path. */
function fakeFiles(meta: DataMeta | null = META) {
  const calls: string[] = []
  const files: Record<string, unknown> = {
    'pages.json': [{ page: 'Belts', itemClass: 'Belts', tag: null, title: 'Belts' }],
    'bases.json': {},
    'mods/Belts.json': beltsMods('bundled'),
  }
  if (meta) files['meta.json'] = meta
  const fetchJson = async (path: string) => {
    calls.push(path)
    if (!(path in files)) throw new Error(`Could not load ${path} (HTTP 404)`)
    return files[path]
  }
  return { calls, fetchJson }
}

test('formatDataLine', () => {
  assert.equal(formatDataLine(META, 'bundled'), 'Data: 2026-12-13 · poe2db 1.0.0 · bundled')
  assert.equal(formatDataLine({ ...META, poe2dbVersion: null }, 'downloaded'), 'Data: 2026-12-13 · downloaded')
  assert.equal(formatDataLine(null, 'bundled'), 'Data: unknown date · bundled')
})

test('parseBundle accepts only a valid format 1 bundle', () => {
  assert.deepEqual(parseBundle(JSON.stringify(BUNDLE)), BUNDLE)
  assert.equal(parseBundle(null), null)
  assert.equal(parseBundle(undefined), null)
  assert.equal(parseBundle(''), null)
  assert.equal(parseBundle('{not json'), null)
  assert.equal(parseBundle('[]'), null)
  assert.equal(parseBundle(JSON.stringify({ ...BUNDLE, meta: { ...BUNDLE.meta, formatVersion: 2 } })), null)
  assert.equal(parseBundle(JSON.stringify({ ...BUNDLE, pages: {} })), null)
  assert.equal(parseBundle(JSON.stringify({ ...BUNDLE, mods: null })), null)
  const { meta: _m, ...noMeta } = BUNDLE
  assert.equal(parseBundle(JSON.stringify(noMeta)), null)
})

test('chooseSource: downloaded bundle if valid, else bundled files', () => {
  assert.equal(chooseSource(JSON.stringify(BUNDLE)).source, 'downloaded')
  assert.equal(chooseSource(null).source, 'bundled')
  assert.equal(chooseSource('garbage').source, 'bundled')
})

test('loader without Tauri uses the bundled files', async () => {
  const f = fakeFiles()
  configureDataLoader({ fetchJson: f.fetchJson })
  assert.equal(await dataSource(), 'bundled')
  assert.deepEqual(await loadMeta(), META)
  assert.equal((await loadPage('Belts')).source, 'bundled')
  const data = await appData()
  assert.equal(data.pages.length, 1)
  assert.equal(data.pageMods('Belts')?.source, 'bundled')
  // Cached: a second load does not fetch again.
  await loadPage('Belts')
  await loadCore()
  assert.equal(f.calls.filter((c) => c === 'mods/Belts.json').length, 1)
  assert.equal(f.calls.filter((c) => c === 'pages.json').length, 1)
})

test('loader uses the downloaded bundle and fetches no files', async () => {
  const f = fakeFiles()
  let asked = 0
  configureDataLoader({
    fetchJson: f.fetchJson,
    getDownloadedBundle: async () => {
      asked++
      return JSON.stringify(BUNDLE)
    },
  })
  assert.equal(await dataSource(), 'downloaded')
  assert.equal((await loadMeta())?.dataDate, '2026-12-20')
  assert.equal((await loadPage('Belts')).source, 'downloaded')
  assert.deepEqual((await loadCore()).bases, BUNDLE.bases)
  await assert.rejects(loadPage('Rings'), /No data for page Rings/)
  await assert.rejects(loadPage('../x'), /Bad page name/)
  assert.deepEqual(f.calls, [])
  assert.equal(asked, 1)
})

test('loader falls back to bundled files when the bundle command fails or gives null', async () => {
  const f = fakeFiles(null)
  configureDataLoader({ fetchJson: f.fetchJson, getDownloadedBundle: async () => Promise.reject(new Error('no command')) })
  const origError = console.error
  console.error = () => {}
  try {
    assert.equal(await dataSource(), 'bundled')
  } finally {
    console.error = origError
  }
  // No meta.json in the bundled files: meta is null, not an error.
  assert.equal(await loadMeta(), null)

  configureDataLoader({ fetchJson: f.fetchJson, getDownloadedBundle: async () => null })
  assert.equal(await dataSource(), 'bundled')
  assert.equal((await loadPage('Belts')).source, 'bundled')
})

test('resetData: the next load asks for the bundle again (data-updated)', async () => {
  const f = fakeFiles()
  let bundle: string | null = null
  configureDataLoader({ fetchJson: f.fetchJson, getDownloadedBundle: async () => bundle })
  assert.equal((await loadPage('Belts')).source, 'bundled')
  assert.equal(formatDataLine(await loadMeta(), await dataSource()), 'Data: 2026-12-13 · poe2db 1.0.0 · bundled')

  bundle = JSON.stringify(BUNDLE)
  resetData()
  assert.equal((await appData()).pageMods('Belts'), undefined)
  assert.equal((await loadPage('Belts')).source, 'downloaded')
  assert.equal(formatDataLine(await loadMeta(), await dataSource()), 'Data: 2026-12-20 · poe2db 1.0.1 · downloaded')

  // "Use bundled data": back to the files.
  bundle = null
  resetData()
  assert.equal((await loadPage('Belts')).source, 'bundled')
})

test('statusDiffers: reload only when the Rust side uses other data', () => {
  // Same source and same data: no reload.
  assert.equal(statusDiffers({ source: 'bundled', meta: META }, 'bundled', META), false)
  // The Rust side downloaded an update before the page listened for "data-updated".
  assert.equal(statusDiffers({ source: 'downloaded', meta: BUNDLE.meta }, 'bundled', META), true)
  // The Rust side went back to bundled data.
  assert.equal(statusDiffers({ source: 'bundled', meta: META }, 'downloaded', BUNDLE.meta), true)
  // Same source, newer date or newer build.
  assert.equal(statusDiffers({ source: 'downloaded', meta: { ...BUNDLE.meta, dataDate: '2026-12-21' } }, 'downloaded', BUNDLE.meta), true)
  assert.equal(statusDiffers({ source: 'downloaded', meta: { ...BUNDLE.meta, builtAt: '2026-12-21T00:00:00Z' } }, 'downloaded', BUNDLE.meta), true)
  // Unknown answers never cause a reload.
  assert.equal(statusDiffers(null, 'bundled', META), false)
  assert.equal(statusDiffers({ source: 'other' }, 'bundled', META), false)
  assert.equal(statusDiffers({ source: 'bundled', meta: null }, 'bundled', null), false)
})

const CARDS = { k1: { title: 'Resistances', text: 'One.\n\nTwo.' } }

/** Runs fn with console.warn silenced (a missing keywords file logs a warning). */
async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  const orig = console.warn
  console.warn = () => {}
  try {
    return await fn()
  } finally {
    console.warn = orig
  }
}

test('cleanKeywords keeps only well-formed cards', () => {
  assert.deepEqual(cleanKeywords(CARDS), CARDS)
  assert.deepEqual(cleanKeywords({ a: { title: 'A', text: 'a', extra: 1 }, b: { title: 1, text: 'b' }, c: null, d: 'x' }), { a: { title: 'A', text: 'a' } })
  assert.deepEqual(cleanKeywords(JSON.parse('{"__proto__": {"title": "x", "text": "y"}}')), {})
  for (const bad of [null, undefined, [], 'x', 3]) assert.deepEqual(cleanKeywords(bad), {})
})

test('loadKeywords: bundled keywords.json, cached', async () => {
  const f = fakeFiles()
  configureDataLoader({
    fetchJson: async (path) => (path === 'keywords.json' ? (f.calls.push(path), CARDS) : f.fetchJson(path)),
  })
  assert.deepEqual(await loadKeywords(), CARDS)
  assert.deepEqual(await loadKeywords(), CARDS)
  assert.equal(f.calls.filter((c) => c === 'keywords.json').length, 1)
})

test('loadKeywords: a missing keywords.json gives an empty index', async () => {
  const f = fakeFiles()
  configureDataLoader({ fetchJson: f.fetchJson })
  assert.deepEqual(await quiet(() => loadKeywords()), {})
  // The rest of the data still loads.
  assert.equal((await loadPage('Belts')).source, 'bundled')
})

test('loadKeywords: from the downloaded bundle; a bundle without cards falls back to the bundled keywords.json', async () => {
  const f = fakeFiles()
  configureDataLoader({ fetchJson: f.fetchJson, getDownloadedBundle: async () => JSON.stringify({ ...BUNDLE, keywords: CARDS }) })
  assert.deepEqual(parseBundle(JSON.stringify({ ...BUNDLE, keywords: CARDS }))?.keywords, CARDS)
  assert.deepEqual(await loadKeywords(), CARDS)
  assert.deepEqual(f.calls, [], 'the cards of the bundle are used; no file is fetched')

  // No "keywords" key, an empty one or a bad one: use the bundled file (the ids are stable hashes).
  const withFile = async (path: string) => (path === 'keywords.json' ? CARDS : f.fetchJson(path))
  for (const keywords of [undefined, {}, 'bad']) {
    configureDataLoader({ fetchJson: withFile, getDownloadedBundle: async () => JSON.stringify({ ...BUNDLE, keywords }) })
    assert.deepEqual(await loadKeywords(), CARDS, `keywords: ${JSON.stringify(keywords)}`)
  }

  // No cards in the bundle and no bundled file: an empty index, no error.
  configureDataLoader({ fetchJson: f.fetchJson, getDownloadedBundle: async () => JSON.stringify(BUNDLE) })
  assert.deepEqual(await quiet(() => loadKeywords()), {})
})
