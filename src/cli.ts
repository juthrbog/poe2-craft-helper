// Command line tool: show the prefixes and suffixes an item can roll.
//
//   node src/cli.ts [file] [--json] [--all] [--pool <name>]
//
// Item text comes from the file, or from stdin when piped, or else from the Windows clipboard.

import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseItem } from './parse-item.ts'
import { loadData, DEFAULT_DATA_DIR } from './data.ts'
import { findBase, resolvePage, possibleMods, possibleModsFromPool, noDataReason } from './lookup.ts'
import { dpsDetails, dpsParts, weaponDps } from './dps.ts'
import type { FamilyGroup, PageInfo, ParsedItem, PossibleModsResult } from './types.ts'

export interface CliOptions {
  file: string | null
  json: boolean
  all: boolean
  pool: string
  help: boolean
  dataDir: string
}

export const USAGE = `Usage: node src/cli.ts [file] [--json] [--all] [--pool <name>]

Reads Path of Exile 2 item text (hover an item in game, press Ctrl+C) and lists
the prefixes and suffixes the item can roll at its item level.

Input:  a file, or text piped to stdin, or (on Windows) the clipboard.
  --json         print machine-readable JSON
  --all          show every tier, not only the best tier
  --pool <name>  show another mod pool, e.g. desecrated, essence, perfect_essence
  --data <dir>   data folder (default: ./data)
  --help         show this help`

export function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = { file: null, json: false, all: false, pool: 'normal', help: false, dataDir: DEFAULT_DATA_DIR }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') opts.json = true
    else if (a === '--all') opts.all = true
    else if (a === '--help' || a === '-h') opts.help = true
    else if (a === '--pool' || a === '--data') {
      const v = argv[++i]
      if (!v) throw new Error(`${a} needs a value`)
      if (a === '--pool') opts.pool = v
      else opts.dataDir = v
    } else if (a.startsWith('--pool=')) opts.pool = a.slice('--pool='.length)
    else if (a.startsWith('--data=')) opts.dataDir = a.slice('--data='.length)
    else if (a.startsWith('-')) throw new Error(`Unknown option: ${a}`)
    else if (opts.file === null) opts.file = a
    else throw new Error(`Too many arguments: ${a}`)
  }
  return opts
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

export interface Colors {
  bold: (s: string) => string
  dim: (s: string) => string
  green: (s: string) => string
  yellow: (s: string) => string
  cyan: (s: string) => string
}

export function makeColors(enabled: boolean): Colors {
  const wrap = (code: string) => (s: string) => (enabled ? `\x1b[${code}m${s}\x1b[0m` : s)
  return { bold: wrap('1'), dim: wrap('2'), green: wrap('32'), yellow: wrap('33'), cyan: wrap('36') }
}

function oneLine(text: string): string {
  return text.split('\n').join(' / ')
}

function weightText(w: number | null): string {
  return w === null ? '' : `~w${w}`
}

function groupLines(g: FamilyGroup, all: boolean, c: Colors): string[] {
  const best = g.tiers[0]
  const mark = g.onItem ? c.green('*') : ' '
  const head = (t: typeof best, lead: string) =>
    `${lead} ${c.bold(`T${t.tier}`.padEnd(3))} ${t.name.padEnd(22)} ${c.dim(`ilvl ${String(t.level).padStart(2)}`)}  ${oneLine(t.text)}${t.weight === null ? '' : '  ' + c.dim(weightText(t.weight))}`
  const onItem = g.onItem
    ? c.green(`  [on item: ${g.onItem.name}${g.onItem.tier === null ? '' : ` T${g.onItem.tier}`}]`)
    : ''
  if (!all) {
    const lower = g.tiers.length - 1
    return [`${head(best, mark)}${lower > 0 ? c.dim(`  (+${lower} lower)`) : ''}${onItem}`]
  }
  const lines = [`${mark} ${c.cyan(g.family)}${onItem}`]
  for (const t of g.tiers) lines.push(head(t, '   '))
  return lines
}

