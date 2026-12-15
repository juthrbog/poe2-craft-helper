import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dpsDetails, dpsParts, weaponDps } from '../src/dps.ts'
import { run } from '../src/cli.ts'
import { loadData } from '../src/data.ts'
import { buildView } from '../app/view.ts'
import { renderPanel } from '../app/ui.ts'

const dir = fileURLToPath(new URL('./fixtures/', import.meta.url))
const fixture = (name: string) => readFileSync(dir + name, 'utf8')
const near = (a: number | null | undefined, b: number, tol = 0.06) =>
  assert.ok(typeof a === 'number' && Math.abs(a - b) <= tol, `${a} is not near ${b}`)
const weapon = (...props: string[]) => `Item Class: Bows\nRarity: Rare\nX\nY\n--------\n${props.join('\n')}\n--------\nItem Level: 80`

// The expected numbers come from Sidekick's WeaponParsing.cs tests, not from our own code.
test('weaponDps: agrees with the Sidekick test values', () => {
  const bow = weaponDps(fixture('plain-rare-bow.txt'))!
  near(bow.physical, 279.6)
  near(bow.elemental, 68.4)

  const two = weaponDps(weapon('Physical Damage: 23-92', 'Elemental Damage: 20-31 (fire), 2-91 (lightning)', 'Attacks per Second: 1.60'))!
  near(two.physical, 92.0)
  near(two.elemental, 115.2)
  near(two.total, 207.2)

  const chaos = weaponDps(weapon('Chaos Damage: 41-69', 'Attacks per Second: 1.20'))!
  near(chaos.chaos, 66.0)
  near(chaos.total, 66.0)

  const three = weaponDps(weapon('Quality: +20% (augmented)', 'Physical Damage: 45-94 (augmented)', 'Elemental Damage: 14-21 (fire), 14-27 (cold), 1-46 (lightning)', 'Attacks per Second: 1.65 (augmented)'))!
  near(three.physical, 114.7)
  near(three.elemental, 101.5)
  near(three.total, 216.2)
})

test('weaponDps: thousands separator, CRLF, crit and reload', () => {
  const d = weaponDps(weapon('Quality: +29% (augmented)', 'Physical Damage: 414-1,043 (augmented)', 'Critical Hit Chance: 5.00%', 'Attacks per Second: 2.07 (augmented)', 'Reload Time: 0.60 (augmented)').replace(/\n/g, '\r\n'))!
  near(d.total, 728.5 * 2.07)
  assert.equal(d.critChance, 5)
  assert.equal(d.reloadTime, 0.6)
  assert.equal(d.totalAt20Quality, null, 'already above 20%')
})

test('weaponDps at 20% quality: scales physical only, from the current quality', () => {
  // 14% → 20%: only the physical part changes.
  near(weaponDps(fixture('plain-rare-bow.txt'))!.totalAt20Quality, (279.6 * 1.2) / 1.14 + 68.4)
  // No quality line means 0%.
  near(weaponDps(weapon('Physical Damage: 50-150', 'Attacks per Second: 1.00'))!.totalAt20Quality, 120)
})

test('weaponDps at 20% quality: null when quality cannot help', () => {
  const props = ['Physical Damage: 50-150', 'Attacks per Second: 1.00']
  for (const flag of ['Corrupted', 'Twice Corrupted', 'Mirrored', 'Sanctified']) {
    assert.equal(weaponDps(`${weapon(...props)}\n--------\n${flag}`)!.totalAt20Quality, null, flag)
  }
  assert.equal(weaponDps(weapon('Fire Damage: 50-150 (fire)', 'Attacks per Second: 1.00'))!.totalAt20Quality, null)
  assert.equal(weaponDps(`${weapon(...props)}\n--------\nQuality does not increase Physical Damage`)!.totalAt20Quality, null)
})

test('weaponDps: only the attack weapons of the fixtures have DPS', () => {
  const withDps = readdirSync(dir).filter((f) => f.endsWith('.txt') && weaponDps(fixture(f)) !== null)
  assert.deepEqual(withDps.sort(), ['magic-two-hand-mace.txt', 'plain-rare-bow.txt', 'rare-crossbow-corrupted-all-types.txt'])
})

test('weaponDps: mod lines are not damage properties', () => {
  const d = weaponDps(`${weapon('Physical Damage: 10-20', 'Attacks per Second: 1.00')}\n--------\nAdds 39 to 75 Cold Damage\n73% increased Physical Damage`)!
  assert.equal(d.total, 15)
})

test('dps text', () => {
  const physOnly = weaponDps(weapon('Physical Damage: 10-20', 'Attacks per Second: 1.00'))!
  assert.equal(dpsParts(physOnly), '')
  const xbow = weaponDps(fixture('rare-crossbow-corrupted-all-types.txt'))!
  assert.equal(dpsParts(xbow), 'Phys 288.2 · Ele 267.4')
  assert.equal(dpsDetails(xbow), '1.89 attacks/s · Crit 5% · Reload 0.93s (not in DPS)')
})

test('panel shows DPS for a weapon and not for a belt', () => {
  const d = loadData()
  const data = { pages: d.pages, bases: d.bases, pageMods: (p: string) => d.loadPageMods(p) }
  const html = renderPanel(buildView(fixture('plain-rare-bow.txt'), data))
  assert.match(html, /DPS 348\.0 <span class="dps-split">Phys 279\.6 · Ele 68\.4<\/span>/)
  assert.match(html, /DPS at 20% quality: ~362\.7/)
  assert.doesNotMatch(renderPanel(buildView(fixture('real-1.0-rare-belt-advanced.txt'), data)), /DPS/)
})

test('cli --json has the DPS, and null for items that do not attack', () => {
  const json = (f: string) => JSON.parse(run(['--json'], fixture(f), false).stdout)
  near(json('plain-rare-bow.txt').dps.total, 348)
  assert.equal(json('real-1.0-rare-belt-advanced.txt').dps, null)
})
