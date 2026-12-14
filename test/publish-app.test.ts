import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import {
  assetUrl, buildLatestJson, cargoVersion, checkSameKey, checkSignature, checkUpdaterConfig, checkVersions, decodePubkey,
  decodeSignature, installerName, isInside, keyIdHex, parseArgs, platformConfigProblems, PUBKEY_PLACEHOLDER, readVersions,
  releaseCommands, releaseTag, signedVersion, signingKey, tagAction, UPDATER_ENDPOINT,
} from '../scripts/publish-app.ts'

// Throwaway keys and a signature made by "npx tauri signer". See test/fixtures/updater-sig/README.md.
const FIX = path.join(import.meta.dirname, 'fixtures', 'updater-sig')
const KEY_A = fs.readFileSync(path.join(FIX, 'key-a.pub'), 'utf8').trim()
const KEY_B = fs.readFileSync(path.join(FIX, 'key-b.pub'), 'utf8').trim()
const SIGNED = fs.readFileSync(path.join(FIX, 'signed.txt'))
const SIG = fs.readFileSync(path.join(FIX, 'signed.txt.sig'), 'utf8').trim()

const GOOD_CONF = {
  version: '0.4.0',
  plugins: { updater: { pubkey: KEY_A, endpoints: [UPDATER_ENDPOINT], requireSignedVersion: true, windows: { installMode: 'passive' } } },
}
const GOOD_RELEASE = { bundle: { createUpdaterArtifacts: true } }

function withConf(change: (u: Record<string, unknown>) => void): unknown {
  const c = structuredClone(GOOD_CONF) as { plugins: { updater: Record<string, unknown> } }
  change(c.plugins.updater)
  return c
}

test('parseArgs reads the flags', () => {
  assert.deepEqual(parseArgs([]), { upload: false, prerelease: null, replace: false, notesFile: null, newKey: false })
  assert.deepEqual(parseArgs(['--upload', '--notes-file', 'n.md']), { upload: true, prerelease: null, replace: false, notesFile: 'n.md', newKey: false })
  assert.deepEqual(parseArgs(['--prerelease', 'v0.4.0-test.1', '--replace', '--upload']), { upload: true, prerelease: 'v0.4.0-test.1', replace: true, notesFile: null, newKey: false })
  assert.equal(parseArgs(['--upload', '--new-key']).newKey, true)
})

test('parseArgs refuses bad input', () => {
  assert.throws(() => parseArgs(['--uplod']), /Unknown flag/)
  assert.throws(() => parseArgs(['--prerelease']), /needs a value/)
  assert.throws(() => parseArgs(['--notes-file', '--upload']), /needs a value/)
  assert.throws(() => parseArgs(['--replace']), /only with --prerelease/)
  assert.throws(() => parseArgs(['--prerelease', 'data']), /data release/)
  assert.throws(() => parseArgs(['--prerelease', 'a b']), /Bad tag/)
})

test('cargoVersion reads the package version only', () => {
  const toml = '[package]\nname = "x"\nversion = "0.4.0"\n\n[dependencies]\nfoo = { version = "1.0" }\n'
  assert.equal(cargoVersion(toml), '0.4.0')
  assert.equal(cargoVersion('[dependencies]\nversion = "1.0"\n'), null)
  assert.equal(cargoVersion('[package]\r\nversion = "1.2.3"\r\n'), '1.2.3')
})

test('checkVersions needs the same version in all files', () => {
  assert.equal(checkVersions({ packageJson: '0.4.0', cargoToml: '0.4.0', tauriConf: '0.4.0' }), '0.4.0')
  assert.throws(() => checkVersions({ packageJson: '0.3.0', cargoToml: '0.4.0', tauriConf: '0.4.0' }), /do not match/)
  assert.throws(() => checkVersions({ packageJson: '0.4.0', cargoToml: '0.3.0', tauriConf: '0.4.0' }), /do not match/)
  assert.throws(() => checkVersions({ packageJson: '', cargoToml: '', tauriConf: '' }), /no plain version/)
})