export function renderText(
  item: ParsedItem,
  page: PageInfo,
  res: PossibleModsResult,
  opts: { all: boolean; pool: string; baseName: string | null },
  c: Colors,
): string {
  const out: string[] = []
  const base = opts.baseName ?? item.baseType ?? item.name ?? '(unknown base)'
  out.push(c.bold(base) + c.dim(` | ${item.itemClass ?? '?'} | ${item.rarity ?? '?'} | item level ${item.itemLevel ?? '?'} | poe2db page ${page.page}`))
  if (item.name && item.name !== base) out.push(c.dim(item.name))
  const dps = weaponDps(item.raw)
  if (dps) {
    const split = dpsParts(dps)
    out.push(`${c.bold(`Weapon DPS ${dps.total.toFixed(1)}`)}${split ? ` (${split})` : ''} | ${dpsDetails(dps)}`)
  }
  if (opts.pool !== 'normal') out.push(c.yellow(`Pool: ${opts.pool}`))
  if (item.itemLevel === null) out.push(c.yellow('Item level not found: showing mods of every level.'))
  if (item.unidentified) out.push(c.yellow('Unidentified: the mods on the item are hidden.'))
  if (item.corrupted) out.push(c.yellow('Corrupted: most currency cannot change this item.'))
  if (item.rarity === 'Unique') out.push(c.yellow('Unique item: it does not roll these mods. The list is for the base type.'))

  const section = (title: string, groups: FamilyGroup[]) => {
    out.push('')
    out.push(c.bold(`${title} (${groups.length})`))
    if (groups.length === 0) out.push(c.dim('  none at this item level'))
    for (const g of groups) out.push(...groupLines(g, opts.all, c))
  }
  section('PREFIXES', res.prefixes)
  section('SUFFIXES', res.suffixes)

  out.push('')
  const slot = (n: number | null) => (n === null ? '?' : String(n))
  const plain = !item.mods.some((m) => m.name !== null)
  const est = plain && item.mods.length > 0 && res.openPrefixes !== null ? ' (estimate: plain text has no mod headers)' : ''
  out.push(`Open slots: ${slot(res.openPrefixes)} prefix, ${slot(res.openSuffixes)} suffix${est}`)
  const unmatched = res.unmatched ?? []
  if (unmatched.length > 0) {
    const advanced = item.mods.some((m) => m.source === 'prefix' || m.source === 'suffix')
    out.push(c.yellow(advanced
      ? 'On item, not shown in the list above. These still use a slot:'
      : `${unmatched.length} mod line(s) not recognised. The slot count may be wrong:`))
    for (const u of unmatched) out.push(c.yellow(`  - ${u}`))
  }
  const pools = Object.entries(res.otherPools)
    .filter(([name]) => name !== opts.pool)
    .map(([name, n]) => `${name} ${n.prefixes}P/${n.suffixes}S`)
  if (pools.length > 0) out.push(`Other pools at this item level: ${pools.join(', ')}  (use --pool <name>)`)
  out.push(c.dim('* = family already on the item. ~w = weight.'))
  out.push(c.dim('Weights are community estimates from poe2db.tw. Not affiliated with or endorsed by Grinding Gear Games.'))
  return out.join('\n')
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

function readStdin(): string {
  try {
    return fs.readFileSync(0, 'utf8')
  } catch {
    return ''
  }
}

function readClipboard(): string {
  if (process.platform !== 'win32') {
    throw new Error('No input. Give a file or pipe the item text to stdin.')
  }
  return execFileSync('powershell', ['-NoProfile', '-Command', '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-Clipboard -Raw'], { encoding: 'utf8' })
}

export function readInput(file: string | null): string {
  if (file) return fs.readFileSync(file, 'utf8')
  if (!process.stdin.isTTY) {
    const text = readStdin()
    if (text.trim() !== '') return text
  }
  return readClipboard()
}

// noDataReason moved to lookup.ts so the overlay app can use it. Re-exported here for old callers.
export { noDataReason }

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export function run(argv: string[], input: string | null, color: boolean): { code: number; stdout: string; stderr: string } {
  let opts: CliOptions
  try {
    opts = parseArgs(argv)
  } catch (e) {
    return { code: 2, stdout: '', stderr: `${(e as Error).message}\n\n${USAGE}\n` }
  }
  if (opts.help) return { code: 0, stdout: USAGE + '\n', stderr: '' }

  let text: string
  try {
    text = input ?? readInput(opts.file)
  } catch (e) {
    return { code: 2, stdout: '', stderr: `Could not read item text: ${(e as Error).message}\n` }
  }

  const item = parseItem(text)
  if (!item.itemClass && !item.rarity) {
    return { code: 2, stdout: '', stderr: 'This does not look like Path of Exile 2 item text. Hover an item in game and press Ctrl+C.\n' }
  }

  const data = loadData(opts.dataDir)
  const base = findBase(item, data.bases)
  const page = resolvePage(item, data.bases, data.pages)
  if (!page) {
    const what = base ? `${base.name} (${base.itemClass})` : (item.baseType ?? item.name ?? item.itemClass ?? 'this item')
    const why = base && base.page === null ? noDataReason(base) : 'no matching poe2db page was found.'
    if (opts.json) {
      const { raw: _raw, ...itemOut } = item
      return { code: 1, stdout: JSON.stringify({ item: itemOut, base, page: null, error: why }, null, 2) + '\n', stderr: '' }
    }
    return { code: 1, stdout: '', stderr: `No mod data for ${what}: ${why}\n` }
  }

  const mods = data.loadPageMods(page.page)
  const pools = [...new Set(mods.mods.map((m) => m.pool))]
  if (!pools.includes(opts.pool)) {
    return { code: 2, stdout: '', stderr: `Unknown pool "${opts.pool}" for ${page.page}. Pools: ${pools.join(', ')}\n` }
  }
  // Base tags drop mods the base cannot roll (shield pages hold every attribute mix, for example).
  const baseTags = base && base.page === page.page ? base.tags : null
  const res = opts.pool === 'normal' ? possibleMods(mods, item, baseTags) : possibleModsFromPool(mods, item, opts.pool, baseTags)

  if (opts.json) {
    const { raw: _raw, ...itemOut } = item
    return { code: 0, stdout: JSON.stringify({ item: itemOut, dps: weaponDps(item.raw), base, page, pool: opts.pool, result: res }, null, 2) + '\n', stderr: '' }
  }
  const c = makeColors(color)
  return { code: 0, stdout: renderText(item, page, res, { all: opts.all, pool: opts.pool, baseName: base?.name ?? null }, c) + '\n', stderr: '' }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const color = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR
  let result: { code: number; stdout: string; stderr: string }
  try {
    result = run(process.argv.slice(2), null, color)
  } catch (e) {
    result = { code: 1, stdout: '', stderr: `${(e as Error).message}\n` }
  }
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  process.exitCode = result.code
}
