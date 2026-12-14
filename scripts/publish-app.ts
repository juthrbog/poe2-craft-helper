// Build a signed app installer and the latest.json file for the app updater, and optionally
// publish them as a GitHub release.
//
// Usage: node scripts/publish-app.ts [--upload] [--notes-file <path>] [--prerelease <tag> [--replace]] [--new-key]
//
// Steps:
// 1. Check that package.json, src-tauri/Cargo.toml and src-tauri/tauri.conf.json have the same version.
// 2. Check the updater config (plugins.updater in tauri.conf.json): a real public key, only https
//    endpoints, no "dangerous" options, requireSignedVersion true.
// 3. Find the signing key. The script uses TAURI_SIGNING_PRIVATE_KEY if it is set. Otherwise it uses
//    %USERPROFILE%/.tauri/poe2-craft-helper.key. A key file inside the repository is refused.
//    The password: set TAURI_SIGNING_PRIVATE_KEY_PASSWORD, or type it when tauri asks for it.
// 4. Run "npm run app-data" and "npx tauri build --config src-tauri/tauri.release.conf.json".
//    The release config turns on createUpdaterArtifacts, so tauri signs the installer (.exe.sig).
// 5. Copy the installer and its .sig file to dist-app/ and write dist-app/latest.json.
//
// With --upload, the script also:
// - Requires a clean git tree, and HEAD must be the same commit as origin/main.
// - Refuses a tag that already exists.
// - Makes a draft release on that commit, uploads the installer, the .sig file and latest.json
//   (latest.json last), and then publishes the release as "Latest".
// - Checks that releases/latest/download/latest.json now gives the new version, and that the
//   "data" release is not "Latest".
//
// Before it uploads anything, the script checks the .sig file with the public key in
// tauri.conf.json, and checks that the signed version is the app version. With --upload, it also
// checks that the public key is the same as in the "Latest" release. Installed apps know only that
// key, so a new key would make every update fail. Add --new-key only if you really changed the key
// (then all users must install the new version by hand).
//
// --prerelease <tag>: for tests. The release gets this tag, is marked as a prerelease and is never
// "Latest". The URLs in latest.json point to this tag. With --replace, an existing prerelease with
// this tag is deleted first. Installed apps do not see a prerelease, because they read
// releases/latest/download/latest.json.
//
// You need the GitHub CLI (gh), logged in with write access to the repository.

import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const REPO = 'juthrbog/poe2-craft-helper'
export const DIST_DIR = path.join(ROOT, 'dist-app')
export const LATEST_FILE = 'latest.json'
export const PUBKEY_PLACEHOLDER = 'REPLACE_WITH_REAL_PUBKEY'
export const UPDATER_ENDPOINT = `https://github.com/${REPO}/releases/latest/download/${LATEST_FILE}`
export const RELEASE_CONFIG = 'src-tauri/tauri.release.conf.json'
export const DATA_TAG = 'data'
export const KEY_FILE_NAME = 'poe2-craft-helper.key'

export interface PublishArgs {
  upload: boolean
  prerelease: string | null
  replace: boolean
  notesFile: string | null
  newKey: boolean
}

