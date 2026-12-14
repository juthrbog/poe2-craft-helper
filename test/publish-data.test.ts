import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { buildAppData, buildBundle } from '../scripts/build-app-data.ts'
import { buildDataRelease, bundledPageCount, checkBundle, releaseNotes, uploadCommands } from '../scripts/publish-data.ts'
import { parseBundle } from '../app/data-loader.ts'
import type { DataMeta, ModEntry, PageMods } from '../src/types.ts'

const META: DataMeta = {
  formatVersion: 1,
  builtAt: '2026-12-13T20:00:00.000Z',
  dataDate: '2026-12-13',
  poe2dbVersion: '1.0.0',
  repoeVersion: '1.0.0.2.8',
  sources: ['poe2db.tw', 'repoe-fork.github.io/poe2'],
}

const MOD: ModEntry = {
  name: 'Hale', type: 'prefix', pool: 'normal', family: 'IncreasedLife', level: 1, tier: 1, text: '+(10-19) to maximum Life',
  ranges: [[10, 19]], weight: 1000, spawnTags: ['belt', 'default'], craftTags: ['life'], spawnWeights: [['belt', 1000], ['default', 0], ['ring', 5]],
}

/** A small data/ folder like the one build-data.ts writes. */
function makeSrc(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poe2ch-src-'))
  fs.mkdirSync(path.join(dir, 'mods'))
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(META))
  fs.writeFileSync(path.join(dir, 'pages.json'), JSON.stringify([{ page: 'Belts', itemClass: 'Belts', tag: null, title: 'Belts' }]))
  fs.writeFileSync(path.join(dir, 'bases.json'), JSON.stringify({ 'heavy belt': { name: 'Heavy Belt', itemClass: 'Belts', tags: ['belt'], page: 'Belts' } }))
  const page: PageMods = { page: 'Belts', itemClass: 'Belts', tag: null, source: 'https://poe2db.tw/us/Belts', fetchedAt: '2026-12-13T00:00:00Z', mods: [MOD] }
  fs.writeFileSync(path.join(dir, 'mods', 'Belts.json'), JSON.stringify(page))
  return dir
}

test('buildAppData copies meta.json', () => {
  const src = makeSrc()
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'poe2ch-out-'))
  try {
    const r = buildAppData(src, out)
    assert.equal(r.files, 4)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, 'meta.json'), 'utf8')), META)
  } finally {
    fs.rmSync(src, { recursive: true, force: true })
    fs.rmSync(out, { recursive: true, force: true })
  }
})

test('buildBundle uses the slim shapes of the app files', () => {
  const src = makeSrc()
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'poe2ch-out-'))
  try {
    buildAppData(src, out)
    const bundle = buildBundle(src)
    assert.deepEqual(bundle.meta, META)
    assert.deepEqual(bundle.pages, JSON.parse(fs.readFileSync(path.join(out, 'pages.json'), 'utf8')))
    assert.deepEqual(bundle.bases, JSON.parse(fs.readFileSync(path.join(out, 'bases.json'), 'utf8')))
    assert.deepEqual(Object.keys(bundle.mods), ['Belts'])
    assert.deepEqual(bundle.mods.Belts, JSON.parse(fs.readFileSync(path.join(out, 'mods', 'Belts.json'), 'utf8')))
    const mod = bundle.mods.Belts.mods[0] as Partial<ModEntry>
    assert.equal(mod.spawnTags, undefined)
    assert.deepEqual(mod.spawnWeights, [['belt', 1000], ['default', 0]])
  } finally {
    fs.rmSync(src, { recursive: true, force: true })
    fs.rmSync(out, { recursive: true, force: true })
  }
})