test('the repository files have the same version', () => {
  const v = readVersions()
  assert.equal(v.packageJson, v.cargoToml)
  assert.equal(v.packageJson, v.tauriConf)
})

test('releaseTag uses v<version> or the prerelease tag', () => {
  assert.equal(releaseTag('0.4.0', null), 'v0.4.0')
  assert.equal(releaseTag('0.4.0', 'v0.4.0-test.1'), 'v0.4.0-test.1')
})

test('assetUrl refuses names that GitHub changes on upload', () => {
  assert.equal(assetUrl('v0.4.0', installerName('PoE2-Craft-Helper', '0.4.0')),
    'https://github.com/juthrbog/poe2-craft-helper/releases/download/v0.4.0/PoE2-Craft-Helper_0.4.0_x64-setup.exe')
  // GitHub stores "My App" as "My.App", so a URL with %20 would give 404.
  assert.throws(() => assetUrl('v1', 'My App_1.0.0_x64-setup.exe'), /characters that GitHub changes/)
  assert.throws(() => assetUrl('v1', 'Ünïcode.exe'), /characters that GitHub changes/)
})

test('the repository productName makes a good installer name', () => {
  const conf = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'src-tauri', 'tauri.conf.json'), 'utf8'))
  assert.doesNotThrow(() => assetUrl('v1', installerName(conf.productName, conf.version)))
})

test('platformConfigProblems refuses Windows config files', () => {
  const dir = path.resolve('/repo/src-tauri')
  assert.deepEqual(platformConfigProblems(dir, () => false), [])
  const found = platformConfigProblems(dir, (p) => p === path.join(dir, 'tauri.windows.conf.json'))
  assert.equal(found.length, 1)
  assert.match(found[0], /tauri.windows.conf.json exists/)
  assert.equal(platformConfigProblems(dir, () => true).length, 3)
  // The repository has none.
  assert.deepEqual(platformConfigProblems(path.join(import.meta.dirname, '..', 'src-tauri')), [])
})

test('decodePubkey and decodeSignature read tauri signer files', () => {
  const a = decodePubkey(KEY_A)
  assert.equal(a.keyId.length, 8)
  assert.equal(a.key.length, 32)
  // The untrusted comment of the .pub file shows the same key id.
  assert.match(Buffer.from(KEY_A, 'base64').toString('utf8'), new RegExp(`minisign public key: ${keyIdHex(a.keyId)}`))
  const s = decodeSignature(SIG)
  assert.equal(s.algorithm, 'ED')
  assert.ok(s.keyId.equals(a.keyId))
  assert.equal(signedVersion(s.trustedComment), '0.4.0')
  assert.ok(!decodePubkey(KEY_B).keyId.equals(a.keyId))
  assert.throws(() => decodePubkey(PUBKEY_PLACEHOLDER), /minisign/)
  assert.throws(() => decodePubkey(Buffer.from('untrusted comment: x\nAAAA\n').toString('base64')), /ed25519/)
  assert.throws(() => decodeSignature(KEY_A), /signature/)
})

test('signedVersion reads the version field', () => {
  assert.equal(signedVersion('timestamp:1\tfile:a.exe\tversion:0.4.0'), '0.4.0')
  assert.equal(signedVersion('timestamp:1\tfile:a.exe'), null)
})

test('checkSignature accepts a good signature', () => {
  assert.deepEqual(checkSignature({ pubkey: KEY_A, signature: SIG, file: SIGNED, version: '0.4.0' }), [])
})