/** Reads the command line flags. Throws on an unknown flag or a missing value. */
export function parseArgs(argv: string[]): PublishArgs {
  const args: PublishArgs = { upload: false, prerelease: null, replace: false, notesFile: null, newKey: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const value = (): string => {
      const v = argv[++i]
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`)
      return v
    }
    if (a === '--upload') args.upload = true
    else if (a === '--replace') args.replace = true
    else if (a === '--new-key') args.newKey = true
    else if (a === '--prerelease') args.prerelease = value()
    else if (a === '--notes-file') args.notesFile = value()
    else throw new Error(`Unknown flag: ${a}`)
  }
  if (args.replace && args.prerelease === null) throw new Error('--replace works only with --prerelease <tag>')
  if (args.prerelease !== null) {
    if (args.prerelease === DATA_TAG) throw new Error(`The tag "${DATA_TAG}" belongs to the data release`)
    if (!/^[A-Za-z0-9._-]+$/.test(args.prerelease)) throw new Error(`Bad tag: ${args.prerelease}`)
  }
  return args
}

export interface Versions {
  packageJson: string
  cargoToml: string
  tauriConf: string
}

/** The version in the [package] section of a Cargo.toml file, or null. */
export function cargoVersion(toml: string): string | null {
  let inPackage = false
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith('[')) inPackage = line === '[package]'
    else if (inPackage) {
      const m = /^version\s*=\s*"([^"]+)"/.exec(line)
      if (m) return m[1]
    }
  }
  return null
}

export function readVersions(root: string = ROOT): Versions {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version?: string }
  const conf = JSON.parse(fs.readFileSync(path.join(root, 'src-tauri', 'tauri.conf.json'), 'utf8')) as { version?: string }
  return {
    packageJson: pkg.version ?? '',
    cargoToml: cargoVersion(fs.readFileSync(path.join(root, 'src-tauri', 'Cargo.toml'), 'utf8')) ?? '',
    tauriConf: conf.version ?? '',
  }
}

/**
 * Returns the app version when all three files agree. Throws otherwise.
 * The updater compares the version in the signature (from tauri.conf.json at build time) with the
 * version in latest.json, so they must be the same.
 */
export function checkVersions(v: Versions): string {
  if (!/^\d+\.\d+\.\d+$/.test(v.tauriConf)) throw new Error(`tauri.conf.json has no plain version (x.y.z): "${v.tauriConf}"`)
  if (v.packageJson !== v.tauriConf || v.cargoToml !== v.tauriConf) {
    throw new Error(`The versions do not match: package.json ${v.packageJson}, Cargo.toml ${v.cargoToml}, tauri.conf.json ${v.tauriConf}`)
  }
  return v.tauriConf
}

/** The release tag: the --prerelease tag, or v<version>. */
export function releaseTag(version: string, prerelease: string | null): string {
  return prerelease ?? `v${version}`
}

/**
 * The download URL of a release file. GitHub renames uploaded files that have some characters
 * (for example a space becomes "."), so the URL would not work. Such names are refused.
 */
export function assetUrl(tag: string, fileName: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(fileName)) {
    throw new Error(`The file name "${fileName}" has characters that GitHub changes on upload. Use only A-Z, a-z, 0-9, ".", "_" and "-" (check productName in tauri.conf.json).`)
  }
  return `https://github.com/${REPO}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(fileName)}`
}

/** The file name of the NSIS installer that tauri build makes. */
export function installerName(productName: string, version: string): string {
  return `${productName}_${version}_x64-setup.exe`
}

/** Finds keys whose name starts with "dangerous" anywhere in a value. Returns their paths. */
function dangerousKeys(value: unknown, at: string): string[] {
  if (typeof value !== 'object' || value === null) return []
  const found: string[] = []
  for (const [k, v] of Object.entries(value)) {
    const p = at ? `${at}.${k}` : k
    if (/^dangerous/i.test(k)) found.push(p)
    found.push(...dangerousKeys(v, p))
  }
  return found
}

/**
 * Finds problems in the production updater config. Returns one message per problem.
 * conf: tauri.conf.json. releaseConf: tauri.release.conf.json.
 */
export function checkUpdaterConfig(conf: unknown, releaseConf: unknown): string[] {
  const problems: string[] = []
  const c = (conf ?? {}) as { plugins?: { updater?: Record<string, unknown> } }
  const u = c.plugins?.updater
  if (!u || typeof u !== 'object') return ['tauri.conf.json has no plugins.updater section']
  const pubkey = u.pubkey
  if (typeof pubkey !== 'string' || pubkey.trim() === '' || pubkey === PUBKEY_PLACEHOLDER) {
    problems.push('plugins.updater.pubkey is not a real public key. Put the text of the .key.pub file there.')
  } else {
    try {
      decodePubkey(pubkey)
    } catch (e) {
      problems.push(`plugins.updater.pubkey: ${(e as Error).message}. Put the text of the .key.pub file there.`)
    }
  }
  const endpoints = u.endpoints
  if (!Array.isArray(endpoints) || endpoints.length === 0) {
    problems.push('plugins.updater.endpoints is empty')
  } else {
    for (const e of endpoints) {
      if (typeof e !== 'string' || !e.startsWith('https://')) problems.push(`endpoint is not https: ${String(e)}`)
    }
    if (!endpoints.includes(UPDATER_ENDPOINT)) problems.push(`plugins.updater.endpoints does not contain ${UPDATER_ENDPOINT}`)
  }
  if (u.requireSignedVersion !== true) problems.push('plugins.updater.requireSignedVersion must be true')
  for (const p of dangerousKeys(u, 'plugins.updater')) problems.push(`remove ${p} from tauri.conf.json`)
  for (const p of dangerousKeys(releaseConf, '')) problems.push(`remove ${p} from ${RELEASE_CONFIG}`)
  const r = (releaseConf ?? {}) as { bundle?: { createUpdaterArtifacts?: unknown }; plugins?: unknown }
  if (r.bundle?.createUpdaterArtifacts !== true) problems.push(`${RELEASE_CONFIG} must set bundle.createUpdaterArtifacts to true`)
  if (r.plugins !== undefined) problems.push(`${RELEASE_CONFIG} must not change plugins (the checks above read tauri.conf.json only)`)
  return problems
}

/**
 * tauri build also reads these files by itself on Windows. They could change the updater config
 * of the release build, and the checks above would not see it. So they are refused.
 */
export const PLATFORM_CONFIGS = ['tauri.windows.conf.json', 'tauri.windows.conf.json5', 'Tauri.windows.toml']

/** Problems with platform config files in src-tauri. */
export function platformConfigProblems(srcTauri: string, exists: (p: string) => boolean = fs.existsSync): string[] {
  return PLATFORM_CONFIGS.filter((f) => exists(path.join(srcTauri, f)))
    .map((f) => `src-tauri/${f} exists. tauri build reads it, and this script does not check it. Move its settings into tauri.conf.json.`)
}

// ---------------------------------------------------------------------------------------------
// Minisign signatures. tauri signs the installer with minisign. The .sig file and the pubkey in
// tauri.conf.json are base64 text of the minisign files.

export interface MinisignPubkey {
  /** 8 bytes. */
  keyId: Buffer
  /** The 32-byte ed25519 public key. */
  key: Buffer
}

export interface MinisignSignature {
  /** "Ed": signature of the file. "ED": signature of the BLAKE2b-512 hash of the file. */
  algorithm: string
  keyId: Buffer
  signature: Buffer
  trustedComment: string
  globalSignature: Buffer
}

/** The key id as minisign shows it (hex, last byte first). */
export function keyIdHex(id: Buffer): string {
  return Buffer.from(id).reverse().toString('hex').toUpperCase()
}

function lines(b64: string, what: string): string[] {
  const text = Buffer.from(b64.trim(), 'base64').toString('utf8')
  const out = text.split(/\r?\n/).filter((l) => l !== '')
  if (out.length < 2 || !out[0].startsWith('untrusted comment:')) throw new Error(`${what} is not base64 of a minisign file`)
  return out
}

/** Decodes plugins.updater.pubkey. Throws when it is not a minisign public key. */
export function decodePubkey(b64: string): MinisignPubkey {
  const raw = Buffer.from(lines(b64, 'The public key')[1], 'base64')
  if (raw.length !== 42 || raw.subarray(0, 2).toString('latin1') !== 'Ed') throw new Error('The public key is not a minisign ed25519 key')
  return { keyId: raw.subarray(2, 10), key: raw.subarray(10, 42) }
}

/** Decodes the text of a .sig file. Throws when it is not a minisign signature. */
export function decodeSignature(b64: string): MinisignSignature {
  const l = lines(b64, 'The .sig file')
  const raw = Buffer.from(l[1], 'base64')
  const algorithm = raw.subarray(0, 2).toString('latin1')
  if (raw.length !== 74 || (algorithm !== 'Ed' && algorithm !== 'ED')) throw new Error('The .sig file has no minisign ed25519 signature')
  const prefix = 'trusted comment: '
  if (l.length < 4 || !l[2].startsWith(prefix)) throw new Error('The .sig file has no trusted comment')
  const globalSignature = Buffer.from(l[3], 'base64')
  if (globalSignature.length !== 64) throw new Error('The .sig file has a bad trusted comment signature')
  return { algorithm, keyId: raw.subarray(2, 10), signature: raw.subarray(10, 74), trustedComment: l[2].slice(prefix.length), globalSignature }
}

function ed25519Verify(publicKey: Buffer, data: Buffer, signature: Buffer): boolean {
  const key = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey.toString('base64url') }, format: 'jwk' })
  return crypto.verify(null, data, key, signature)
}

