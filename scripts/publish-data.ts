// Make the data update files for the app, and optionally upload them to GitHub.
//
// Usage: node scripts/publish-data.ts [--upload] [--force]
//
// Reads data/ (made by "npm run build-data") and writes two files to dist-data/:
// - poe2-data.json.gz: one JSON object { meta, pages, bases, mods: { <Page>: PageMods }, keywords },
//   compressed with gzip. The parts have the same slim shapes as app/public/data/.
// - manifest.json: what the app reads first. It has the data date, the versions, the size and
//   the SHA-256 hash of the .gz file. The app downloads the .gz file only when the date is newer,
//   and uses it only when the hash matches.
//
// With --upload, the script puts both files on the GitHub release with the tag "data" of
// juthrbog/poe2-craft-helper (it makes the release if it does not exist). Old files with the same
// names are replaced. You need the GitHub CLI (gh), logged in with write access to the repo.
//
// Before the upload, the script checks the data (see checkBundle). Every app downloads new data
// automatically, so a bundle with missing pages must not go out. --force uploads it anyway.

import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { buildBundle, OUT_DIR, SRC_DIR } from './build-app-data.ts'
import type { DataBundle, PageInfo } from '../src/types.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const DIST_DIR = path.join(ROOT, 'dist-data')
export const BUNDLE_FILE = 'poe2-data.json.gz'
export const MANIFEST_FILE = 'manifest.json'
/** The oldest app version that can read this data format. */
export const MIN_APP_VERSION = '0.2.0'
export const REPO = 'juthrbog/poe2-craft-helper'
export const RELEASE_TAG = 'data'

export interface DataManifest {
  formatVersion: number
  dataDate: string
  poe2dbVersion: string | null
  repoeVersion: string | null
  builtAt: string
  size: number
  sha256: string
  file: string
  minAppVersion: string
}

/** Things that are not fatal but should be fixed. Returns one message per warning. */
export function bundleWarnings(bundle: DataBundle): string[] {
  const warnings: string[] = []
  const count = bundle.keywords && typeof bundle.keywords === 'object' ? Object.keys(bundle.keywords).length : 0
  if (count === 0) warnings.push('the bundle has no keyword cards (data/keywords.json is missing or empty). The app shows no hover cards. Run "npm run build-data".')
  return warnings
}

/**
 * Finds problems that make a bundle unfit to publish. Returns one message per problem.
 * referencePages: the page count of the data that the app ships (app/public/data/pages.json).
 * A new bundle with fewer pages most likely comes from a build where poe2db pages failed.
 */
export function checkBundle(bundle: DataBundle, referencePages: number | null = null): string[] {
  const problems: string[] = []
  if (!Array.isArray(bundle.pages) || bundle.pages.length === 0) problems.push('pages.json has no pages')
  const pages = Array.isArray(bundle.pages) ? bundle.pages : []
  if (referencePages !== null && pages.length < referencePages) {
    problems.push(`only ${pages.length} pages; the bundled app data has ${referencePages}. Did some poe2db pages fail in build-data?`)
  }
  for (const p of pages) {
    const mods = bundle.mods[p.page]
    if (!mods) problems.push(`page ${p.page} has no mods file`)
    else if (!Array.isArray(mods.mods) || mods.mods.length === 0) problems.push(`page ${p.page} has no mods`)
  }
  const pageNames = new Set(pages.map((p) => p.page))
  const lost = Object.values(bundle.bases).filter((b) => b.page !== null && !pageNames.has(b.page))
  if (lost.length > 0) problems.push(`${lost.length} bases point to a page that is not in pages.json (for example ${lost[0].name} -> ${lost[0].page})`)
  return problems
}

/** Page count of the data in the app (app/public/data/pages.json), or null if it is not there. */
export function bundledPageCount(appDataDir: string = OUT_DIR): number | null {
  const file = path.join(appDataDir, 'pages.json')
  if (!fs.existsSync(file)) return null
  const pages = JSON.parse(fs.readFileSync(file, 'utf8')) as PageInfo[]
  return Array.isArray(pages) ? pages.length : null
}

/** Writes dist-data/poe2-data.json.gz and dist-data/manifest.json. Returns the manifest. */
export function buildDataRelease(srcDir: string = SRC_DIR, outDir: string = DIST_DIR): DataManifest {
  const bundle = buildBundle(srcDir)
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(bundle), 'utf8'), { level: 9 })
  const manifest: DataManifest = {
    formatVersion: bundle.meta.formatVersion,
    dataDate: bundle.meta.dataDate,
    poe2dbVersion: bundle.meta.poe2dbVersion,
    repoeVersion: bundle.meta.repoeVersion,
    builtAt: bundle.meta.builtAt,
    size: gz.length,
    sha256: crypto.createHash('sha256').update(gz).digest('hex'),
    file: BUNDLE_FILE,
    minAppVersion: MIN_APP_VERSION,
  }
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(path.join(outDir, BUNDLE_FILE), gz)
  fs.writeFileSync(path.join(outDir, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + '\n')
  return manifest
}