test('checkSignature finds a wrong key, a changed file and a wrong version', () => {
  const wrongKey = checkSignature({ pubkey: KEY_B, signature: SIG, file: SIGNED, version: '0.4.0' })
  assert.equal(wrongKey.length, 1)
  assert.match(wrongKey[0], new RegExp(`signed with key ${keyIdHex(decodePubkey(KEY_A).keyId)}.*key ${keyIdHex(decodePubkey(KEY_B).keyId)}`))
  const changed = Buffer.concat([SIGNED, Buffer.from('x')])
  assert.ok(checkSignature({ pubkey: KEY_A, signature: SIG, file: changed, version: '0.4.0' }).some((p) => /not valid for the installer/.test(p)))
  assert.ok(checkSignature({ pubkey: KEY_A, signature: SIG, file: SIGNED, version: '0.4.1' }).some((p) => /signed version is 0.4.0, not 0.4.1/.test(p)))
  assert.ok(checkSignature({ pubkey: PUBKEY_PLACEHOLDER, signature: SIG, file: SIGNED, version: '0.4.0' }).length > 0)
})

test('checkSignature finds a changed trusted comment', () => {
  const text = Buffer.from(SIG, 'base64').toString('utf8').replace('version:0.4.0', 'version:9.9.9')
  const forged = Buffer.from(text).toString('base64')
  const problems = checkSignature({ pubkey: KEY_A, signature: forged, file: SIGNED, version: '9.9.9' })
  assert.ok(problems.some((p) => /trusted comment is not valid/.test(p)), problems.join())
})

test('checkSignature with a key made by node:crypto (legacy "Ed" signatures)', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url')
  const keyId = crypto.randomBytes(8)
  const pub = Buffer.from(`untrusted comment: test\n${Buffer.concat([Buffer.from('Ed'), keyId, raw]).toString('base64')}\n`).toString('base64')
  const file = Buffer.from('installer bytes')
  const sig = crypto.sign(null, file, privateKey)
  const comment = 'timestamp:1\tfile:a.exe\tversion:1.2.3'
  const global = crypto.sign(null, Buffer.concat([sig, Buffer.from(comment)]), privateKey)
  const sigText = `untrusted comment: x\n${Buffer.concat([Buffer.from('Ed'), keyId, sig]).toString('base64')}\ntrusted comment: ${comment}\n${global.toString('base64')}\n`
  assert.deepEqual(checkSignature({ pubkey: pub, signature: Buffer.from(sigText).toString('base64'), file, version: '1.2.3' }), [])
  assert.ok(checkSignature({ pubkey: pub, signature: Buffer.from(sigText).toString('base64'), file: Buffer.from('other'), version: '1.2.3' }).length > 0)
})

test('checkSameKey refuses a new key unless --new-key', () => {
  const conf = (pubkey: string) => ({ plugins: { updater: { pubkey } } })
  assert.deepEqual(checkSameKey(KEY_A, conf(KEY_A), 'v0.4.0', false), [])
  assert.deepEqual(checkSameKey(KEY_A, conf(` ${KEY_A}\n`), 'v0.4.0', false), [])
  assert.match(checkSameKey(KEY_B, conf(KEY_A), 'v0.4.0', false)[0], /not the one in v0.4.0.*--new-key/)
  assert.deepEqual(checkSameKey(KEY_B, conf(KEY_A), 'v0.4.0', true), [])
  // 0.3.0 had no updater, and a placeholder never shipped.
  assert.deepEqual(checkSameKey(KEY_A, { version: '0.3.0' }, 'v0.3.0', false), [])
  assert.deepEqual(checkSameKey(KEY_A, null, 'v0.3.0', false), [])
  assert.deepEqual(checkSameKey(KEY_A, conf(PUBKEY_PLACEHOLDER), 'v0.3.0', false), [])
})

test('tagAction', () => {
  assert.equal(tagAction('v0.4.0', null, false, false), 'create')
  assert.throws(() => tagAction('v0.4.0', null, true, false), /already exists/)
  assert.throws(() => tagAction('v0.4.0', { isPrerelease: false, isDraft: false }, true, false), /already exists/)
  // A draft from a failed run: tell how to delete it.
  assert.throws(() => tagAction('v0.4.0', { isPrerelease: false, isDraft: true }, false, false), /draft release v0.4.0 exists.*\n.*gh release delete v0.4.0 --repo juthrbog\/poe2-craft-helper --yes/s)
  assert.throws(() => tagAction('t1', { isPrerelease: false, isDraft: true }, false, true), /draft release t1/)
  assert.equal(tagAction('t1', { isPrerelease: true, isDraft: true }, false, true), 'delete')
  assert.equal(tagAction('t1', { isPrerelease: true, isDraft: false }, true, true), 'delete')
  assert.throws(() => tagAction('t1', { isPrerelease: false, isDraft: false }, true, true), /not a prerelease/)
  assert.throws(() => tagAction('t1', null, true, true), /has no release/)
})