/** The value of "version:" in a trusted comment (the fields are separated by tabs), or null. */
export function signedVersion(trustedComment: string): string | null {
  for (const field of trustedComment.split('\t')) {
    if (field.startsWith('version:')) return field.slice('version:'.length)
  }
  return null
}

/**
 * Checks an installer signature the same way the updater in the app does, and also checks the
 * signed version. Returns one message per problem; an empty list means the signature is good.
 */
export function checkSignature(o: { pubkey: string; signature: string; file: Buffer; version: string }): string[] {
  let pk: MinisignPubkey
  let sig: MinisignSignature
  try {
    pk = decodePubkey(o.pubkey)
    sig = decodeSignature(o.signature)
  } catch (e) {
    return [(e as Error).message]
  }
  if (!pk.keyId.equals(sig.keyId)) {
    return [`The installer was signed with key ${keyIdHex(sig.keyId)}, but the public key in tauri.conf.json is key ${keyIdHex(pk.keyId)}. `
      + 'Every installed app would refuse this update. Use the right private key (TAURI_SIGNING_PRIVATE_KEY).']
  }
  const problems: string[] = []
  const signed = sig.algorithm === 'ED' ? crypto.createHash('blake2b512').update(o.file).digest() : o.file
  if (!ed25519Verify(pk.key, signed, sig.signature)) problems.push('The installer signature is not valid for the installer file')
  const comment = Buffer.concat([sig.signature, Buffer.from(sig.trustedComment, 'utf8')])
  if (!ed25519Verify(pk.key, comment, sig.globalSignature)) problems.push('The signature of the trusted comment is not valid')
  const v = signedVersion(sig.trustedComment)
  if (v !== o.version) problems.push(`The signed version is ${v ?? '(none)'}, not ${o.version}. The app would refuse latest.json.`)
  return problems
}

