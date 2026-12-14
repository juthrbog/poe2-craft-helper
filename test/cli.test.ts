import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseArgs, run } from '../src/cli.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const fixturesDir = fileURLToPath(new URL('./fixtures/', import.meta.url))
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))

function runCli(args: string[], input?: string) {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd: root, input: input ?? '', encoding: 'utf8' })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}

test('parseArgs reads flags and the file', () => {
  const o = parseArgs(['item.txt', '--json', '--all', '--pool', 'essence'])
  assert.equal(o.file, 'item.txt')
  assert.equal(o.json, true)
  assert.equal(o.all, true)
  assert.equal(o.pool, 'essence')
  assert.equal(parseArgs(['--pool=desecrated']).pool, 'desecrated')
  assert.throws(() => parseArgs(['--pool']))
  assert.throws(() => parseArgs(['--nope']))
})

test('every fixture runs and prints both sections and the notes', () => {
  for (const f of readdirSync(fixturesDir).filter((f) => f.endsWith('.txt'))) {
    const r = runCli([fixturesDir + f])
    assert.equal(r.code, 0, `${f}: ${r.stderr}`)
    assert.match(r.stdout, /PREFIXES \(\d+\)/, f)
    assert.match(r.stdout, /SUFFIXES \(\d+\)/, f)
    assert.match(r.stdout, /Open slots:/, f)
    assert.match(r.stdout, /community estimates from poe2db\.tw/, f)
    assert.match(r.stdout, /Not affiliated with or endorsed by Grinding Gear Games/, f)
    assert.doesNotMatch(r.stdout, /\x1b\[/, `${f}: no colors when stdout is not a TTY`)
  }
})

test('text output for the rare body armour', () => {
  const r = runCli([fixturesDir + 'rare-body-armour-str.txt'])
  const lines = r.stdout.split('\n')
  assert.match(lines[0], /^Soldier Cuirass \| Body Armours \| Rare \| item level 80 \| poe2db page Body_Armours_str$/)
  const prime = lines.find((l) => l.includes('Prime'))!
  assert.match(prime, /^ {2}T1 +Prime +ilvl 80 +\+\(225-250\) to maximum Life +~w1000 +\(\+12 lower\)$/)
  const titan = lines.find((l) => l.includes('of the Titan'))!
  assert.match(titan, /^\* T1 .*\[on item: of the Titan T1\]$/)
  assert.match(r.stdout, /Open slots: 0 prefix, 0 suffix/)
  assert.match(r.stdout, /Other pools at this item level: .*desecrated 0P\/10S/)
})

test('reads the item text from stdin', () => {
  const text = readFileSync(fixturesDir + 'magic-two-hand-mace.txt', 'utf8')
  const r = runCli([], text)
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /^Temple Maul \| Two Hand Maces \| Magic \| item level 32/)
})

test('--json prints the parsed item and the result', () => {
  const r = runCli([fixturesDir + 'rare-body-armour-str.txt', '--json'])
  assert.equal(r.code, 0)
  const j = JSON.parse(r.stdout)
  assert.equal(j.page.page, 'Body_Armours_str')
  assert.equal(j.base.name, 'Soldier Cuirass')
  assert.equal(j.pool, 'normal')
  assert.equal(j.item.raw, undefined)
  assert.equal(j.result.itemLevel, 80)
  assert.ok(j.result.prefixes.length > 0)
})

test('--all shows every tier under a family line', () => {
  const short = runCli([fixturesDir + 'rare-body-armour-str.txt'])
  const all = runCli([fixturesDir + 'rare-body-armour-str.txt', '--all'])
  assert.ok(all.stdout.split('\n').length > short.stdout.split('\n').length + 50)
  assert.match(all.stdout, /^ {2}IncreasedLife$/m)
  assert.match(all.stdout, /Hale/)
})

test('--pool shows another pool; an unknown pool is an error', () => {
  const r = runCli([fixturesDir + 'rare-amulet-desecrated-fractured.txt', '--pool', 'desecrated'])
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /Pool: desecrated/)
  assert.match(r.stdout, /of Amanamu/)
  const bad = runCli([fixturesDir + 'rare-amulet-desecrated-fractured.txt', '--pool', 'nope'])
  assert.equal(bad.code, 2)
  assert.match(bad.stderr, /Unknown pool "nope".*Pools: normal/)
})

test('errors: junk text, base without data, help', () => {
  const junk = run([], 'hello world', false)
  assert.equal(junk.code, 2)
  assert.match(junk.stderr, /does not look like Path of Exile 2 item text/)

  const crest = run([], 'Item Class: Crest Shields\nRarity: Rare\nGrim Guard\nBlacksteel Crest Shield\n--------\nItem Level: 80\n', false)
  assert.equal(crest.code, 1)
  assert.match(crest.stderr, /poe2db has no modifier data/)

  const help = run(['--help'], null, false)
  assert.equal(help.code, 0)
  assert.match(help.stdout, /Usage:/)
})

test('colors only when asked', () => {
  const text = readFileSync(fixturesDir + 'rare-wand.txt', 'utf8')
  assert.match(run([], text, true).stdout, /\x1b\[1m/)
  assert.doesNotMatch(run([], text, false).stdout, /\x1b\[/)
})

test('CLI lists mods on the item that are not in the data', () => {
  const r = runCli([fixturesDir + 'rare-wand.txt'])
  assert.equal(r.code, 0)
  assert.match(r.stdout, /On item, not shown in the list above/)
  assert.match(r.stdout, /Malignant.*not in current data/)
})

test('CLI explains why a str/dex/int helmet has no data', () => {
  const r = runCli([], 'Item Class: Helmets\nRarity: Normal\nGrand Visage\n--------\nItem Level: 80\n')
  assert.equal(r.code, 1)
  assert.match(r.stderr, /str\/dex\/int hybrid/)
})

test('real 1.0 client copy: advanced and plain text give the same tiers as the game', () => {
  const advanced = readFileSync(fixturesDir + 'real-1.0-rare-belt-advanced.txt', 'utf8')
  // Plain copy = the same item without the { ... } headers. The game marks implicit lines with ' (implicit)'.
  let implicit = false
  const plain = advanced.split(/\r?\n/).flatMap((l) => {
    if (l.startsWith('{')) { implicit = l.startsWith('{ Implicit'); return [] }
    if (l.startsWith('--------')) implicit = false
    return [implicit ? `${l} (implicit)` : l]
  }).join('\n')
  const expected = [
    ['IncreasedPhysicalDamageReductionRating', 'Studded', 9],
    ['BeltCharmChargesUsed', 'of Frugality', 5],
    ['ColdResistance', 'of the Yeti', 5],
    ['LightningResistance', 'of the Tempest', 4],
  ]
  for (const input of [advanced, plain]) {
    const r = runCli(['--json'], input)
    assert.equal(r.code, 0, r.stderr)
    const res = JSON.parse(r.stdout).result
    assert.equal(res.page, 'Belts')
    assert.equal(res.itemLevel, 51)
    const onItem = [...res.prefixes, ...res.suffixes].filter((g: any) => g.onItem)
      .map((g: any) => [g.family, g.onItem.name, g.onItem.tier])
    assert.deepEqual(onItem, expected)
    assert.equal(res.openPrefixes, 2)
    assert.equal(res.openSuffixes, 0)
  }
})
