import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { loadData } from '../src/data.ts'
import { buildView } from '../app/view.ts'
import type { AppData, PanelView } from '../app/view.ts'
import { esc, FOOTER_NOTE, onItemText, renderError, renderLoading, renderPanel, tierClass } from '../app/ui.ts'
import type { FamilyView } from '../app/view.ts'

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8')
const d = loadData()
const data: AppData = { pages: d.pages, bases: d.bases, pageMods: (p) => d.loadPageMods(p) }

test('esc escapes HTML special characters', () => {
  assert.equal(esc(`<b a="1">'&'</b>`), '&lt;b a=&quot;1&quot;&gt;&#39;&amp;&#39;&lt;/b&gt;')
  assert.equal(esc(null), '')
  assert.equal(esc(42), '42')
})

test('tierClass', () => {
  assert.equal(tierClass(1), 't1')
  assert.equal(tierClass(2), 't2')
  assert.equal(tierClass(3), 't3')
  assert.equal(tierClass(9), 'tlow')
})

test('renderPanel: real 1.0 belt', () => {
  const html = renderPanel(buildView(fixture('real-1.0-rare-belt-advanced.txt'), data))
  assert.match(html, /<div class="base">Rawhide Belt<\/div>/)
  assert.match(html, /<div class="name">Gloom Harness<\/div>/)
  assert.match(html, /Belts · Rare · ilvl 51/)
  assert.match(html, /poe2db page: <span class="page">Belts<\/span>/)
  assert.match(html, /Prefixes 1\/3 · Suffixes 3\/3/)
  assert.match(html, /\[on item: Studded T9\]/)
  assert.match(html, /\[on item: of the Yeti T5\]/)
  assert.match(html, /<button type="button" class="pool active" data-pool="normal"[^>]*>Normal<\/button>/)
  assert.match(html, /data-pool="essence"[^>]*>Essence<\/button>/)
  assert.match(html, /<h2>Prefixes <span class="count">\d+<\/span><\/h2>/)
  assert.match(html, /<h2>Suffixes <span class="count">\d+<\/span><\/h2>/)
  assert.match(html, /class="fam on-item" data-row="prefix-\d+"/)
  assert.match(html, /<span class="badge (t\d|tlow)">T\d+<\/span>/)
  assert.match(html, /<span class="w">~\d+<\/span>/)
  assert.match(html, /<div class="tier above">/, 'greyed tiers above the item level')
  assert.match(html, /<div class="tier mine">.*?Studded/, 'the tier on the item is highlighted')
  assert.match(html, /<div class="tiers" hidden>/)
  assert.match(html, /data-action="close"/)
  assert.ok(html.includes(FOOTER_NOTE))
  assert.match(html, /Esc to close/)
  assert.doesNotMatch(html, /undefined|null|NaN/)
})

test('renderPanel: armour shows unmatched mods and multi-line stats', () => {
  const html = renderPanel(buildView(fixture('rare-body-armour-str.txt'), data))
  assert.match(html, /Soldier Cuirass/)
  assert.match(html, /Prefixes 3\/3 · Suffixes 3\/3/)
  assert.match(html, /<div class="unmatched"><div>On the item but not in the list\. These still use a slot:<\/div><ul><li>suffix &quot;of the Essence&quot;/)
  // Hybrid mods show their lines with <br>.
  assert.match(html, /to Armour<br>/)
  assert.match(html, /data-pool="desecrated"/)
})