/**
 * Checks that the public key is the same as in an earlier release. Installed apps check updates
 * with the key they were built with, so a new key makes every update fail for them.
 * previousConf: tauri.conf.json of the earlier release, or null when there is none.
 */
export function checkSameKey(pubkey: string, previousConf: unknown, previousTag: string, newKey: boolean): string[] {
  const prev = (previousConf as { plugins?: { updater?: { pubkey?: unknown } } } | null)?.plugins?.updater?.pubkey
  // Releases before 0.4.0 have no updater, so any key is good.
  if (typeof prev !== 'string' || prev === PUBKEY_PLACEHOLDER) return []
  let same: boolean
  try {
    same = decodePubkey(prev).keyId.equals(decodePubkey(pubkey).keyId)
  } catch {
    same = prev.trim() === pubkey.trim()
  }
  if (same || newKey) return []
  return [`The public key in tauri.conf.json is not the one in ${previousTag}. Apps with ${previousTag} would refuse every update signed with the new key. `
    + 'If you really changed the key, add --new-key. Then all users must install this version by hand.']
}

/**
 * What to do with a tag that may exist. info: the release with that tag (null: no release).
 * tagExists: the git tag exists on GitHub. Returns 'create' or 'delete', or throws.
 */
export function tagAction(tag: string, info: { isPrerelease: boolean; isDraft: boolean } | null, tagExists: boolean, replace: boolean): 'create' | 'delete' {
  if (info === null && !tagExists) return 'create'
  if (info?.isDraft && !(replace && info.isPrerelease)) {
    throw new Error(`A draft release ${tag} exists, probably from an earlier run that failed. Check it on GitHub, then delete it and run again:\n`
      + `  gh release delete ${tag} --repo ${REPO} --yes`)
  }
  if (!replace) throw new Error(`The tag ${tag} already exists on GitHub. Raise the version, or use --prerelease <tag> --replace for a test release.`)
  if (info === null) throw new Error(`The tag ${tag} exists on GitHub but has no release. --replace deletes only prereleases. Use another tag.`)
  if (!info.isPrerelease) throw new Error(`The release ${tag} is not a prerelease. --replace deletes only prereleases.`)
  return 'delete'
}