export function releaseNotes(m: DataManifest): string {
  return [
    'Mod data for PoE2 Craft Helper. The app downloads these files when you check for data updates.',
    'This is not an app release. Get the installer from the other releases.',
    '',
    `Data date: ${m.dataDate}. poe2db game version: ${m.poe2dbVersion ?? 'unknown'}. RePoE game version: ${m.repoeVersion ?? 'unknown'}.`,
    '',
    'The mod data comes from poe2db.tw (https://poe2db.tw). Thank you to the poe2db team.',
    'The base items and spawn weights come from the RePoE fork (https://repoe-fork.github.io/poe2/).',
    'This data is free and for non-commercial use only.',
    'This tool is not affiliated with or endorsed by Grinding Gear Games.',
  ].join('\n')
}

function gh(args: string[], allowFail = false): boolean {
  console.log(`> gh ${args.join(' ')}`)
  const r = spawnSync('gh', args, { stdio: 'inherit' })
  if (r.error) throw new Error(`Could not run gh: ${r.error.message}. Install the GitHub CLI and run "gh auth login".`)
  if (r.status !== 0 && !allowFail) throw new Error(`gh ${args[0]} ${args[1]} failed (exit ${r.status})`)
  return r.status === 0
}

/**
 * The gh commands for an upload, in order. releaseExists: the result of "gh release view".
 * - The data release must never be the "Latest" release: that page should show the installer.
 * - The notes hold the data date, so they are written again on every upload.
 * - The .gz file goes up first and the manifest last. Then an app never reads a manifest
 *   that points to a .gz file that is not there yet.
 */
export function uploadCommands(m: DataManifest, releaseExists: boolean, outDir: string = DIST_DIR): string[][] {
  const cmds: string[][] = []
  if (releaseExists) {
    cmds.push(['release', 'edit', RELEASE_TAG, '--repo', REPO, '--latest=false', '--notes', releaseNotes(m)])
  } else {
    cmds.push(['release', 'create', RELEASE_TAG, '--repo', REPO, '--title', 'Mod data', '--latest=false', '--notes', releaseNotes(m)])
  }
  cmds.push(['release', 'upload', RELEASE_TAG, path.join(outDir, BUNDLE_FILE), '--clobber', '--repo', REPO])
  cmds.push(['release', 'upload', RELEASE_TAG, path.join(outDir, MANIFEST_FILE), '--clobber', '--repo', REPO])
  return cmds
}

export function upload(m: DataManifest, outDir: string = DIST_DIR): void {
  const exists = gh(['release', 'view', RELEASE_TAG, '--repo', REPO], true)
  for (const args of uploadCommands(m, exists, outDir)) gh(args)
}

if (import.meta.main) {
  try {
    const bundle = buildBundle(SRC_DIR)
    const problems = checkBundle(bundle, bundledPageCount())
    for (const w of bundleWarnings(bundle)) console.warn(`WARNING: ${w}`)
    if (bundle.keywords) console.log(`${Object.keys(bundle.keywords).length} keyword cards`)
    const m = buildDataRelease()
    console.log(`Wrote ${path.relative(ROOT, path.join(DIST_DIR, BUNDLE_FILE))} (${(m.size / 1024 / 1024).toFixed(2)} MB, sha256 ${m.sha256})`)
    console.log(`Wrote ${path.relative(ROOT, path.join(DIST_DIR, MANIFEST_FILE))} (data ${m.dataDate}, poe2db ${m.poe2dbVersion ?? '?'})`)
    for (const p of problems) console.warn(`PROBLEM: ${p}`)
    if (process.argv.includes('--upload')) {
      if (problems.length > 0 && !process.argv.includes('--force')) {
        throw new Error(`Not uploaded: the data has ${problems.length} problem(s). Fix them (run "npm run build-data" again), or add --force to upload anyway.`)
      }
      upload(m)
      console.log(`Uploaded to https://github.com/${REPO}/releases/tag/${RELEASE_TAG}`)
    } else {
      console.log('Not uploaded. Add --upload to put the files on GitHub.')
    }
  } catch (e) {
    console.error((e as Error).message)
    process.exitCode = 1
  }
}
