#!/usr/bin/env node
/*
 * ANAS — cr3.followup panel harness (the items that fell between the cr3 fix
 * lanes, 2026-11-14).
 *
 * Loads the REAL panel sources in a vm sandbox (the cr3-datasets harness's
 * permissive Ext stub) and checks:
 *
 *   • Item 2, Scrubs (69-scrubs.js) renders what the self-heal lane returns:
 *     a scrub whose checksum pass has no verdict (`btrfsUnproven`) never
 *     reads clean and keeps Rewrite parity / Reconcile mirror dark; the
 *     not-examined codes `no-checksum` and `write-unconfirmed`; a repaired
 *     block whose post-check was skipped; `array-rebuilds-rot`'s own
 *     sentence on the restore list; a `scrub-unproven` refusal; a mirror
 *     reconcile's `writtenAt`; and the writing verbs gated on an `unknown`
 *     (or unreadable) AHR pool state. Every daemon string is encoded.
 *   • Item 3, Import (33-pool-import.js): `unreadableEntries` are shown,
 *     encoded, and an empty importable list beside them never reads "No
 *     importable pools found" alone.
 *   • Item 4: ONE panel `isComposableDisk`, answering exactly what the shared
 *     `isComposableDisk` answers over the shared tests' table of disks.
 *
 *   node packages/pve-integration/test/cr3-followup.harness.mjs
 *
 * Exit 0 = all checks pass; exit 1 prints the failures.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { isComposableDisk as sharedIsComposableDisk, SELFHEAL_ARRAY_REBUILDS_ROT, SELFHEAL_NO_CHECKSUM, SELFHEAL_NOT_EXAMINED_REASONS, SELFHEAL_RUN_STOPPED, SELFHEAL_WRITE_UNCONFIRMED } from '@anas/shared'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = join(HERE, '..', 'src')

let checks = 0
const failures = []
function ok(name, cond, detail) {
  checks++
  if (!cond) { failures.push(detail === undefined ? name : `${name} — ${detail}`) }
}

function htmlEncode(v) {
  return String(v).replace(/&/g, '&amp;').replace(/>/g, '&gt;').replace(/</g, '&lt;').replace(/"/g, '&quot;')
}

function permissive() {
  const fn = function () { return proxy }
  const proxy = new Proxy(fn, {
    get(_t, key) {
      if (key === Symbol.toPrimitive) { return () => '' }
      if (key === 'then') { return undefined }
      if (key === 'String') { return { htmlEncode } }
      return proxy
    },
    apply() { return proxy },
    construct() { return proxy },
  })
  return proxy
}

function loadUi(files, ext) {
  const doc = {
    hidden: false,
    head: { appendChild() {} },
    addEventListener() {},
    removeEventListener() {},
    getElementById: () => null,
    getElementsByTagName: () => [{ appendChild() {} }],
    createTextNode: text => ({ text }),
    createElement: () => ({ style: {}, appendChild() {}, setAttribute() {} }),
  }
  const win = { document: doc }
  const sandbox = {
    window: win,
    document: doc,
    Ext: ext || permissive(),
    console,
    Promise,
    Date,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
  }
  for (const file of files)
    vm.runInNewContext(readFileSync(join(SRC, file), 'utf8'), sandbox, { filename: file })
  return win.ANAS
}

/** A daemon string that must reach the page as text. */
const XSS = '<img src=x onerror=alert(1)>'
const XSS_ENC = '&lt;img src=x onerror=alert(1)&gt;'

/** A grid record stand-in. */
function rec(fields) {
  return { get: k => fields[k], store: null }
}

function button() {
  const b = { disabled: false, text: '', tip: null }
  b.setDisabled = (d) => { b.disabled = !!d }
  b.setText = (x) => { b.text = x }
  b.setIconCls = () => {}
  b.setTooltip = (x) => { b.tip = x }
  return b
}

function panelWin(id) {
  const panel = { html: '', setHidden() {}, update(h) { panel.html = h } }
  return { panel, win: { down: q => (q === id ? panel : null) } }
}