test('renderPanel escapes item text', () => {
  const evil = 'Item Class: Belts\nRarity: Rare\n<img src=x onerror=alert(1)>\nRawhide Belt\n--------\nItem Level: 51\n'
  const html = renderPanel(buildView(evil, data))
  assert.ok(!html.includes('<img'), 'no raw tag from the item text')
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/)

  const fake: PanelView = {
    kind: 'result',
    header: { baseType: '<b>', name: null, itemClass: 'A&B', rarity: 'Rare', itemLevel: 1, page: 'P"Q', prefixes: null, suffixes: null, slotsEstimated: false },
    pool: 'normal',
    pools: [
      { id: 'normal', label: 'Normal', prefixes: 1, suffixes: 0, active: true },
      { id: 'x"y', label: '<i>', prefixes: 1, suffixes: 0, active: false },
    ],
    notes: ['<script>'],
    prefixes: [
      {
        id: 'prefix-0',
        family: 'F<',
        type: 'prefix',
        best: { tier: 1, name: '<n>', level: 1, text: 'a<b\nc>d', weight: 5, onItem: false, aboveIlvl: false },
        tiers: [{ tier: 1, name: '<n>', level: 1, text: 'a<b\nc>d', weight: 5, onItem: false, aboveIlvl: false }],
        onItem: { name: '<o>', tier: null },
      },
    ],
    suffixes: [],
    unmatched: ['<u>'],
    unmatchedNote: '<note>',
  }
  const h = renderPanel(fake)
  for (const raw of ['<b>', '<i>', '<script>', '<n>', 'a<b', 'c>d', '<o>', '<u>', '<note>', 'x"y', 'P"Q', 'F<', 'A&B']) {
    assert.ok(!h.includes(raw), `raw ${raw} must be escaped`)
  }
  assert.match(h, /Prefixes \? · Suffixes \?/)
  assert.match(h, /\[on item: &lt;o&gt;\]/)
  assert.match(h, /None at this item level\./)
})

test('renderPanel: error and loading views', () => {
  const noItem = renderPanel(buildView('', data))
  assert.match(noItem, /No item text on the clipboard\. Hover an item in game and press Alt\+D\./)
  assert.match(noItem, /data-action="close"/)

  const loading = renderPanel(buildView(fixture('real-1.0-rare-belt-advanced.txt'), { ...data, pageMods: () => undefined }))
  assert.match(loading, /Rawhide Belt/)
  assert.match(loading, /Loading…/)

  assert.match(renderLoading(), /Loading…/)

  const err = renderError('Bad <thing> & more', 'Oops')
  assert.match(err, /<div class="error-title">Oops<\/div>/)
  assert.match(err, /Bad &lt;thing&gt; &amp; more/)
  assert.match(err, /Not affiliated with or endorsed by Grinding Gear Games/)
})

test('renderPanel: header, pools and footer stay outside the scrolling body', () => {
  const html = renderPanel(buildView(fixture('real-1.0-rare-belt-advanced.txt'), data))
  const bodyStart = html.indexOf('<div class="body">')
  assert.ok(bodyStart > 0)
  assert.ok(html.indexOf('<header class="hdr">') < bodyStart, 'header before body')
  assert.ok(html.indexOf('<nav class="pools"') < bodyStart, 'pool switch before body')
  assert.ok(html.indexOf('data-action="close"') < bodyStart, 'close button before body')
  assert.ok(html.indexOf('<section class="sec">') > bodyStart, 'sections inside body')
  assert.ok(html.indexOf('<footer class="foot">') > bodyStart)
  assert.match(renderError('x'), /<div class="body"><div class="error">/)
})

test('renderPanel: tier names carry the full name as a tooltip', () => {
  const html = renderPanel(buildView(fixture('rare-body-armour-str.txt'), data, 'perfect_essence'))
  assert.match(html, /<span class="tname" title="Perfect Essence of [^"]+">Perfect Essence of /)
  assert.doesNotMatch(html, /<div class="row"[^>]*title="[^"]*\bfamily\b/)
})

test('onItemText: plain item text without mod names', () => {
  const fam = (name: string, tier: number | null) => ({ onItem: { name, tier } }) as FamilyView
  assert.equal(onItemText(fam('Studded', 9)), '[on item: Studded T9]')
  assert.equal(onItemText(fam('Studded', null)), '[on item: Studded]')
  assert.equal(onItemText(fam('?', 4)), '[on item: T4]')
  assert.equal(onItemText(fam('?', null)), '[on item]')
  assert.equal(onItemText(fam('', null)), '[on item]')
  assert.equal(onItemText({ onItem: null } as FamilyView), '')
  const jewel = renderPanel(buildView(fixture('plain-rare-jewel.txt'), data))
  assert.doesNotMatch(jewel, /on item: \?/)
})

test('footer shows the data line, escaped', () => {
  const view = buildView(fixture('real-1.0-rare-belt-advanced.txt'), data)
  const html = renderPanel(view, 'Data: 2026-12-13 · poe2db 1.0.0 · bundled')
  assert.match(html, /<div class="data-line">Data: 2026-12-13 · poe2db 1\.0\.0 · bundled<\/div>/)
  assert.ok(!renderPanel(view).includes('data-line'))
  assert.match(renderError('x', 'Oops', '<b>'), /<div class="data-line">&lt;b&gt;<\/div>/)
})