test('buildDataRelease writes the gzip bundle and a manifest with size and sha256', () => {
  const src = makeSrc()
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'poe2ch-dist-'))
  try {
    const m = buildDataRelease(src, out)
    const gz = fs.readFileSync(path.join(out, 'poe2-data.json.gz'))
    const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'))
    assert.deepEqual(manifest, m)
    assert.deepEqual(manifest, {
      formatVersion: 1,
      dataDate: '2026-12-13',
      poe2dbVersion: '1.0.0',
      repoeVersion: '1.0.0.2.8',
      builtAt: '2026-12-13T20:00:00.000Z',
      size: gz.length,
      sha256: crypto.createHash('sha256').update(gz).digest('hex'),
      file: 'poe2-data.json.gz',
      minAppVersion: '0.2.0',
    })
    const text = zlib.gunzipSync(gz).toString('utf8')
    assert.deepEqual(JSON.parse(text), buildBundle(src))
    // The panel accepts it as a downloaded bundle.
    assert.ok(parseBundle(text))
  } finally {
    fs.rmSync(src, { recursive: true, force: true })
    fs.rmSync(out, { recursive: true, force: true })
  }
})

test('buildDataRelease fails without meta.json', () => {
  const src = makeSrc()
  fs.rmSync(path.join(src, 'meta.json'))
  try {
    assert.throws(() => buildDataRelease(src, path.join(src, 'dist')), /Missing data file/)
  } finally {
    fs.rmSync(src, { recursive: true, force: true })
  }
})

test('releaseNotes credit poe2db and say non-commercial', () => {
  const notes = releaseNotes({ formatVersion: 1, dataDate: '2026-12-13', poe2dbVersion: '1.0.0', repoeVersion: null, builtAt: '', size: 1, sha256: '', file: 'x', minAppVersion: '0.2.0' })
  assert.match(notes, /poe2db\.tw/)
  assert.match(notes, /non-commercial/)
  assert.match(notes, /2026-12-13/)
})

test('checkBundle accepts good data and finds missing pages and mods', () => {
  const src = makeSrc()
  try {
    const bundle = buildBundle(src)
    assert.deepEqual(checkBundle(bundle, 1), [])
    assert.deepEqual(checkBundle(bundle, null), [])
    // Fewer pages than the data in the app: a build where poe2db pages failed.
    assert.match(checkBundle(bundle, 2).join('\n'), /only 1 pages/)
    // A page without a mods file, and a page with no mods.
    const noMods = { ...bundle, mods: {} }
    assert.match(checkBundle(noMods).join('\n'), /Belts has no mods file/)
    const emptyMods = { ...bundle, mods: { Belts: { ...bundle.mods.Belts, mods: [] } } }
    assert.match(checkBundle(emptyMods).join('\n'), /Belts has no mods/)
    // No pages, and bases that point to a lost page.
    const noPages = { ...bundle, pages: [] }
    const text = checkBundle(noPages).join('\n')
    assert.match(text, /no pages/)
    assert.match(text, /1 bases point to a page/)
  } finally {
    fs.rmSync(src, { recursive: true, force: true })
  }
})

test('bundledPageCount reads the app data page count', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poe2ch-app-'))
  try {
    assert.equal(bundledPageCount(dir), null)
    fs.writeFileSync(path.join(dir, 'pages.json'), JSON.stringify([{ page: 'A' }, { page: 'B' }]))
    assert.equal(bundledPageCount(dir), 2)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('uploadCommands: never Latest, notes on every upload, .gz before the manifest', () => {
  const m = { formatVersion: 1, dataDate: '2026-12-20', poe2dbVersion: '1.0.1', repoeVersion: null, builtAt: '', size: 1, sha256: '', file: 'poe2-data.json.gz', minAppVersion: '0.2.0' }
  const create = uploadCommands(m, false, 'D')
  assert.deepEqual(create[0].slice(0, 2), ['release', 'create'])
  const edit = uploadCommands(m, true, 'D')
  assert.deepEqual(edit[0].slice(0, 2), ['release', 'edit'])
  for (const cmds of [create, edit]) {
    assert.ok(cmds[0].includes('--latest=false'))
    const notes = cmds[0][cmds[0].indexOf('--notes') + 1]
    assert.match(notes, /2026-12-20/)
    assert.equal(cmds.length, 3)
    assert.deepEqual(cmds[1].slice(0, 4), ['release', 'upload', 'data', path.join('D', 'poe2-data.json.gz')])
    assert.deepEqual(cmds[2].slice(0, 4), ['release', 'upload', 'data', path.join('D', 'manifest.json')])
    assert.ok(cmds[1].includes('--clobber') && cmds[2].includes('--clobber'))
  }
})