export interface LatestJson {
  version: string
  notes: string
  pub_date: string
  platforms: Record<string, { signature: string; url: string }>
}

/**
 * The latest.json file for the updater. The NSIS build looks for "windows-x86_64-nsis" first,
 * and other builds (for example "tauri dev") look for "windows-x86_64". Both get the installer.
 */
export function buildLatestJson(o: { version: string; notes: string; pubDate: Date; signature: string; url: string }): LatestJson {
  const entry = { signature: o.signature.trim(), url: o.url }
  return {
    version: o.version,
    notes: o.notes,
    pub_date: o.pubDate.toISOString(),
    platforms: { 'windows-x86_64-nsis': { ...entry }, 'windows-x86_64': { ...entry } },
  }
}

/** True when child is parent or a path inside parent. */
export function isInside(child: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * Decides where the signing key comes from. Returns the value for TAURI_SIGNING_PRIVATE_KEY
 * (key text or a file path) and a description for the log. Throws when there is no key, or when
 * the key file is inside the repository.
 */
export function signingKey(env: Record<string, string | undefined>, home: string, root: string, exists: (p: string) => boolean = fs.existsSync): { value: string; source: string } {
  const fromEnv = env.TAURI_SIGNING_PRIVATE_KEY
  if (fromEnv !== undefined && fromEnv.trim() !== '') {
    // tauri reads the value as a file path when that file exists, and as key text otherwise.
    if (exists(fromEnv)) {
      if (isInside(fromEnv, root)) throw new Error(`The signing key file ${fromEnv} is inside the repository. Move it out (for example to ~/.tauri/).`)
      return { value: fromEnv, source: `file ${fromEnv} (from TAURI_SIGNING_PRIVATE_KEY)` }
    }
    return { value: fromEnv, source: 'TAURI_SIGNING_PRIVATE_KEY' }
  }
  const file = path.join(home, '.tauri', KEY_FILE_NAME)
  if (!exists(file)) throw new Error(`No signing key. Set TAURI_SIGNING_PRIVATE_KEY, or put the key at ${file}.`)
  if (isInside(file, root)) throw new Error(`The signing key file ${file} is inside the repository. Move it out.`)
  return { value: file, source: `file ${file}` }
}

/** The gh commands that make and publish the release, in order. */
export function releaseCommands(o: { tag: string; version: string; sha: string; notesFile: string | null; prerelease: boolean; files: string[] }): string[][] {
  const create = ['release', 'create', o.tag, '--repo', REPO, '--draft', '--target', o.sha, '--title', `PoE2 Craft Helper ${o.version}`]
  if (o.notesFile !== null) create.push('--notes-file', o.notesFile)
  else create.push('--notes', defaultNotes(o.version))
  if (o.prerelease) create.push('--prerelease', '--latest=false')
  const cmds = [create]
  // latest.json must be the last file. Then no app reads a latest.json that points to a missing file.
  for (const f of o.files) cmds.push(['release', 'upload', o.tag, f, '--repo', REPO])
  cmds.push(o.prerelease
    ? ['release', 'edit', o.tag, '--repo', REPO, '--draft=false', '--prerelease', '--latest=false']
    : ['release', 'edit', o.tag, '--repo', REPO, '--draft=false', '--latest'])
  return cmds
}

export function defaultNotes(version: string): string {
  return `PoE2 Craft Helper ${version}.`
}

// ---------------------------------------------------------------------------------------------
// Side effects below. They are not unit-tested.

function run(cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv } = {}): void {
  console.log(`> ${cmd} ${args.join(' ')}`)
  // npm and npx are .cmd files on Windows, so they need a shell. With a shell, pass one command
  // string (Node warns about args + shell). No argument here has spaces or shell characters.
  if (args.some((a) => /[\s"&|<>^%]/.test(a))) throw new Error(`Unsafe argument for ${cmd}: ${args.join(' ')}`)
  const env = withCargoOnPath(opts.env ?? process.env)
  const r = process.platform === 'win32'
    ? spawnSync([cmd, ...args].join(' '), { stdio: 'inherit', cwd: ROOT, env, shell: true })
    : spawnSync(cmd, args, { stdio: 'inherit', cwd: ROOT, env })
  if (r.error) throw new Error(`Could not run ${cmd}: ${r.error.message}`)
  if (r.status !== 0) throw new Error(`${cmd} ${args.slice(0, 2).join(' ')} failed (exit ${r.status})`)
}

// A terminal opened before Rust was installed has no cargo on PATH. Add ~/.cargo/bin if it exists.
function withCargoOnPath(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const home = env.USERPROFILE ?? env.HOME
  if (!home) return env
  const bin = path.join(home, '.cargo', 'bin')
  if (!fs.existsSync(bin)) return env
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH'
  const parts = (env[key] ?? '').split(path.delimiter)
  if (parts.some((p) => p.toLowerCase() === bin.toLowerCase())) return env
  return { ...env, [key]: [bin, ...parts].join(path.delimiter) }
}

function capture(cmd: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8' })
  if (r.error) throw new Error(`Could not run ${cmd}: ${r.error.message}`)
  return { ok: r.status === 0, out: (r.stdout ?? '').trim() }
}

function gh(args: string[]): void {
  console.log(`> gh ${args.join(' ')}`)
  const r = spawnSync('gh', args, { stdio: 'inherit', cwd: ROOT })
  if (r.error) throw new Error(`Could not run gh: ${r.error.message}. Install the GitHub CLI and run "gh auth login".`)
  if (r.status !== 0) throw new Error(`gh ${args[0]} ${args[1]} failed (exit ${r.status})`)
}

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function checkClean(advice: string): void {
  const status = capture('git', ['status', '--porcelain'])
  if (!status.ok) throw new Error('git status failed')
  if (status.out !== '') throw new Error(`The git tree is not clean. ${advice}:\n${status.out}`)
}

/** Requires a clean tree and HEAD = origin/main. Returns the full commit hash. */
function checkGit(): string {
  checkClean('Commit or stash these changes first')
  run('git', ['fetch', 'origin', 'main', '--quiet'])
  const head = capture('git', ['rev-parse', 'HEAD'])
  const remote = capture('git', ['rev-parse', 'origin/main'])
  if (!head.ok || !remote.ok) throw new Error('git rev-parse failed')
  if (head.out !== remote.out) throw new Error(`HEAD (${head.out}) is not origin/main (${remote.out}). Push your commits to main first.`)
  return head.out
}

/** Stops when the tag exists. With --replace, deletes an existing prerelease instead. */
function checkTag(tag: string, args: PublishArgs): void {
  const view = capture('gh', ['release', 'view', tag, '--repo', REPO, '--json', 'isPrerelease,isDraft'])
  const tagOnly = capture('git', ['ls-remote', '--exit-code', '--tags', 'origin', `refs/tags/${tag}`])
  const info = view.ok ? JSON.parse(view.out) as { isPrerelease: boolean; isDraft: boolean } : null
  if (tagAction(tag, info, tagOnly.ok, args.replace) === 'delete') gh(['release', 'delete', tag, '--repo', REPO, '--yes', '--cleanup-tag'])
}

/** Stops when the public key is not the one in the "Latest" release (unless --new-key). */
function checkKeyOfLatestRelease(pubkey: string, newKey: boolean): void {
  const latest = capture('gh', ['release', 'view', '--repo', REPO, '--json', 'tagName', '-q', '.tagName'])
  if (!latest.ok || latest.out === '') throw new Error('Could not read the "Latest" release with gh')
  const tag = latest.out
  if (tag === DATA_TAG) throw new Error(`The "${DATA_TAG}" release is marked as Latest. Fix it first: gh release edit ${DATA_TAG} --repo ${REPO} --latest=false`)
  const ref = `refs/tags/${tag}`
  run('git', ['fetch', 'origin', `+${ref}:${ref}`, '--quiet', '--no-tags'])
  const shown = capture('git', ['show', `${ref}:src-tauri/tauri.conf.json`])
  if (!shown.ok) throw new Error(`Could not read src-tauri/tauri.conf.json at ${tag}`)
  const problems = checkSameKey(pubkey, JSON.parse(shown.out), tag, newKey)
  if (problems.length > 0) throw new Error(problems.join('\n'))
  console.log(`OK: the public key is the same as in ${tag}${newKey ? ' (or --new-key is set)' : ''}`)
}

async function fetchLatestVersion(url: string): Promise<string | null> {
  const r = spawnSync('curl', ['-fsSL', '-H', 'Cache-Control: no-cache', url], { encoding: 'utf8' })
  if (r.error || r.status !== 0) return null
  try {
    return (JSON.parse(r.stdout) as { version?: string }).version ?? null
  } catch {
    return null
  }
}

/** Checks what the apps will see. GitHub can take a short time to update, so it tries a few times. */
async function verifyPublished(tag: string, version: string, prerelease: boolean): Promise<void> {
  const url = prerelease ? assetUrl(tag, LATEST_FILE) : UPDATER_ENDPOINT
  let seen: string | null = null
  for (let i = 0; i < 6; i++) {
    seen = await fetchLatestVersion(url)
    if (seen === version) break
    await new Promise((res) => setTimeout(res, 10_000))
  }
  if (seen !== version) throw new Error(`${url} gives version ${seen ?? '(nothing)'}, not ${version}. Check the release on GitHub.`)
  console.log(`OK: ${url} gives version ${version}`)
  const latest = capture('gh', ['release', 'view', '--repo', REPO, '--json', 'tagName', '-q', '.tagName'])
  if (!latest.ok) throw new Error('Could not read the "Latest" release with gh')
  if (latest.out === DATA_TAG) throw new Error(`The "${DATA_TAG}" release is marked as Latest. Fix it now: gh release edit ${DATA_TAG} --repo ${REPO} --latest=false`)
  if (!prerelease && latest.out !== tag) throw new Error(`The Latest release is ${latest.out}, not ${tag}`)
  if (prerelease && latest.out === tag) throw new Error(`The prerelease ${tag} is marked as Latest. Fix it now: gh release edit ${tag} --repo ${REPO} --latest=false`)
  console.log(`OK: the Latest release is ${latest.out}`)
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const version = checkVersions(readVersions())
  const conf = readJson(path.join(ROOT, 'src-tauri', 'tauri.conf.json')) as { productName: string; plugins: { updater: { pubkey: string } } }
  const problems = [...checkUpdaterConfig(conf, readJson(path.join(ROOT, RELEASE_CONFIG))), ...platformConfigProblems(path.join(ROOT, 'src-tauri'))]
  if (problems.length > 0) throw new Error(`The updater config has problems:\n- ${problems.join('\n- ')}`)
  const pubkey = conf.plugins.updater.pubkey
  const tag = releaseTag(version, args.prerelease)
  const exeName = installerName(conf.productName, version)
  const exeUrl = assetUrl(tag, exeName)
  const notesFile = args.notesFile === null ? null : path.resolve(args.notesFile)
  if (notesFile !== null && !fs.existsSync(notesFile)) throw new Error(`No notes file: ${notesFile}`)
  const notes = notesFile === null ? defaultNotes(version) : fs.readFileSync(notesFile, 'utf8').trim()
  console.log(`Version ${version}, tag ${tag}${args.prerelease ? ' (prerelease)' : ''}`)

  let sha = ''
  if (args.upload) {
    sha = checkGit()
    checkTag(tag, args)
    checkKeyOfLatestRelease(pubkey, args.newKey)
  }

  const key = signingKey(process.env, os.homedir(), ROOT)
  console.log(`Signing key: ${key.source}`)
  if (process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD === undefined) {
    if (process.env.CI) console.warn('WARNING: CI is set, so tauri uses an empty key password and does not ask for it.')
    else console.log('tauri asks for the key password during the build.')
  }
  const env = { ...process.env, TAURI_SIGNING_PRIVATE_KEY: key.value }

  const started = Date.now()
  run('npm', ['run', 'app-data'])
  run('npx', ['tauri', 'build', '--config', RELEASE_CONFIG], { env })

  const nsisDir = path.join(ROOT, 'src-tauri', 'target', 'release', 'bundle', 'nsis')
  const exe = path.join(nsisDir, exeName)
  const sig = `${exe}.sig`
  for (const f of [exe, sig]) {
    if (!fs.existsSync(f)) throw new Error(`The build made no ${f}`)
    if (fs.statSync(f).mtimeMs < started - 2000) throw new Error(`${f} is older than this build`)
  }
  const sigText = fs.readFileSync(sig, 'utf8')
  const sigProblems = checkSignature({ pubkey, signature: sigText, file: fs.readFileSync(exe), version })
  if (sigProblems.length > 0) throw new Error(`The installer signature has problems. Nothing was uploaded.\n- ${sigProblems.join('\n- ')}`)
  console.log(`OK: the signature is good for key ${keyIdHex(decodePubkey(pubkey).keyId)} and version ${version}`)
  fs.rmSync(DIST_DIR, { recursive: true, force: true })
  fs.mkdirSync(DIST_DIR, { recursive: true })
  const outExe = path.join(DIST_DIR, exeName)
  const outSig = `${outExe}.sig`
  const outLatest = path.join(DIST_DIR, LATEST_FILE)
  fs.copyFileSync(exe, outExe)
  fs.copyFileSync(sig, outSig)
  const latest = buildLatestJson({ version, notes, pubDate: new Date(), signature: sigText, url: exeUrl })
  fs.writeFileSync(outLatest, JSON.stringify(latest, null, 2) + '\n')
  console.log(`Wrote ${path.relative(ROOT, outExe)}, ${path.relative(ROOT, outSig)} and ${path.relative(ROOT, outLatest)}`)

  if (!args.upload) {
    console.log('Not uploaded. Add --upload to publish the release on GitHub.')
    return
  }
  // The build must not change tracked files. Else the installer is not made from the commit
  // that the release points to.
  checkClean('The build changed these files. Commit the changes, push them and run again')
  for (const cmd of releaseCommands({ tag, version, sha, notesFile, prerelease: args.prerelease !== null, files: [outExe, outSig, outLatest] })) gh(cmd)
  await verifyPublished(tag, version, args.prerelease !== null)
  console.log(`Published https://github.com/${REPO}/releases/tag/${tag}`)
}

if (import.meta.main) {
  main().catch((e: unknown) => {
    console.error((e as Error).message)
    process.exitCode = 1
  })
}
