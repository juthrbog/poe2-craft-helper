// Weapon DPS from the property lines of the copied item text.
// The game text already includes quality, runes and local mods, so DPS = average hit × attacks per second.
// This is the DPS of the weapon only: no skills, passives, critical hits or reload time.

export type DamageType = 'physical' | 'elemental' | 'chaos'

export interface WeaponDps {
  physical: number
  elemental: number
  chaos: number
  total: number
  attacksPerSecond: number
  /** Percent, or null when the text has no such line. */
  critChance: number | null
  /** Seconds. Crossbows only. */
  reloadTime: number | null
  quality: number
  /** Total DPS at 20% quality. null when quality cannot raise the DPS of this item. */
  totalAt20Quality: number | null
}

export const TARGET_QUALITY = 20

const DAMAGE_LINE = /^(Physical|Elemental|Fire|Cold|Lightning|Chaos) Damage:\s*(.+)$/
// "14-21", "414-1,043". The game uses a hyphen; accept dashes too.
const RANGE = /(\d[\d,]*)\s*[-–—]\s*(\d[\d,]*)/g

const toNumber = (s: string) => Number(s.replace(/,/g, ''))

function damageType(word: string): DamageType {
  if (word === 'Physical') return 'physical'
  return word === 'Chaos' ? 'chaos' : 'elemental'
}

/** Returns null when the item is not a weapon that attacks (no damage or no attack speed line). */
export function weaponDps(itemText: string): WeaponDps | null {
  const hit: Record<DamageType, number> = { physical: 0, elemental: 0, chaos: 0 }
  let aps = 0
  let critChance: number | null = null
  let reloadTime: number | null = null
  let quality = 0
  let canAddQuality = true

  for (const raw of itemText.split(/\r\n?|\n/)) {
    const line = raw.trim()
    const dmg = DAMAGE_LINE.exec(line)
    if (dmg) {
      // One line can hold more than one range: "14-21 (fire), 14-27 (cold)".
      for (const r of dmg[2].matchAll(RANGE)) hit[damageType(dmg[1])] += (toNumber(r[1]) + toNumber(r[2])) / 2
      continue
    }
    const prop = /^(Attacks per Second|Critical Hit Chance|Reload Time|Quality):\s*\+?(\d+(?:\.\d+)?)/.exec(line)
    if (prop) {
      const value = Number(prop[2])
      if (prop[1] === 'Attacks per Second') aps = value
      else if (prop[1] === 'Critical Hit Chance') critChance = value
      else if (prop[1] === 'Reload Time') reloadTime = value
      else quality = value
      continue
    }
    // The player cannot add quality to these items.
    if (/^(Twice Corrupted|Corrupted|Mirrored|Unmodifiable|Sanctified)$/.test(line)) canAddQuality = false
    // A mod can make quality do something other than raise physical damage.
    if (/^Quality does not increase/i.test(line)) canAddQuality = false
  }

  const perHit = hit.physical + hit.elemental + hit.chaos
  if (aps <= 0 || perHit <= 0) return null

  // Weapon quality multiplies physical damage only: (base + added) × (1 + increased) × (1 + quality).
  const raisesDps = canAddQuality && quality < TARGET_QUALITY && hit.physical > 0
  const physicalAt20 = (hit.physical * (100 + TARGET_QUALITY)) / (100 + quality)
  return {
    physical: hit.physical * aps,
    elemental: hit.elemental * aps,
    chaos: hit.chaos * aps,
    total: perHit * aps,
    attacksPerSecond: aps,
    critChance,
    reloadTime,
    quality,
    totalAt20Quality: raisesDps ? (physicalAt20 + hit.elemental + hit.chaos) * aps : null,
  }
}

/** "Phys 279.6 · Ele 68.4". Empty when there is only one damage type and it is physical. */
export function dpsParts(d: WeaponDps): string {
  const parts = [
    d.physical > 0 ? `Phys ${d.physical.toFixed(1)}` : '',
    d.elemental > 0 ? `Ele ${d.elemental.toFixed(1)}` : '',
    d.chaos > 0 ? `Chaos ${d.chaos.toFixed(1)}` : '',
  ].filter((p) => p !== '')
  return parts.length === 1 && d.physical > 0 ? '' : parts.join(' · ')
}

/** "DPS at 20% quality: 362.7 · Crit 5% · Reload 0.93s". */
export function dpsDetails(d: WeaponDps): string {
  return [
    d.totalAt20Quality === null ? '' : `DPS at ${TARGET_QUALITY}% quality: ~${d.totalAt20Quality.toFixed(1)}`,
    `${d.attacksPerSecond.toFixed(2)} attacks/s`,
    d.critChance === null ? '' : `Crit ${d.critChance}%`,
    d.reloadTime === null ? '' : `Reload ${d.reloadTime.toFixed(2)}s (not in DPS)`,
  ]
    .filter((p) => p !== '')
    .join(' · ')
}