// ===========================================================================
// Item 2 — Scrubs
// ===========================================================================
{
  const ANAS = loadUi(['00-core.js', '10-api.js', '69-schedules-common.js', '69-scrubs.js'])
  const S = ANAS.scrubs || {}
  const hooks = ['scrubRow', 'renderLastScrub', 'updateButtons', 'showRepairResult', 'showMirrorResult', 'showParityResult', 'updateRepairButton', 'updateParityButton', 'fileOutcome']
  ok('scrubs: the cr3.followup hooks are reachable', hooks.every(k => typeof S[k] === 'function'), hooks.filter(k => typeof S[k] !== 'function').join(', '))

  // ---- the panel's code spellings are the shared ones -------------------------
  const codes = S.notExaminedCodes || {}
  ok('scrubs: the panel\'s not-examined codes are exactly the shared SELFHEAL_NOT_EXAMINED_REASONS',
    JSON.stringify(Object.keys(codes).sort()) === JSON.stringify([...SELFHEAL_NOT_EXAMINED_REASONS].sort()),
    `${JSON.stringify(Object.keys(codes).sort())} vs ${JSON.stringify([...SELFHEAL_NOT_EXAMINED_REASONS].sort())}`)
  const scrubsSrc = readFileSync(join(SRC, '69-scrubs.js'), 'utf8')
  for (const [name, value] of [['RUN_STOPPED', SELFHEAL_RUN_STOPPED], ['WRITE_UNCONFIRMED', SELFHEAL_WRITE_UNCONFIRMED], ['NO_CHECKSUM', SELFHEAL_NO_CHECKSUM], ['ARRAY_REBUILDS_ROT', SELFHEAL_ARRAY_REBUILDS_ROT]])
    ok(`scrubs: var ${name} spells the shared '${value}'`, scrubsSrc.includes(`var ${name} = '${value}';`))
  ok('scrubs: var SCRUB_UNPROVEN spells the shared reason code', scrubsSrc.includes('var SCRUB_UNPROVEN = \'scrub-unproven\';'))

  const ahrState = extra => ({ target: { kind: 'ahr', pool: 'ahr0' }, enabled: true, cadence: 'monthly', mechanism: 'anas-scrub-timer', lastScrub: null, phases: ['md-parity', 'btrfs-checksums'], ...extra })
  const scrubJob = result => ({ ahr0: { at: 1, result: { scrubbed: 'ahr0', btrfsErrors: null, checkedArrays: 2, ...result } } })
  const healthy = { ahr0: 'healthy' }

  if (typeof S.scrubRow === 'function' && typeof S.renderLastScrub === 'function') {
    // ---- (a) btrfsUnproven: never clean -----------------------------------------
    const unprovenRow = S.scrubRow(ahrState({}), scrubJob({ btrfsUnproven: `a scrub was already running ${XSS}` }), {}, healthy)
    ok('(a) the row carries btrfsUnproven from the newest completed scrub', /already running/.test(String(unprovenRow.btrfsUnproven)))
    const cell = S.renderLastScrub(null, {}, rec(unprovenRow))
    ok('(a) the Last scrub cell says "checksum pass: no verdict"', /checksum pass: no verdict/.test(cell), cell)
    ok('(a) ...with the daemon\'s reason, encoded', cell.includes(XSS_ENC) && !cell.includes('<img'), cell)
    ok('(a) ...never the clean-shaped "md keeps no completion record" line', !/md keeps no completion record/.test(cell), cell)
    const cleanRow = S.scrubRow(ahrState({}), scrubJob({}), {}, healthy)
    ok('(a) a scrub WITH a verdict carries no unproven mark', cleanRow.btrfsUnproven === null)
    ok('(a) ...and its cell has no "no verdict"', !/no verdict/.test(S.renderLastScrub(null, {}, rec(cleanRow))))
    // Parity rows beside an unproven pass: the tip never claims the data is intact.
    const parityRow = { ...unprovenRow, parity: [{ band: 'ahr0-r1', bandIndex: 1, mismatchCnt: 3, level: 'raid5' }] }
    const pcell = S.renderLastScrub(null, {}, rec(parityRow))
    ok('(a) the parity tip on an unproven pass does not say the checksum scrub found no corrupt files', !/found no corrupt\s+files/.test(pcell) && /no\s+verdict/.test(pcell), pcell)
  }

  // ---- (a+) an unproven pass never displaces earlier findings ----------------
  if (typeof S.latestScrubByPool === 'function') {
    const job = (id, at, status, result) => ({ id, operation: 'ahr.scrub', status, completedAt: at, createdAt: at, result, detail: { pool: 'ahr0' } })
    const finding = { path: '/mnt/anas-ahr/ahr0/@data/f', inode: 7, badBlocks: [3] }
    const FOUND = job('j1', '2026-11-10T00:00:00.000Z', 'completed', { scrubbed: 'ahr0', btrfsErrors: 'csum=1', checkedArrays: 2, findings: [finding] })
    const UNPROVEN = job('j2', '2026-11-12T00:00:00.000Z', 'completed', { scrubbed: 'ahr0', btrfsErrors: null, checkedArrays: 2, btrfsUnproven: 'a scrub was already running', bandsSkipped: [{ band: 'ahr0-r2', reason: 'froze' }] })
    const CLEAN = job('j3', '2026-11-13T00:00:00.000Z', 'completed', { scrubbed: 'ahr0', btrfsErrors: null, checkedArrays: 2 })
    const rowOf = jobs => S.scrubRow(ahrState({}), S.latestScrubByPool({ data: jobs }), {}, healthy)
    const held = rowOf([UNPROVEN, FOUND])
    ok('(a+) a newer unproven scrub keeps the earlier scrub\'s findings on the row', !!held.findings && held.findings.result.findings.length === 1)
    ok('(a+) ...and the row still says the newest pass had no verdict', held.btrfsUnproven === 'a scrub was already running')
    ok('(a+) ...with the newest pass\'s own phase-1 facts (its skipped band)', !!held.skipped && held.skipped[0].band === 'ahr0-r2')
    const heldCell = S.renderLastScrub(null, {}, rec(held))
    ok('(a+) the cell says both: no verdict, and the files', /checksum pass: no verdict/.test(heldCell) && /1 file with checksum errors/.test(heldCell), heldCell)
    ok('(a+) ...and the findings link says an earlier scrub found them', /an earlier AHR scrub found checksum errors/.test(heldCell), heldCell)
    const twice = rowOf([FOUND, UNPROVEN, job('j2b', '2026-11-12T12:00:00.000Z', 'completed', { ...UNPROVEN.result })])
    ok('(a+) two unproven passes in a row still keep the findings', !!twice.findings)
    const cleared = rowOf([FOUND, UNPROVEN, CLEAN])
    ok('(a+) control: a later scrub WITH a verdict still displaces them', cleared.findings === null && cleared.btrfsUnproven === null)
    const order = rowOf([FOUND, UNPROVEN])
    ok('(a+) the job order in the list does not matter', !!order.findings && order.btrfsUnproven !== null)
  }

  // ---- (i) the newest completed repair per pool (cr5.rr) ---------------------
  if (typeof S.latestRepairByPool === 'function') {
    const repair = (id, at, pool, counts) => ({
      id, operation: 'ahr.repair', status: 'completed',
      completedAt: at, createdAt: at,
      result: pool === null ? null : { pool, blocks: 1, repaired: 1, unrepairable: 0, aboveMd: 0, mappingAbort: 0, notExamined: 0, ...counts },
    })
    const NEWEST = repair('r2', '2026-11-14T00:00:00.000Z', 'ahr0', { repaired: 2 })
    const OLDER = repair('r1', '2026-11-12T00:00:00.000Z', 'ahr0', { repaired: 1 })
    const byPool = S.latestRepairByPool({ data: [OLDER, NEWEST] })
    ok('(i) the newest completed repair wins, whatever its position in the list',
      !!byPool.ahr0 && byPool.ahr0.job.id === 'r2' && byPool.ahr0.value.repaired === 2, JSON.stringify(byPool.ahr0))
    ok('(i) ...and its entry carries the job time the panel compares',
      !!byPool.ahr0 && byPool.ahr0.at === Date.parse('2026-11-14T00:00:00.000Z'))
    const failed = S.latestRepairByPool({ data: [{ ...NEWEST, id: 'rf', status: 'failed' }] })
    ok('(i) a failed repair names no pool', !failed.ahr0, JSON.stringify(failed))
    const resultless = S.latestRepairByPool({ data: [repair('rx', '2026-11-14T00:00:00.000Z', null)] })
    ok('(i) a resultless repair names no pool', !resultless.ahr0, JSON.stringify(resultless))
    const scrubs = S.latestRepairByPool({ data: [{ id: 's1', operation: 'ahr.scrub', status: 'completed', completedAt: '2026-11-14T00:00:00.000Z', result: { scrubbed: 'ahr0', repaired: 9 } }] })
    ok('(i) a scrub is not a repair', !scrubs.ahr0, JSON.stringify(scrubs))
  }

  // ---- (j) the last repair leads the result it already produced (cr5.rr) -----
  if (typeof S.showRepairResult === 'function') {
    const panel = { html: '', setHidden() {}, update(h) { panel.html = h } }
    const win = { down: q => (q === '#repairResult' ? panel : null) }
    S.showRepairResult(win, { status: 'completed', result: { pool: 'ahr0', blocks: 3, repaired: 1, unrepairable: 1, aboveMd: 0, mappingAbort: 0, notExamined: 1, files: [] } },
      'This is the last repair; it ended 2026-11-11 00:00.')
    ok('(j) a reopened result leads with "This is the last repair"', /^This is the last repair; it ended/.test(panel.html), panel.html)
    ok('(j) ...and the five-bucket counts follow on the next line',
      /<br>1 repaired · 1 unrepairable · 0 above md · 0 not corrupt at the mapped location · 1 not examined \(of 3 4 KiB block\(s\)\)/.test(panel.html), panel.html)

    // A repair row for a path this window does not list is skipped, not an error.
    let threw = null
    const grid = { getStore: () => ({ findExact: () => -1, getAt: () => ({ set() {} }) }) }
    const win2 = { down: q => (q === '#repairResult' ? panel : (q === '#findingsGrid' ? grid : null)) }
    try {
      S.showRepairResult(win2, { status: 'completed', result: { pool: 'ahr0', blocks: 1, repaired: 1, unrepairable: 0, aboveMd: 0, mappingAbort: 0, notExamined: 0,
        files: [{ path: '/mnt/anas-ahr/ahr0/not-listed.bin', blocks: [{ block: 1, outcome: 'repaired', reason: 'repaired' }] }] } })
    } catch (e) { threw = e }
    ok('(j) a result naming a path the window does not list does not throw', threw === null, threw && String(threw))
  }

  // ---- (k) the row says a repair since the findings (cr5.rr) -----------------
  if (typeof S.latestRepairByPool === 'function' && typeof S.scrubRow === 'function') {
    const finding = { path: '/mnt/anas-ahr/ahr0/@data/f', inode: 7, badBlocks: [3] }
    const scrubAt = '2026-11-10T00:00:00.000Z'
    const findings = { ahr0: { at: Date.parse(scrubAt), result: { scrubbed: 'ahr0', findings: [finding] } } }
    const repairJob = (at, counts) => ({
      id: 'rp', operation: 'ahr.repair', status: 'completed', completedAt: at, createdAt: at,
      result: { pool: 'ahr0', blocks: 3, repaired: 1, unrepairable: 1, aboveMd: 0, mappingAbort: 0, notExamined: 1, files: [], ...counts },
    })
    const rowOf = (repairs, entry) => S.scrubRow(ahrState({}), entry || findings, {}, healthy,
      repairs ? S.latestRepairByPool({ data: repairs }) : null)
    const cellOf = row => S.renderLastScrub(null, {}, rec(row))

    const rowNewer = rowOf([repairJob('2026-11-11T00:00:00.000Z', {})])
    ok('(k) a repair newer than the shown scrub rides the row', !!rowNewer.repairSince)
    const cellNewer = cellOf(rowNewer)
    ok('(k) the findings cell appends the repair since, muted',
      /repair since: 1 repaired, 2 not repaired/.test(cellNewer) && /var\(--anas-muted/.test(cellNewer), cellNewer)
    ok('(k) ...with the five-bucket counts as its tooltip',
      /1 repaired · 1 unrepairable · 0 above md · 0 not corrupt at the mapped location · 1 not examined \(of 3 4 KiB block\(s\)\)/.test(cellNewer), cellNewer)
    ok('(k) the scrub\'s own finding count stays as it was', /1 file with checksum errors/.test(cellNewer), cellNewer)

    // All repaired: the "not repaired" clause drops.
    const rowAll = rowOf([repairJob('2026-11-11T00:00:00.000Z', { repaired: 2, unrepairable: 0, notExamined: 0 })])
    ok('(k) an all-repaired run says only "2 repaired"', /repair since: 2 repaired(?!,)/.test(cellOf(rowAll)), cellOf(rowAll))

    // Older than the findings: says nothing.
    const rowOlder = rowOf([repairJob('2026-11-09T00:00:00.000Z', {})])
    ok('(k) a repair older than the findings is not shown', rowOlder.repairSince === null && !/repair since/.test(cellOf(rowOlder)), cellOf(rowOlder))

    // Held findings: the time compared is the scrub that named them (heldFrom).
    const held = { ahr0: { at: Date.parse('2026-11-12T00:00:00.000Z'), heldFrom: Date.parse(scrubAt), result: { scrubbed: 'ahr0', findings: [finding] } } }
    ok('(k) held findings are compared against the scrub that named them',
      !!rowOf([repairJob('2026-11-11T00:00:00.000Z', {})], held).repairSince)

    // No repairs at all: the cell is exactly what it was.
    ok('(k) a pool with no repair keeps the findings cell as it was',
      !/repair since/.test(cellOf(rowOf(null))), cellOf(rowOf(null)))
  }

  // ---- (a)/(f) the band verbs are dark on an unproven pass -------------------
  if (typeof S.updateParityButton === 'function') {
    const bandWin = (extra, level) => {
      const items = { '#rewriteParity': button(), '#reconcileMirror': button() }
      const sel = [rec({ bandIndex: 1, level, mismatchCnt: 2 })]
      items['#parityGrid'] = { getSelection: () => sel }
      return { items, win: { down: id => items[id] || null, ...extra } }
    }
    const p = bandWin({ anasUnproven: `no state ${XSS}`, anasPoolState: 'healthy' }, 'raid5')
    S.updateParityButton(p.win, false)
    ok('(f) Rewrite parity is dark when the last checksum pass had no verdict', p.items['#rewriteParity'].disabled === true)
    ok('(f) ...and says why, with the daemon\'s reason encoded', /checksum pass delivered no verdict/.test(String(p.items['#rewriteParity'].tip)) && String(p.items['#rewriteParity'].tip).includes(XSS_ENC), String(p.items['#rewriteParity'].tip))
    const m = bandWin({ anasUnproven: 'canceled', anasPoolState: 'healthy' }, 'raid1')
    S.updateParityButton(m.win, false)
    ok('(f) Reconcile mirror is dark too', m.items['#reconcileMirror'].disabled === true && /no verdict/.test(String(m.items['#reconcileMirror'].tip)))
    const c = bandWin({ anasPoolState: 'healthy' }, 'raid5')
    S.updateParityButton(c.win, false)
    ok('(f) control: a proven pass and a healthy pool light Rewrite parity', c.items['#rewriteParity'].disabled === false, String(c.items['#rewriteParity'].tip))
    const u = bandWin({ anasPoolState: 'unknown' }, 'raid5')
    S.updateParityButton(u.win, false)
    ok('(h) Rewrite parity is dark on an unknown pool state, with the state as the reason', u.items['#rewriteParity'].disabled === true && /pool state: unknown/.test(String(u.items['#rewriteParity'].tip)), String(u.items['#rewriteParity'].tip))
  }

  // ---- (h) Repair gated on the pool state ------------------------------------
  if (typeof S.updateButtons === 'function') {
    const finding = { path: '/mnt/anas-ahr/ahr0/@data/f', inode: 7, badBlocks: [3] }
    const grid = (r) => {
      const items = { '#scrubToggle': button(), '#scrubRun': button(), '#scrubStop': button(), '#scrubRepair': button() }
      return { items, down: id => items[id] || null, getSelection: () => [r], getStore: () => ({ each: (f) => { f(r) } }) }
    }
    const withState = states => rec(S.scrubRow(ahrState({}), scrubJob({ btrfsErrors: 'csum=1', findings: [finding] }), {}, states))
    const gu = grid(withState({ ahr0: 'unknown' }))
    S.updateButtons(gu)
    ok('(h) Repair is disabled when the pool state is unknown', gu.items['#scrubRepair'].disabled === true)
    ok('(h) ...with the state as the reason', /pool state: unknown/.test(String(gu.items['#scrubRepair'].tip)), String(gu.items['#scrubRepair'].tip))
    const gn = grid(withState(null))
    S.updateButtons(gn)
    ok('(h) Repair is disabled when GET /ahr could not be read', gn.items['#scrubRepair'].disabled === true && /could not be read/.test(String(gn.items['#scrubRepair'].tip)), String(gn.items['#scrubRepair'].tip))
    const gh = grid(withState({ ahr0: 'healthy' }))
    S.updateButtons(gh)
    ok('(h) control: a healthy pool with a repairable finding lights Repair', gh.items['#scrubRepair'].disabled === false, String(gh.items['#scrubRepair'].tip))

    // The findings window's own Repair button reads the same gate.
    const winFor = (state) => {
      const btn = button()
      const sel = [rec({ path: '/f', inode: 7, blocks: 1, blockArray: [3], missing: false, outsideMount: false, unidentified: false, compressed: false })]
      const fg = { getSelection: () => sel }
      return { btn, win: { anasPoolState: state, down: id => (id === '#repairFromParity' ? btn : (id === '#findingsGrid' ? fg : null)) } }
    }
    if (typeof S.updateRepairButton === 'function') {
      const wu = winFor('unknown')
      S.updateRepairButton(wu.win)
      ok('(h) the findings window\'s Repair is dark on an unknown pool state', wu.btn.disabled === true && /pool state: unknown/.test(String(wu.btn.tip)), String(wu.btn.tip))
      const wh = winFor('healthy')
      S.updateRepairButton(wh.win)
      ok('(h) control: ...and lit on a healthy one with a ticked file', wh.btn.disabled === false)
    }
  }

  if (typeof S.showRepairResult === 'function') {
    const repair = (blocks, counts) => {
      const r = panelWin('#repairResult')
      S.showRepairResult(r.win, { status: 'completed', result: { pool: 'ahr0', blocks: blocks.length, repaired: 0, unrepairable: 0, aboveMd: 0, mappingAbort: 0, notExamined: 0, ...counts, files: [{ path: `/f${XSS}`, blocks }] } })
      return r.panel.html
    }
    // ---- (b) no-checksum ---------------------------------------------------------
    const nc = repair([{ block: 1, outcome: 'not-examined', reasonCode: 'no-checksum', reason: 'btrfs stores no checksum' }], { notExamined: 1 })
    ok('(b) no-checksum: "run a scrub" (cr3.heal.paths)', /1 block\(s\) were not examined, and nothing was written to them: btrfs keeps no checksum for them now: run a scrub, and repair from what it names\./.test(nc), nc)
    ok('(b) ...and no restore advice', !/[Rr]estore this file|from backup\./.test(nc), nc)
    const ncU = repair([{ block: 1, outcome: 'unrepairable', reasonCode: 'no-checksum', reason: 'x' }], { unrepairable: 1 })
    ok('(b) a no-checksum block in the unrepairable bucket earns no restore advice either', !/Restore this file from backup/.test(ncU), ncU)

    // ---- review R5 — inode-changed words true of both branches -------------------
    // (the stat-failed branch has no file at the path at all)
    const ic = repair([{ block: 1, outcome: 'not-examined', reasonCode: 'inode-changed', reason: '/f could not be stat\'ed' }], { notExamined: 1 })
    ok('review R5: inode-changed says the file the scrub named is no longer at this path', /1 block\(s\) were not examined, and nothing was written to them: the file the scrub named is no longer at this path: run a scrub, and repair from what it names\./.test(ic)
      && !/a different file is at this path/.test(ic), ic)

    // ---- (c) write-unconfirmed ---------------------------------------------------
    const wu = repair([{ block: 1, outcome: 'not-examined', reasonCode: 'write-unconfirmed', reason: 'dd exited 1' }], { notExamined: 1 })
    ok('(c) write-unconfirmed never reads "Nothing was written"', !/Nothing was written/.test(wu), wu)
    // cr3.heal.paths: the scrub is the confirmation, with both of its results said.
    ok('(c) ...it says the write could not be confirmed and what the scrub shows', /1 block\(s\) were written through md and the write could not be confirmed\. Run a scrub \(Scrubs → Run now\)\. If it no longer names them, the write landed\. If it names them again, run Repair from parity again once the AHR panel shows the band clean\. If the write fails again while the band shows clean, check that member(&#39;|')s SMART data in Disks \(the file(&#39;|')s Repair cell names it\)\./.test(wu), wu)
    ok('(c) ...and carries no restore advice', !/[Rr]estore this file|reason to restore/.test(wu), wu)
    const mix = repair([
      { block: 1, outcome: 'not-examined', reasonCode: 'write-unconfirmed', reason: 'dd exited 1' },
      { block: 2, outcome: 'not-examined', reasonCode: 'run-stopped', reason: 'a gate refused' },
    ], { notExamined: 2 })
    ok('(c) a mix: the run-stopped block keeps "nothing was written" with its own count', /1 block\(s\) were not examined, and nothing was written to them: the run stopped before a verdict: the tooltip on each file(&#39;|')s Repair cell says what to do\./.test(mix), mix)
    ok('(c) ...and the unconfirmed block its own sentence', /1 block\(s\) were written through md and the write could not be confirmed/.test(mix), mix)

    // ---- (d) postcheckSkipped ----------------------------------------------------
    const ps = repair([{ block: 4, outcome: 'repaired', reason: 'repaired', postcheckSkipped: `md took a recover ${XSS}` }], { repaired: 1 })
    ok('(d) a repaired block whose post-check was skipped: "run a scrub to confirm them"', /1 block\(s\) were written with bytes that match their stored checksum; the check after the write did not finish: .*\. Run a scrub \(Scrubs → Run now\) to confirm them: a confirmed block is no longer named\./.test(ps), ps)
    ok('(d) ...with the daemon\'s note, encoded', ps.includes(XSS_ENC) && !ps.includes('<img'), ps)
    const fileOutcome = typeof S.fileOutcome === 'function' ? S.fileOutcome : () => ({})
    const fo = fileOutcome({ path: '/f', blocks: [{ block: 4, outcome: 'repaired', reason: 'r', postcheckSkipped: 'recover' }] })
    ok('(d) the file\'s Repair cell reads "repaired; run a scrub to confirm" in warn, never ok', fo.text === '1 repaired; run a scrub to confirm' && fo.level === 'warn', JSON.stringify(fo))
    const fc = fileOutcome({ path: '/f', blocks: [{ block: 4, outcome: 'repaired', reason: 'r' }] })
    ok('(d) control: a confirmed repair stays ok', fc.level === 'ok' && fc.text === '1 repaired', JSON.stringify(fc))

    // ---- (e) array-rebuilds-rot --------------------------------------------------
    const rot = repair([{ block: 9, outcome: 'unrepairable', reasonCode: 'array-rebuilds-rot', reason: `/f block 9 fails its stored checksum ${XSS}. Restore the file from a backup if one exists.` }], { unrepairable: 1 })
    // cr3.sentences: the daemon's sentence IS the restore advice ("if one
    // exists"); the generic "Restore this file from backup" no longer rides
    // beside it and contradicts it.
    ok('(e) array-rebuilds-rot is on the restore list, in the daemon\'s words', /Restore the file from a backup if one exists/.test(rot) && !/Restore this file from backup/.test(rot), rot)
    ok('(e) ...with the daemon\'s sentence, encoded', /block 9 fails its stored checksum/.test(rot) && rot.includes(XSS_ENC) && !rot.includes('<img'), rot)
    // ---- (e2) above-md, the same evidence (cr3.sentences) -------------------------
    const amd = repair([{ block: 7, outcome: 'above-md', reason: `/f block 7 fails its stored checksum ${XSS}. Parity that agrees with bad data points to a cause above the disks: memory, the controller or software. Restore it from a backup if one exists. Nothing was written.` }], { aboveMd: 1 })
    ok('(e2) above-md is on the restore list, in the daemon\'s words', /block 7 fails its stored checksum/.test(amd) && /Restore it from a backup if one exists/.test(amd), amd)
    ok('(e2) ...encoded', amd.includes(XSS_ENC) && !amd.includes('<img'), amd)
    ok('(e2) ...with no panel-side copy of the sentence and no "Unrepairable:" label', !/implicates|Above md:|Unrepairable:/.test(amd), amd)
    const amdRot = repair([
      { block: 7, outcome: 'above-md', reason: 'above-md sentence for 7' },
      { block: 8, outcome: 'unrepairable', reasonCode: 'array-rebuilds-rot', reason: 'rot sentence for 8' },
      { block: 9, outcome: 'unrepairable', reason: 'two bad blocks in one stripe' },
    ], { aboveMd: 1, unrepairable: 2 })
    ok('(e2) a mix: both daemon sentences, and the generic restore line for the plain unrepairable block',
      /above-md sentence for 7/.test(amdRot) && /rot sentence for 8/.test(amdRot) && /Unrepairable: \/f.*\./.test(amdRot) && /The job(&#39;|')s PVE notification says what to restore, per file\./.test(amdRot), amdRot)

    // ---- D-27 (cr4.panels2): a bucket value this page does not know renders
    // as unknown, never as the alarm or the advice of a known value. The panel
    // and the daemon upgrade independently in a cluster, so the unknown value
    // standing in here is exactly what a newer daemon on the node sends.
    const stale = repair([{ block: 3, outcome: 'unrepairable', reasonCode: 'extent-gone-quietly', reason: 'The daemon from tomorrow explains it here.' }], { unrepairable: 1 })
    ok('D-27: an unknown reason code gets the "this page does not know" line', /This page does not know the result \(extent-gone-quietly\)\. Reload the page to read it\./.test(stale), stale)
    ok('D-27: ...and no restore pointer rides it', !/Unrepairable:|restore|notification/i.test(stale.replace(/This page does not know the result[^<]*/, '')), stale)
    ok('D-27: ...and the daemon sentence of an unknown code is not quoted as advice', !/explains it here/.test(stale), stale)
    const mixedStale = repair([
      { block: 1, outcome: 'unrepairable', reason: 'two bad blocks in one stripe' },
      { block: 2, outcome: 'unrepairable', reasonCode: 'extent-gone-quietly', reason: 'x' },
    ], { unrepairable: 2 })
    ok('D-27: a KNOWN plain block keeps its restore line beside the stale line',
      /Unrepairable: \/f.*\./.test(mixedStale) && /This page does not know the result/.test(mixedStale) && /The job(&#39;|')s PVE notification says what to restore, per file\./.test(mixedStale), mixedStale)
    const staleAmd = repair([{ block: 7, outcome: 'above-md', reasonCode: 'worse-than-rot', reason: 'The daemon\'s own restore sentence.' }], { aboveMd: 1 })
    ok('D-27: an unknown code on an above-md block quotes nothing and points at no restore',
      /This page does not know the result/.test(staleAmd) && !/restore sentence/.test(staleAmd) && !/notification/.test(staleAmd) && !/Unrepairable/.test(staleAmd), staleAmd)
    const staleNe = repair([{ block: 5, outcome: 'not-examined', reasonCode: 'quantum-flip', reason: 'r' }], { notExamined: 1 })
    ok('D-27: an unknown not-examined code never borrows "nothing was written to them"',
      !/nothing was written/.test(staleNe) && /This page does not know the result \(quantum-flip\)\. Reload the page to read it\./.test(staleNe), staleNe)
    const staleNeMix = repair([
      { block: 5, outcome: 'not-examined', reasonCode: 'run-stopped', reason: 'a gate refused' },
      { block: 6, outcome: 'not-examined', reasonCode: 'quantum-flip', reason: 'r' },
    ], { notExamined: 2 })
    ok('D-27: a KNOWN not-examined block keeps its own sentence and its own count',
      /1 block\(s\) were not examined, and nothing was written to them: the run stopped before a verdict/.test(staleNeMix) && /This page does not know the result/.test(staleNeMix), staleNeMix)
    const staleOc = repair([{ block: 6, outcome: 'extent-lost', reasonCode: 'array-rebuilds-rot', reason: 'r' }], { unrepairable: 1 })
    ok('D-27: an unknown outcome gets the stale line and no generic restore advice',
      /This page does not know the result/.test(staleOc) && !/Unrepairable/.test(staleOc), staleOc)
    // The known values keep their arms untouched (control).
    const knownCsum = repair([{ block: 1, outcome: 'unrepairable', reasonCode: 'csum-unreadable', reason: 'x' }], { unrepairable: 1 })
    ok('D-27: control: csum-unreadable keeps its own arm and no stale line',
      /could not be read, so nothing judged them/.test(knownCsum) && !/This page does not know the result/.test(knownCsum), knownCsum)
  }

  // ---- (f) scrub-unproven refusals; (g) writtenAt ---------------------------
  if (typeof S.showMirrorResult === 'function') {
    const pr = panelWin('#parityResult')
    ;(S.showParityResult || (() => {}))(pr.win, { status: 'completed', result: { band: 1, outcome: 'refused', reasonCode: 'scrub-unproven', reason: `refused: the fresh btrfs scrub's verdict could not be read ${XSS}`, mismatchBefore: 2, mismatchAfter: null } })
    ok('(f) Rewrite parity refused scrub-unproven: says the checksum scrub had no verdict', /delivered no verdict/.test(pr.panel.html), pr.panel.html)
    ok('(f) ...and the daemon\'s sentence, encoded', pr.panel.html.includes(XSS_ENC) && !pr.panel.html.includes('<img'), pr.panel.html)
    const mr = panelWin('#parityResult')
    S.showMirrorResult(mr.win, { status: 'completed', result: { band: 2, arm: 'scrub', outcome: 'refused', reasonCode: 'scrub-unproven', reason: `arm A, pass 1: the btrfs scrub's verdict could not be read ${XSS}`, passes: [], mismatchBefore: 3, mismatchAfter: null } })
    ok('(f) Reconcile mirror refused scrub-unproven: says the pass had no verdict', /no checksum verdict/.test(mr.panel.html), mr.panel.html)
    ok('(f) ...and the daemon\'s sentence, encoded', mr.panel.html.includes(XSS_ENC) && !mr.panel.html.includes('<img'), mr.panel.html)
    ok('(f) a refused arm-A run never says btrfs healed the band', !/healed the band/.test(mr.panel.html), mr.panel.html)
    const ma = panelWin('#parityResult')
    S.showMirrorResult(ma.win, { status: 'completed', result: { band: 2, arm: 'scrub', outcome: 'reconciled', passes: [{ corrected: 3, mismatchAfter: 0 }], mismatchBefore: 3, mismatchAfter: 0 } })
    ok('(f) control: a reconciled arm-A run still says it healed the band', /healed the band/.test(ma.panel.html), ma.panel.html)

    const wr = panelWin('#parityResult')
    S.showMirrorResult(wr.win, { status: 'completed', result: { band: 2, arm: 'compare', outcome: 'residual', reason: 'the check still counted 1', passes: [{ corrected: 0, mismatchAfter: 1 }], rowsDiffering: 4, rowsWritten: { leg0: 2, leg1: 1 }, writtenAt: [4096, 8192], mismatchBefore: 4, mismatchAfter: 1 } })
    ok('(g) a residual run names the rows it wrote, and how many more', /at md byte\(s\) 4096, 8192 and 1 more/.test(wr.panel.html), wr.panel.html)
    const wc = panelWin('#parityResult')
    S.showMirrorResult(wc.win, { status: 'completed', result: { band: 2, arm: 'compare', outcome: 'reconciled', passes: [], rowsWritten: { leg0: 1, leg1: 0 }, writtenAt: [4096], mismatchBefore: 1, mismatchAfter: 0 } })
    ok('(g) control: a reconciled run does not list them', !/at md byte/.test(wc.panel.html), wc.panel.html)
  }
}

// ===========================================================================
// Item 3 — Import: unreadable scan entries
// ===========================================================================
const settle = () => new Promise(r => setImmediate(r))
{
  let windowCfg = null
  const view = { emptyText: '', setEmptyText(h) { view.emptyText = h } }
  let loaded = null
  const igrid = { setLoading() {}, getStore: () => ({ loadData(d) { loaded = d } }), getView: () => view }
  const box = { html: '', hidden: true, update(h) { box.html = h }, setHidden(h) { box.hidden = !!h } }
  const win = { destroyed: false, destroying: false, show() {}, down: q => (q === '#importGrid' ? igrid : (q === '#importUnreadable' ? box : null)) }
  const Ext = {
    String: { htmlEncode },
    create: (cls, cfg) => {
      if (cls === 'Ext.window.Window') { windowCfg = cfg; return win }
      return cfg
    },
    on() {},
    un() {},
    Msg: { alert() {}, confirm() {} },
  }
  const ANAS = loadUi(['00-core.js', '10-api.js', '15-gfx.js', '30-pools.js', '33-pool-import.js'], Ext)
  ANAS.warn = () => {}
  ANAS.alertMsg = () => {}
  const scan = ANAS.pools && ANAS.pools.importScan
  ok('import: the scan door is reachable', typeof scan === 'function')
  const ENTRY = `the scan entry for '${XSS}' carries no pool id and cannot be imported from here`
  let answer = null
  ANAS.api.get = () => (answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer))

  // The window carries the notice above the grid.
  const action = (ANAS.pools.actions || ANAS.pools._actions || []).find(a => a.itemId === 'importPool')
  answer = { data: [] }
  if (action) {
    action.handler('n', {})
    await settle(); await settle()
  }
  const gridCfg = windowCfg && windowCfg.items && windowCfg.items[0]
  ok('import: the window docks a hidden "could not be read" notice above the grid', !!gridCfg && (gridCfg.dockedItems || []).some(d => d.itemId === 'importUnreadable' && d.dock === 'top' && d.hidden === true), JSON.stringify(gridCfg && gridCfg.dockedItems))
  ok('import: the grid claims nothing before the first scan answers', !!gridCfg && gridCfg.emptyText === '', gridCfg && gridCfg.emptyText)

  // Each scan below runs through the Import action itself (the window opens
  // and scans), so the checks read what an operator sees.
  const rescan = () => (action ? action.handler('n', {}) : (typeof scan === 'function' ? scan(win, 'n') : null))
  {
    // Empty list + unreadable entries: never "No importable pools found" alone.
    answer = { data: [], unreadableEntries: [ENTRY] }
    rescan()
    await settle(); await settle()
    ok('import: the unreadable entries are shown', box.hidden === false && /Scan entries that could not be read \(1\)/.test(box.html), box.html)
    ok('import: ...each entry encoded', box.html.includes(XSS_ENC) && !box.html.includes('<img'), box.html)
    ok('import: an empty list beside unreadable entries never says "No importable pools found"', !view.emptyText.includes('No importable pools found') && /could not be read/.test(view.emptyText), view.emptyText)

    // Pools AND unreadable entries: both said.
    answer = { data: [{ name: 'tank', guid: '1', state: 'ONLINE' }], unreadableEntries: [ENTRY, 'the scan entry for \'b\' carries no pool id and cannot be imported from here'] }
    rescan()
    await settle(); await settle()
    ok('import: importable pools load beside unreadable entries', Array.isArray(loaded) && loaded.length === 1)
    ok('import: ...and the notice counts both entries', box.hidden === false && /\(2\)/.test(box.html), box.html)

    // Control: no unreadable entries.
    answer = { data: [] }
    rescan()
    await settle(); await settle()
    ok('import: control: a clean empty scan says No importable pools found', view.emptyText.includes('No importable pools found'), view.emptyText)
    ok('import: control: ...and hides the notice', box.hidden === true)

    // A scan that could not be read: no stale rows, never "no pools".
    answer = Object.assign(new Error('The importable pools could not be listed: zpool import exited 1'), { status: 503 })
    loaded = [{ name: 'stale' }]
    rescan()
    await settle(); await settle()
    ok('import: a failed scan clears the earlier rows', Array.isArray(loaded) && loaded.length === 0, JSON.stringify(loaded))
    ok('import: ...and says the scan could not be read, never "No importable pools found"', /scan could not be read/.test(view.emptyText) && !view.emptyText.includes('No importable'), view.emptyText)
  }
}

// ===========================================================================
// Item 4 — ONE panel isComposableDisk, answering as the shared one does
// ===========================================================================
{
  const ANAS = loadUi(['00-core.js', '10-api.js', '15-gfx.js', '39-ahr.js'])
  const gfxFn = ANAS.gfx && ANAS.gfx.isComposableDisk
  const ahrFn = ANAS.ahr && ANAS.ahr.isComposableDisk
  ok('composable: the panel predicate is reachable (ANAS.gfx.isComposableDisk)', typeof gfxFn === 'function')
  ok('composable: the AHR export is reachable (ANAS.ahr.isComposableDisk)', typeof ahrFn === 'function')
  // The shared function's own test table (daemon disks-iscsi-served.test.ts
  // `isComposableDisk — hands-off means something`), plus every status and
  // tag the shared schema carries, and the real captured /v1/disks rows.
  const capture = JSON.parse(readFileSync(join(HERE, '..', '..', 'daemon', 'src', 'fixtures', 'iscsi', 'anasd-v1-disks.json'), 'utf8')).data
  const TABLE = [
    { status: 'available' },
    { status: 'available', handsOff: 'iscsi-served-here' },
    { status: 'available', handsOff: 'iscsi-unverified' },
    ...['pool_member', 'ahr_member', 'ceph_osd', 'system', 'other', 'unknown'].map(status => ({ status })),
    { status: 'pool_member', handsOff: 'iscsi-served-here' },
    { status: 'available', handsOff: undefined },
    ...capture,
  ]
  if (typeof gfxFn === 'function' && typeof ahrFn === 'function') {
    for (const d of TABLE) {
      const want = sharedIsComposableDisk(d)
      const label = `${d.status}${d.handsOff ? `/${d.handsOff}` : ''}${d.id ? ` ${d.id}` : ''}`
      ok(`composable: gfx answers as shared for ${label}`, gfxFn(d) === want, `${gfxFn(d)} vs ${want}`)
      ok(`composable: ahr answers as shared for ${label}`, ahrFn(d) === want, `${ahrFn(d)} vs ${want}`)
    }
    ok('composable: the table holds both answers', TABLE.some(d => sharedIsComposableDisk(d)) && TABLE.some(d => !sharedIsComposableDisk(d)))
    // The AHR export is the gfx predicate, not a copy: it asks gfx at call time.
    let asked = 0
    const real = ANAS.gfx.isComposableDisk
    ANAS.gfx.isComposableDisk = (d) => { asked++; return real(d) }
    ahrFn({ status: 'available' })
    ANAS.gfx.isComposableDisk = real
    ok('composable: ANAS.ahr.isComposableDisk asks ANAS.gfx.isComposableDisk', asked === 1)
    ok('composable: a non-object is never composable (the panel says false where shared throws)', gfxFn(null) === false && ahrFn(undefined) === false)
  }
  // Static: one copy of the rule's text across the panel sources.
  const panelFiles = ['15-gfx.js', '35-pool-attach.js', '38-pool-composer.js', '39-ahr.js', '39-ahr-composer.js']
  let copies = 0
  for (const f of panelFiles)
    copies += (readFileSync(join(SRC, f), 'utf8').match(/status === 'available' && \w+\.handsOff === undefined/g) || []).length
  ok('composable: the rule is written once in the panel (15-gfx.js)', copies === 1, String(copies))
  const composerSrc = readFileSync(join(SRC, '39-ahr-composer.js'), 'utf8')
  ok('composable: the AHR composer\'s tray asks ANAS.gfx.isComposableDisk', /function isComposableDisk\(disk\) \{\s*var g = ANAS\.gfx;\s*return !!\(g && typeof g\.isComposableDisk === 'function' && g\.isComposableDisk\(disk\)\);/.test(composerSrc))
}

// ===========================================================================
// Item 5 — Backup: per-task `problems` and `unreadableTasks`
// ===========================================================================
{
  const ANAS = loadUi(['00-core.js', '10-api.js', '69-schedules-common.js', '68-backup.js'])
  const B = ANAS.backup || {}
  ok('backup: the cr3.followup hooks are reachable', ['taskRow', 'renderLastRun', 'taskDetailHtml', 'unreadableTasksHtml'].every(k => typeof B[k] === 'function'))
  const PROBLEM = `backup ID '${XSS}' is not a PBS id - every run would be refused`
  const task = (extra) => ({ name: 'nightly', repository: 'pbs1', backupId: 'host1', archives: [{ name: 'etc', path: '/etc' }], schedule: 'daily', enabled: true, ...extra })
  if (typeof B.taskRow === 'function' && typeof B.renderLastRun === 'function') {
    const row = B.taskRow({ task: task({ problems: [PROBLEM] }), lastRunResult: 'failure', lastRunAt: null })
    ok('backup: the row carries the task\'s problems', Array.isArray(row.problems) && row.problems.length === 1)
    const cell = B.renderLastRun(row.lastRunResult, {}, rec(row))
    ok('backup: the row says every run is refused', /every run refused/.test(cell), cell)
    ok('backup: ...with the daemon\'s sentence, encoded', cell.includes(htmlEncode(XSS)) && !cell.includes('<img'), cell)
    const clean = B.taskRow({ task: task({}), lastRunResult: 'success' })
    ok('backup: control: a task without problems carries none and says nothing of it', Array.isArray(clean.problems) && clean.problems.length === 0 && !/every run refused/.test(B.renderLastRun('success', {}, rec(clean))))
  }
  if (typeof B.taskDetailHtml === 'function') {
    const html = B.taskDetailHtml({ task: task({ problems: [PROBLEM] }), lastRunResult: 'unknown' })
    ok('backup: the detail window lists the problems', /Every run of this task would be refused/.test(html) && html.includes(htmlEncode(XSS)) && !html.includes('<img'), html.slice(0, 400))
    const ok2 = B.taskDetailHtml({ task: task({}), lastRunResult: 'unknown' })
    ok('backup: control: a task without problems has no such block', !/would be refused/.test(ok2))
  }
  if (typeof B.unreadableTasksHtml === 'function') {
    const html = B.unreadableTasksHtml([{ name: `bad${XSS}`, reason: `the unit could not be parsed: ${XSS}` }, { name: 'other', reason: 'EACCES' }])
    ok('backup: unreadable tasks are listed by name with the reason', /Backup tasks that could not be read \(2\)/.test(html) && /EACCES/.test(html), html)
    ok('backup: ...both encoded', html.split(htmlEncode(XSS)).length === 3 && !html.includes('<img'), html)
    ok('backup: ...and say no verb can reach them', /cannot be run, edited or deleted from here/.test(html), html)
    ok('backup: control: none to list is no note', B.unreadableTasksHtml([]) === '' && B.unreadableTasksHtml(undefined) === '')
  }
  // The list read wires both: the note beside the grid, the field on the row.
  const src = readFileSync(join(SRC, '68-backup.js'), 'utf8')
  ok('backup: loadTasks renders the unreadable tasks from the list answer', /showUnreadableTasks\(view, res && res\.unreadableTasks\);/.test(src))
  ok('backup: the view carries the unreadable-task note', /itemId: 'backupUnreadableNote'/.test(src))
  ok('backup: the store keeps the problems field', /\{ name: 'problems', type: 'auto' \}/.test(src))
}

// ===========================================================================
// Item 6 — own.13 change 5: the four lists name the units ANAS could not read
// ===========================================================================
{
  // ---- the ONE builder (00-core.js): shared sentence, encoding, skips ----
  const CORE = loadUi(['00-core.js'])
  const NOUN = 'Snapshot schedules'
  for (const n of ['Backup tasks', 'Cloud sync tasks', 'Replication tasks', 'Snapshot schedules']) {
    const html = CORE.unreadableUnitsHtml([{ name: 'x', reason: 'y' }], n)
    ok(`own.13: the shared note names '${n}'`, html.includes(`${n} that could not be read (1).`), html)
  }
  const HOSTILE = `<b>&"'`
  const hostile = CORE.unreadableUnitsHtml([{ name: HOSTILE, reason: `bad: ${HOSTILE}` }], NOUN)
  ok('own.13: the shared note encodes the name and the reason', hostile.split(htmlEncode(HOSTILE)).length === 3 && !hostile.includes('<b>'), hostile)
  ok('own.13: a row with no name is skipped (nothing to name is no note)', CORE.unreadableUnitsHtml([{ reason: 'x' }], NOUN) === '')
  ok('own.13: an empty or absent list is no note', CORE.unreadableUnitsHtml([], NOUN) === '' && CORE.unreadableUnitsHtml(undefined, NOUN) === '')
  ok('own.13: a row with no reason says so', CORE.unreadableUnitsHtml([{ name: 'x' }], NOUN).includes('the reason was not given'))

  // Backup's rendered HTML is byte-identical to the text it had before the
  // builder moved (its own harness case above still passes untouched).
  const BACKUP = loadUi(['00-core.js', '10-api.js', '69-schedules-common.js', '68-backup.js'])
  const exact = '<div style="font-size:12px;color:var(--anas-danger,#c23b2c);">'
    + '<i class="fa fa-exclamation-triangle" style="margin-right:6px;"></i>'
    + 'Backup tasks that could not be read (1). They are not listed below and cannot be run, edited or deleted from here until their units can be read'
    + ':<ul style="margin:4px 0 0 18px;padding:0;"><li><span style="font-family:monospace;">x</span>: y</li></ul></div>'
  const backupHtml = BACKUP.backup.unreadableTasksHtml([{ name: 'x', reason: 'y' }])
  ok('own.13: the backup note is byte-identical to its old text', backupHtml === exact, backupHtml)

  // ---- each panel's note: shown with the rows, hidden without ----
  function noteStub(id) {
    const note = { html: '', hidden: null }
    note.update = (h) => { note.html = h }
    note.setHidden = (v) => { note.hidden = !!v }
    return { note, scope: { down: q => (q === '#' + id ? note : null) } }
  }
  function panelNote(label, hook, id, nounText) {
    ok(`own.13 ${label}: the note's entry point is exported`, typeof hook === 'function')
    if (typeof hook !== 'function')
      return
    const stub = noteStub(id)
    hook(stub.scope, [{ name: 'broken', reason: 'no marker' }])
    ok(`own.13 ${label}: a reply with an unreadable unit shows the note with the row`,
      stub.note.hidden === false && stub.note.html.includes(`${nounText} that could not be read (1).`) && stub.note.html.includes('broken'), stub.note.html)
    hook(stub.scope, undefined)
    ok(`own.13 ${label}: a reply without the field hides the note`, stub.note.hidden === true && stub.note.html === '')
  }
  const CLOUD = loadUi(['00-core.js', '10-api.js', '69-schedules-common.js', '72-cloud.js'])
  panelNote('cloud', CLOUD.cloud && CLOUD.cloud.showUnreadableTasks, 'cloudUnreadableNote', 'Cloud sync tasks')
  const REPL = loadUi(['00-core.js', '10-api.js', '69-schedules-common.js', '65-replication.js'])
  panelNote('replication', REPL.replication && REPL.replication.showUnreadableTasks, 'replUnreadableNote', 'Replication tasks')
  const SNAP = loadUi(['00-core.js', '10-api.js', '69-schedules-common.js', '69-snapshots.js'])
  panelNote('snapshots', SNAP.schedules && SNAP.schedules.showUnreadableTasks, 'schedUnreadableNote', 'Snapshot schedules')

  // ---- each list load carries the field from the reply to the note ----
  const cloudSrc = readFileSync(join(SRC, '72-cloud.js'), 'utf8')
  ok('own.13 cloud: the list load fills the note from the reply', /showUnreadableTasks\(view, res && res\.unreadableTasks\);/.test(cloudSrc))
  ok('own.13 cloud: the view carries the note', /itemId: 'cloudUnreadableNote'/.test(cloudSrc))
  const replSrc = readFileSync(join(SRC, '65-replication.js'), 'utf8')
  ok('own.13 replication: the list load fills the note from the reply', /showUnreadableTasks\(grid, res && res\.unreadableTasks\);/.test(replSrc))
  ok('own.13 replication: the grid carries the note', /itemId: 'replUnreadableNote'/.test(replSrc))
  const snapSrc = readFileSync(join(SRC, '69-snapshots.js'), 'utf8')
  ok('own.13 snapshots: the list load fills the note from the reply', /showUnreadableSchedules\(grid, res && res\.unreadableSchedules\);/.test(snapSrc))
  ok('own.13 snapshots: the grid carries the note', /itemId: 'schedUnreadableNote'/.test(snapSrc))
}

// ===========================================================================
// own.13 last fold — a snapshot schedule list that could not be read says so
// ===========================================================================
{
  // The shared load-failure helper lives in 00-core.js; both panels call it.
  function fakeGrid(rowCount) {
    const bar = { html: null, shown: false, update(h) { this.html = h }, show() { this.shown = true }, hide() { this.shown = false } }
    const view = { emptyText: 'No snapshot schedules defined', opacity: null, refresh() {}, setStyle(_k, v) { this.opacity = v } }
    const store = { count: rowCount, loadData(rows) { store.count = rows.length }, getCount() { return store.count }, findExact() { return -1 }, each() {} }
    const grid = {
      destroyed: false,
      destroying: false,
      setLoading() {},
      getStore: () => store,
      getView: () => view,
      down: q => (q === '#loadFail' ? bar : null),
      getSelection: () => [],
      getSelectionModel: () => ({ getSelection: () => [], select() {} }),
      addCls() {},
      removeCls() {},
    }
    return { grid, bar, view, store }
  }
  async function withApi(target, answer, fn) {
    const saved = target.api.get
    target.api.get = () => answer()
    try { await fn() } finally { target.api.get = saved }
  }
  const HOSTILE = '<b>&"'

  const SNAP = loadUi(['00-core.js', '10-api.js', '69-schedules-common.js', '69-snapshots.js'])
  const reload = SNAP.schedules && SNAP.schedules.reload
  ok('schedule load: ANAS.schedules.reload is exposed', typeof reload === 'function')

  if (typeof reload === 'function') {
    // No rows: the bar carries the reason, and the empty text is withheld.
    await withApi(SNAP, () => Promise.reject(new Error(`HTTP 503: ${HOSTILE}`)), async () => {
      const g = fakeGrid(0)
      reload(g.grid, 'node1', true)
      await settle(); await settle()
      ok('schedule load: a failed first read shows the load-failure bar', g.bar.shown === true)
      ok('schedule load: ...naming the schedules, the reason and the grid', /The snapshot schedules could not be read: .*HTTP 503/.test(g.bar.html || ''), g.bar.html)
      ok('schedule load: ...and saying the list is unknown, not empty', /the list is unknown, not empty\./.test(g.bar.html || ''), g.bar.html)
      ok('schedule load: ...with the reason HTML-encoded', g.bar.html.includes(htmlEncode(HOSTILE)) && !g.bar.html.includes('<b>'), g.bar.html)
      ok('schedule load: ...so the grid never reads "No snapshot schedules defined"', g.view.emptyText !== 'No snapshot schedules defined' && g.view.emptyText === '', g.view.emptyText)

      await withApi(SNAP, () => Promise.resolve({ data: [] }), async () => {
        reload(g.grid, 'node1', true)
        await settle(); await settle()
      })
      ok('schedule load: a later good load hides the bar', g.bar.shown === false)
      ok('schedule load: ...and restores "No snapshot schedules defined"', g.view.emptyText === 'No snapshot schedules defined', g.view.emptyText)
    })

    // Rows kept from an earlier good read are said to be the last good read.
    await withApi(SNAP, () => Promise.reject(new Error('HTTP 503: the unit directory could not be listed')), async () => {
      const g = fakeGrid(2)
      reload(g.grid, 'node1', true)
      await settle(); await settle()
      ok('schedule load: a failed read with rows keeps them', g.store.count === 2, g.store.count)
      ok('schedule load: ...shows the bar', g.bar.shown === true)
      ok('schedule load: ...marking the rows as the last successful read', /last successful read and may be out of date\./.test(g.bar.html || ''), g.bar.html)
    })
  }

  // Replication's bar is the same shared helper, with the same text as before.
  const REPL = loadUi(['00-core.js', '10-api.js', '69-schedules-common.js', '65-replication.js'])
  await withApi(REPL, () => Promise.reject(new Error('HTTP 500: could not read /etc/systemd/system')), async () => {
    const g = fakeGrid(2)
    REPL.replication.reload(g.grid, 'node1', true)
    await settle(); await settle()
    ok('schedule load: replication\'s bar text is unchanged', /The replication tasks could not be read: HTTP 500: could not read \/etc\/systemd\/system — the rows below are from the last successful read and may be out of date\./.test(g.bar.html || ''), g.bar.html)
  })
}

if (failures.length) {
  console.error(`FAIL — ${failures.length} of ${checks} checks failed:`)
  for (const f of failures) { console.error(`  ✗ ${f}`) }
  process.exit(1)
}
console.log(`ok — ${checks} cr3.followup panel checks passed`)