test('buildLatestJson has both Windows keys and an RFC 3339 date', () => {
  const j = buildLatestJson({ version: '0.4.0', notes: 'Notes', pubDate: new Date('2026-12-14T10:00:00Z'), signature: 'c2lnbmF0dXJl\n', url: 'https://x/y.exe' })
  assert.deepEqual(j, {
    version: '0.4.0',
    notes: 'Notes',
    pub_date: '2026-12-14T10:00:00.000Z',
    platforms: {
      'windows-x86_64-nsis': { signature: 'c2lnbmF0dXJl', url: 'https://x/y.exe' },
      'windows-x86_64': { signature: 'c2lnbmF0dXJl', url: 'https://x/y.exe' },
    },
  })
  assert.ok(!Number.isNaN(Date.parse(j.pub_date)))
})

test('checkUpdaterConfig accepts the production config', () => {
  assert.deepEqual(checkUpdaterConfig(GOOD_CONF, GOOD_RELEASE), [])
})

test('checkUpdaterConfig finds problems', () => {
  const has = (conf: unknown, re: RegExp, release: unknown = GOOD_RELEASE) =>
    assert.ok(checkUpdaterConfig(conf, release).some((p) => re.test(p)), `expected ${re}`)
  has({}, /no plugins.updater/)
  has(withConf((u) => { u.pubkey = PUBKEY_PLACEHOLDER }), /pubkey/)
  has(withConf((u) => { u.pubkey = '' }), /pubkey/)
  has(withConf((u) => { u.pubkey = 'bm90IGEga2V5' }), /pubkey: .*minisign/)
  has(withConf((u) => { u.endpoints = ['http://127.0.0.1:8765/latest.json', UPDATER_ENDPOINT] }), /not https/)
  has(withConf((u) => { u.endpoints = ['https://example.com/latest.json'] }), /does not contain/)
  has(withConf((u) => { u.endpoints = [] }), /empty/)
  has(withConf((u) => { delete u.requireSignedVersion }), /requireSignedVersion/)
  has(withConf((u) => { u.dangerousInsecureTransportProtocol = true }), /dangerousInsecureTransportProtocol/)
  has(withConf((u) => { u.windows = { installMode: 'passive', dangerousFoo: 1 } }), /windows.dangerousFoo/)
  has(GOOD_CONF, /createUpdaterArtifacts/, {})
  has(GOOD_CONF, /createUpdaterArtifacts/, { bundle: { createUpdaterArtifacts: 'v1Compatible' } })
  has(GOOD_CONF, /must not change plugins/, { ...GOOD_RELEASE, plugins: { updater: { dangerousInsecureTransportProtocol: true } } })
})

test('the repository release config turns on updater artifacts', () => {
  const file = path.join(import.meta.dirname, '..', 'src-tauri', 'tauri.release.conf.json')
  if (!fs.existsSync(file)) return
  const release = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(release.bundle?.createUpdaterArtifacts, true)
  const conf = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'src-tauri', 'tauri.conf.json'), 'utf8'))
  // Dev builds ("npm run build-app") must work without the signing key.
  assert.notEqual(conf.bundle?.createUpdaterArtifacts, true)
})

test('isInside', () => {
  const root = path.resolve('/repo')
  assert.ok(isInside(path.join(root, 'a.key'), root))
  assert.ok(isInside(root, root))
  assert.ok(!isInside(path.resolve('/repo2/a.key'), root))
  assert.ok(!isInside(path.resolve('/other/a.key'), root))
})

test('signingKey picks the key source', () => {
  const home = path.resolve('/home/me')
  const root = path.resolve('/repo')
  const homeKey = path.join(home, '.tauri', 'poe2-craft-helper.key')
  const exists = (files: string[]) => (p: string) => files.includes(p)

  assert.deepEqual(signingKey({}, home, root, exists([homeKey])), { value: homeKey, source: `file ${homeKey}` })
  assert.throws(() => signingKey({}, home, root, exists([])), /No signing key/)
  assert.equal(signingKey({ TAURI_SIGNING_PRIVATE_KEY: 'dW50cnVzdGVk' }, home, root, exists([homeKey])).value, 'dW50cnVzdGVk')
  const other = path.resolve('/keys/k.key')
  assert.equal(signingKey({ TAURI_SIGNING_PRIVATE_KEY: other }, home, root, exists([other])).value, other)
  const inRepo = path.join(root, 'k.key')
  assert.throws(() => signingKey({ TAURI_SIGNING_PRIVATE_KEY: inRepo }, home, root, exists([inRepo])), /inside the repository/)
  assert.throws(() => signingKey({}, root, root, exists([path.join(root, '.tauri', 'poe2-craft-helper.key')])), /inside the repository/)
  assert.equal(signingKey({ TAURI_SIGNING_PRIVATE_KEY: '' }, home, root, exists([homeKey])).value, homeKey)
})

test('releaseCommands for a normal release', () => {
  const cmds = releaseCommands({ tag: 'v0.4.0', version: '0.4.0', sha: 'abc123', notesFile: 'notes.md', prerelease: false, files: ['a.exe', 'a.exe.sig', 'latest.json'] })
  assert.deepEqual(cmds[0], ['release', 'create', 'v0.4.0', '--repo', 'juthrbog/poe2-craft-helper', '--draft', '--target', 'abc123', '--title', 'PoE2 Craft Helper 0.4.0', '--notes-file', 'notes.md'])
  assert.deepEqual(cmds.slice(1, 4).map((c) => c[3]), ['a.exe', 'a.exe.sig', 'latest.json'])
  for (const c of cmds.slice(1, 4)) assert.deepEqual(c.slice(0, 3), ['release', 'upload', 'v0.4.0'])
  assert.deepEqual(cmds[4], ['release', 'edit', 'v0.4.0', '--repo', 'juthrbog/poe2-craft-helper', '--draft=false', '--latest'])
  assert.equal(cmds.length, 5)
})

test('releaseCommands for a prerelease never marks it Latest', () => {
  const cmds = releaseCommands({ tag: 'v0.4.0-test.1', version: '0.4.0', sha: 'abc', notesFile: null, prerelease: true, files: ['a.exe', 'a.exe.sig', 'latest.json'] })
  assert.ok(cmds[0].includes('--prerelease'))
  assert.ok(cmds[0].includes('--latest=false'))
  assert.ok(cmds[0].includes('--notes'))
  assert.deepEqual(cmds.at(-1), ['release', 'edit', 'v0.4.0-test.1', '--repo', 'juthrbog/poe2-craft-helper', '--draft=false', '--prerelease', '--latest=false'])
  assert.ok(!cmds.flat().includes('--latest'))
})

test('readVersions reads a temp repo', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poe2ch-ver-'))
  try {
    fs.mkdirSync(path.join(dir, 'src-tauri'))
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '1.2.3' }))
    fs.writeFileSync(path.join(dir, 'src-tauri', 'Cargo.toml'), '[package]\nversion = "1.2.3"\n')
    fs.writeFileSync(path.join(dir, 'src-tauri', 'tauri.conf.json'), JSON.stringify({ version: '1.2.4' }))
    assert.deepEqual(readVersions(dir), { packageJson: '1.2.3', cargoToml: '1.2.3', tauriConf: '1.2.4' })
    assert.throws(() => checkVersions(readVersions(dir)), /do not match/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
