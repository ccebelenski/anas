#!/usr/bin/env node
/*
 * ANAS — Edit-guard (silent-retarget) harness.
 *
 * The never-substitute rule lives in the UI, so this proves it there: it stubs
 * the ExtJS surface the two edit dialogs touch (windows, forms, combo stores,
 * buttons, Ext.Msg.confirm), opens a REAL edit against inventory that is missing
 * the stored value, presses Save, and asserts that NO request left the dialog.
 *
 * Covers issues #39 (replication task) and #40 (snapshot schedule):
 *   • a stored source/target pool the pool list no longer carries stays selected,
 *     marked "(unavailable)", and blocks Save with a named reason;
 *   • a stored peer/remote location that is no longer registered does the same,
 *     and never resolves to "This node";
 *   • Save is held shut while the location picker is still in flight (the async
 *     window a Save used to slip through);
 *   • a schedule's stored KIND survives an inventory that came back empty (the
 *     AHR branch now reads exactly like the ZFS one — parallel construction);
 *   • a deliberate retarget still works, and declares itself with ?retarget=true;
 *   • CREATE is unchanged: it still defaults to the first available pool;
 *   • the remote wizard's staged host-key test, and cr.64b2-ii's pin/retrust
 *     JOB: the shown fingerprint rides the POST body, the 202 job's result (or
 *     its STATE_CHANGED failure) is what the panel renders.
 *
 *   node packages/pve-integration/test/edit-retarget.harness.mjs
 *
 * Exit 0 = all checks pass; exit 1 prints the failures.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { RetentionBucket, retentionBucketWord, SNAPSHOT_RETENTION_PRESETS } from '@anas/shared'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = join(HERE, '..', 'src')

// ---- Harness-controlled state ----------------------------------------------

const state = {
  /** GET path → response object (or a function of the path). */
  get: {},
  /** POST path → response. */
  post: {},
  /** Every mutation a dialog attempted: { method, path, body }. */
  requests: [],
  alerts: [],
  toasts: [],
  /** Every ANAS.api.post a dialog issued (the test-connection probes). */
  posts: [],
  warnings: [],
  confirms: [],
  /** What Ext.Msg.confirm answers ('yes' | 'no'). */
  confirmAnswer: 'yes',
  /** Paths whose promise is held open until release() is called. */
  hold: null,
  /**
   * path → { release } for MANY reads held open at once. `hold` holds one read;
   * the superseded-read race (probe C3) needs the first pool's read and the
   * second pool's read in flight together.
   */
  holds: {},
  /** Every ANAS.pollJob a flow started: { jobId, opts } (cr.64b2-ii pin jobs). */
  polls: [],
  /** The job the fake pollJob hands to onComplete/onFailed (null = no poll). */
  job: null,
  /** cr5.rt fold 1: Ext.Msg.alert calls, and the fake fetch (null = none). */
  msgAlerts: [],
  fetch: null,
}

function reset() {
  state.requests = []
  state.posts = []
  state.alerts = []
  state.toasts = []
  state.warnings = []
  state.confirms = []
  state.confirmAnswer = 'yes'
  state.hold = null
  state.holds = {}
  state.polls = []
  state.job = null
  state.msgAlerts = []
  state.fetch = null
}

// ---- ExtJS stub -------------------------------------------------------------
//
// Only what the dialogs actually use: an itemId-addressable component tree, a
// store with loadData/add/findRecord, value + change events on fields, and the
// confirm dialog. Everything visual is a no-op.

function makeRecord(data) {
  const d = Object.assign({}, data)
  return { get: k => d[k], set: (k, v) => { d[k] = v }, data: d }
}

function makeStore(cfg) {
  let rows = (cfg.data || []).map(makeRecord)
  return {
    isStore: true,
    getCount: () => rows.length,
    getRange: () => rows,
    rows: () => rows.map(r => r.data),
    loadData(arr) { rows = (arr || []).map(makeRecord) },
    add(r) { rows.push(makeRecord(r)) },
    each(fn) { rows.forEach(fn) },
    findRecord(field, value) {
      return rows.find(r => r.get(field) === value) || null
    },
  }
}

function makeComponent(cfg, registry) {
  const c = Object.assign({}, cfg)
  const listeners = {}
  c._children = []
  c.hidden = !!cfg.hidden
  c.disabled = !!cfg.disabled
  c._value = cfg.value !== undefined ? cfg.value
    : (cfg.checked !== undefined ? !!cfg.checked : undefined)

  c.getValue = () => c._value
  c.setValue = (v) => {
    const old = c._value
    c._value = v
    if (old !== v && listeners.change) {
      for (const fn of listeners.change.slice()) { fn(c, v, old) }
    }
  }
  c.on = (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn) }
  c.setHidden = (v) => { c.hidden = !!v }
  c.setDisabled = (v) => { c.disabled = !!v }
  c.setHtml = (h) => { c.html = h }
  c.setText = (v) => { c.text = v }
  c.setIconCls = (v) => { c.iconCls = v }
  c.setTooltip = (v) => { c.tooltip = v }
  c.setEmptyText = (v) => { c.emptyText = v }
  c.setEditable = (v) => { c.editable = v }
  // Real ExtJS field validity: a marked field FAILS the form's isValid() until
  // clearInvalid() is called (that is what 60-datasets.js's own clearInvalid
  // calls presume). Only a DISABLED field is skipped — ExtJS validates hidden
  // ones, which is why the dialogs disable as well as hide.
  c.invalid = false
  c.markInvalid = (msg) => { c.invalidText = msg; c.invalid = true }
  c.clearInvalid = () => { c.invalidText = null; c.invalid = false }
  // The plan line of the Replicate Once dialog is a plain component Ext renders
  // via update()/addCls()/removeCls() (cr4, D-32).
  c.update = (h) => { c.html = h }
  c.addCls = (v) => { c.addedCls = (c.addedCls || []).concat([v]) }
  c.removeCls = (v) => { c.addedCls = (c.addedCls || []).filter(x => x !== v) }
  c.setLoading = () => {}
  c.expand = () => { c.collapsed = false }
  c.collapse = () => { c.collapsed = true }
  c.removeAll = () => { c._children = [] }
  c.add = items => [].concat(items).forEach(i => c._children.push(makeComponent(i, registry)))
  c.getStore = () => c.store
  c._registry = registry
  // The form's validity is every registered field's: a marked (and not
  // disabled) field makes the form invalid, exactly as Ext.form.Basic does.
  c.getForm = () => ({
    isValid: () => {
      const reg = c._registry || {}
      const keys = Object.keys(reg)
      for (let i = 0; i < keys.length; i++) {
        const f = reg[keys[i]]
        if (f && f.invalid === true && !f.disabled) { return false }
      }
      return true
    },
  })
  c.getSelection = () => c._selection || []
  c.down = sel => byItemId(c, String(sel).replace('#', ''))
  c.destroyed = false
  c.destroying = false

  if (cfg.store && !cfg.store.isStore) { c.store = makeStore(cfg.store) }
  if (cfg.itemId) { registry[cfg.itemId] = c }
  for (const child of [].concat(cfg.items || [], cfg.buttons || [], cfg.tbar || [])) {
    if (child && typeof child === 'object') {
      const built = makeComponent(child, registry)
      built._parent = c
      c._children.push(built)
    }
  }
  return c
}

/** Depth-first search for a descendant (or self) by itemId. */
function byItemId(root, id) {
  if (!root) { return null }
  if (root.itemId === id) { return root }
  for (const child of root._children || []) {
    const hit = byItemId(child, id)
    if (hit) { return hit }
  }
  return null
}

/** Depth-first search for the one component carrying this cls (or null). */
function byCls(root, cls) {
  if (!root) { return null }
  if (root.cls === cls) { return root }
  for (const child of root._children || []) {
    const hit = byCls(child, cls)
    if (hit) { return hit }
  }
  return null
}

// Press a button found by its cls — the operator's own click path. A missing
// control is a reported failure, not a crash: the run must still print the rest.
function click(root, cls) {
  const btn = byCls(root, cls)
  const live = !!(btn && typeof btn.handler === 'function')
  ok(`the "${cls}" control is there to click`, live)
  if (live) { btn.handler(btn) }
  return btn
}

function makeWindow(cfg) {
  const registry = {}
  const win = makeComponent(cfg, registry)
  win.down = sel => registry[String(sel).replace('#', '')] || null
  win.show = () => { win.shown = true }
  win.close = () => { win.destroyed = true }
  win.up = () => null
  return win
}

const Ext = {
  create(cls, cfg) {
    if (cls === 'Ext.data.Store') { return makeStore(cfg || {}) }
    if (cls === 'Ext.window.Window') { return makeWindow(cfg || {}) }
    throw new Error(`stub Ext.create: unexpected class ${cls}`)
  },
  String: { htmlEncode: s => String(s == null ? '' : s) },
  Date: { format: (d, f) => `${d}${f}` },
  Msg: {
    // cr5.rt fold 1: the real runJob's refusal box (10-api.js jobRejected).
    alert(title, msg, fn) {
      state.msgAlerts.push({ title, msg })
      if (typeof fn === 'function') { fn() }
    },
    confirm(title, msg, fn) {
      state.confirms.push({ title, msg })
      fn(state.confirmAnswer)
    },
  },
}

// ---- ANAS stub --------------------------------------------------------------

function apiAnswer(table, path) {
  if (!(path in table)) {
    return Promise.reject(new Error(`no fixture for ${path}`))
  }
  const v = table[path]
  const value = typeof v === 'function' ? v() : v
  if (state.hold && state.hold.path === path) {
    return new Promise((resolve) => { state.hold.release = () => resolve(value) })
  }
  if (state.holds && state.holds[path]) {
    const slot = state.holds[path]
    return new Promise((resolve) => { slot.release = () => resolve(value) })
  }
  return Promise.resolve(value)
}

/** Hold a path's next read open (many paths at once — the superseded-read race). */
function holdPath(path) {
  state.holds[path] = {}
}

/** Answer the read held on `path` (does nothing if none is held). */
function releasePath(path) {
  const slot = state.holds[path]
  if (slot && slot.release) {
    slot.release()
    delete state.holds[path]
  }
}

function loadUi() {
  const doc = {
    cookie: '',
    createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }),
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
  }
  const win = { document: doc, Ext }
  const sandbox = {
    window: win,
    document: doc,
    Ext,
    console,
    Promise,
    Date,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    // cr5.rt fold 1: the real 10-api.js client reaches the daemon through
    // fetch; a section that runs the REAL runJob answers here.
    fetch: (url, opts) => (state.fetch ? state.fetch(url, opts) : Promise.reject(new Error('no fetch in this section'))),
    clearInterval: () => {},
  }
  // 10-api.js first, exactly as the real page loads it: the dialogs' save gate
  // is the shared ANAS.editGuard it defines, and this harness wants to prove the
  // REAL helper, not a re-stub of it. It also installs the fetch-based
  // ANAS.api / runJob / pollJob / casWrite — the stub fields below are applied
  // OVER those afterwards, so the recording doubles win, as before.
  vm.runInNewContext(readFileSync(join(SRC, '10-api.js'), 'utf8'), sandbox, { filename: '10-api.js' })
  // Kept before the recording double replaces it (cr5.rt fold 1).
  realRunJob = win.ANAS.runJob
  Object.assign(win.ANAS, {
    views: {},
    t: s => s,
    // The real 00-core.js encoder's own fallback (Ext.String.htmlEncode's set).
    enc: s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    errText: e => String((e && e.message) || e),
    formatBytes: b => `${b}`,
    warn: m => state.warnings.push(m),
    toast: m => state.toasts.push(m),
    alertMsg: (title, msg) => state.alerts.push({ title, msg }),
    errorPanel: m => ({ html: m }),
    tbar: items => ({ xtype: 'toolbar', items }), // real 00-core.js helper
    // The shared load-failure bar (own.13 last fold) lives in 00-core.js, which
    // this harness stubs; the dialogs only need the call and the docked config.
    showLoadState() {},
    loadFailCfg: () => ({ xtype: 'component' }),
    // cr.64b2-ii: pin/retrust became a 202 job the panel polls. The REAL
    // pollJob reaches the daemon through 10-api.js's internal fetch-based api
    // (not the ANAS.api stub overridden here), so this harness fakes it the way
    // poll-job.harness.mjs fakes /jobs/:id — record the poll, answer from
    // state.job, and drive the same onComplete/onFailed contract.
    pollJob(node, jobId, opts) {
      state.polls.push({ jobId, opts })
      const job = typeof state.job === 'function' ? state.job() : state.job
      if (!job) { return }
      if (job.status === 'completed' && opts.onComplete) { opts.onComplete(job) }
      else if (job.status === 'failed' && opts.onFailed) { opts.onFailed(job) }
    },
    gfx: { ready: () => false },
    sched: { absTime: v => String(v || ''), fsTag: kind => `[${kind}] ` },
    notifyMode: {
      field: cfg => Object.assign({ xtype: 'combobox' }, cfg),
      of: (v, d) => v || d,
      hintHtml: () => '',
      rowHtml: () => '',
    },
    api: {
      get: (_node, path) => apiAnswer(state.get, path),
      post: (_node, path, body) => {
        state.posts.push({ path, body })
        return apiAnswer(state.post, path)
      },
    },
    runJob(opts) {
      state.requests.push({ method: opts.method, path: opts.path, body: opts.body })
    },
    casWrite(opts) {
      state.requests.push({ method: opts.method, path: opts.path, body: opts.body })
    },
  })
  vm.runInNewContext(readFileSync(join(SRC, '65-replication.js'), 'utf8'), sandbox, { filename: '65-replication.js' })
  // cr5.rt: the REAL shared schedules helpers (the pills the Retention cell
  // draws), loaded over the stub's two as the page loads them.
  vm.runInNewContext(readFileSync(join(SRC, '69-schedules-common.js'), 'utf8'), sandbox, { filename: '69-schedules-common.js' })
  vm.runInNewContext(readFileSync(join(SRC, '69-snapshots.js'), 'utf8'), sandbox, { filename: '69-snapshots.js' })
  return win.ANAS
}

let realRunJob = null
const ANAS = loadUi()

/** Let every pending promise chain settle. */
async function settle(n = 8) {
  for (let i = 0; i < n; i++) { await new Promise(r => setImmediate(r)) }
}

/** A grid stand-in — the dialogs only check destroyed/destroying. */
function fakeGrid() {
  return { destroyed: false, destroying: false, down: () => null, getSelection: () => [] }
}

/** Open the replication task dialog and return its window. */
async function openTask(existing) {
  const grid = fakeGrid()
  ANAS.replication.openTaskDialog('n1', grid, existing)
  await settle()
  return lastWindow
}

/** Open the snapshot schedule dialog and return its window. */
async function openSchedule(existing) {
  const grid = fakeGrid()
  ANAS.schedules.openDialog('n1', grid, existing)
  await settle()
  return lastWindow
}

// Ext.create hands back the window; remember the newest so the openers can
// return it without the dialogs having to expose anything.
let lastWindow = null
const realCreate = Ext.create
Ext.create = function (cls, cfg) {
  const out = realCreate.call(Ext, cls, cfg)
  if (cls === 'Ext.window.Window') { lastWindow = out }
  return out
}

/** Press a window's Save/Create button (its handler, exactly as ExtJS would). */
function pressSave(win) {
  const btn = win.down('#submit')
  if (!btn) { throw new Error('no #submit button on this window') }
  btn.handler(btn)
}

// ---- Assertions -------------------------------------------------------------

const failures = []
let checks = 0
function ok(label, cond, detail) {
  checks++
  if (!cond) { failures.push(`${label}${detail ? ` — ${detail}` : ''}`) }
}
function eq(label, actual, expected) {
  ok(label, actual === expected, `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`)
}

/** The first alert's message, or '' — a check must never crash the run. */
function alertMsg() {
  return state.alerts.length ? state.alerts[0].msg : ''
}

/** A window's guard-note HTML, or '' if the dialog has none. */
function noteHtml(win) {
  const note = win.down('#guardNote')
  return (note && note.html) || ''
}

// ---- Fixtures ---------------------------------------------------------------

const POOLS = { data: [{ name: 'tank' }, { name: 'backup' }] }
const DATASETS = { data: [{ name: 'tank' }, { name: 'tank/media' }] }

function baseGets(extra) {
  return Object.assign({
    '/pools': POOLS,
    '/pools/tank/datasets': DATASETS,
    '/pools/backup/datasets': { data: [{ name: 'backup' }] },
    '/pools/vanished/datasets': { data: [] },
    '/replication/locations': { data: { peers: [], remotes: [] } },
  }, extra || {})
}

const TASK = {
  name: 'nightly-media',
  source: { pool: 'tank', dataset: 'media' },
  target: { pool: 'backup', dataset: 'media' },
  schedule: 'daily',
  snapshotFirst: true,
  notify: 'on-failure',
  enabled: true,
}

// =============================================================================
//  #39 — replication task edit
// =============================================================================

// --- 1. A stored SOURCE pool the inventory lost --------------------------------
{
  reset()
  state.get = baseGets()
  const win = await openTask(Object.assign({}, TASK, { source: { pool: 'vanished', dataset: 'media' } }))

  eq('source pool keeps the STORED value, not the first pool', win.down('#sourcePool').getValue(), 'vanished')
  const srcRows = win.down('#sourcePool').getStore().rows()
  ok('the missing source pool is offered as an "(unavailable)" row',
    srcRows.some(r => r.name === 'vanished' && r.unavailable && /unavailable/.test(r.label)),
    JSON.stringify(srcRows))
  eq('Save is disabled', win.down('#submit').disabled, true)
  ok('the reason names the pool', /vanished/.test(noteHtml(win)), noteHtml(win))
  ok('the guard note is visible', win.down('#guardNote').hidden === false)

  pressSave(win)
  eq('pressing Save sends NOTHING', state.requests.length, 0)
  eq('and says why', state.alerts.length, 1)
  ok('the alert names the pool', /vanished/.test(alertMsg()), alertMsg())
}

// --- 2. A stored TARGET pool the inventory lost --------------------------------
{
  reset()
  state.get = baseGets()
  const win = await openTask(Object.assign({}, TASK, { target: { pool: 'vanished', dataset: 'media' } }))

  eq('target pool keeps the STORED value', win.down('#targetPool').getValue(), 'vanished')
  eq('Save is disabled', win.down('#submit').disabled, true)
  pressSave(win)
  eq('pressing Save sends NOTHING', state.requests.length, 0)
}

// --- 3. A stored REMOTE location that is no longer registered ------------------
{
  reset()
  state.get = baseGets({ '/replication/locations': { data: { peers: [], remotes: [] } } })
  const win = await openTask(Object.assign({}, TASK, {
    target: { pool: 'backup', dataset: 'media', location: { kind: 'remote', name: 'offsite' } },
  }))

  eq('the location combo still holds the stored remote', win.down('#targetLocation').getValue(), 'remote:offsite')
  const locRows = win.down('#targetLocation').getStore().rows()
  ok('the lost remote is offered as an "(unavailable)" row',
    locRows.some(r => r.value === 'remote:offsite' && /unavailable/.test(r.label)),
    JSON.stringify(locRows))
  ok('it did NOT silently become "This node"', win.down('#targetLocation').getValue() !== 'local')
  eq('Save is disabled', win.down('#submit').disabled, true)
  ok('the reason names the remote', /offsite/.test(noteHtml(win)), noteHtml(win))

  pressSave(win)
  eq('pressing Save sends NOTHING', state.requests.length, 0)
}

// --- 4. The async window: Save is shut until the locations answer ---------------
{
  reset()
  state.get = baseGets()
  state.hold = { path: '/replication/locations' }
  const grid = fakeGrid()
  ANAS.replication.openTaskDialog('n1', grid, TASK)
  await settle()
  const win = lastWindow
  eq('Save is disabled while the location picker is in flight', win.down('#submit').disabled, true)
  pressSave(win)
  eq('a Save inside that window sends NOTHING', state.requests.length, 0)

  state.hold.release()
  state.hold = null
  await settle()
  eq('Save opens once the picker has resolved', win.down('#submit').disabled, false)
}

// --- 4b. cr4 (D-33): the same shut for the source-dataset read -------------------
// The location picker's async window was closed (#39); the source-dataset read
// beside it was not, so a Save inside that window POSTed/PUTed a task whose
// source combo held nothing that had been read.
{
  reset()
  state.get = baseGets()
  state.hold = { path: '/pools/tank/datasets' }
  const grid = fakeGrid()
  ANAS.replication.openTaskDialog('n1', grid, TASK)
  await settle()
  const win = lastWindow
  eq('Save is disabled while the source datasets are in flight', win.down('#submit').disabled, true)
  pressSave(win)
  eq('a Save inside that window sends NOTHING', state.requests.length, 0)
  ok('the refusal says the list is loading', /loading/i.test(alertMsg()), alertMsg())
  state.hold.release()
  state.hold = null
  await settle()
  eq('Save opens once the datasets have answered', win.down('#submit').disabled, false)
  eq('the guard note is gone once they answered', win.down('#guardNote').hidden, true)
}

// --- 4c. cr4 (D-31): a FAILED source-dataset read is said, and Save refuses ------
// The old reject still offered "(pool root)" to every non-PVE pool and Create
// posted `dataset: ''` — a source chosen from a list that was never read. Now
// the listing offers NONE, marks the field with the daemon's reason, and the
// save refuses by name (#40's unreadable rule, applied to the task dialog).
{
  reset()
  state.get = baseGets({
    '/pools/tank/datasets': () => Promise.reject(
      new Error('503 UNAVAILABLE: the datasets of pool tank could not be read')),
  })
  const win = await openTask(TASK)
  const fld = win.down('#sourceDataset')
  ok('the field says the listing could not be read, with the reason',
    /The datasets of this pool could not be read/.test(String(fld.invalidText || ''))
    && /503 UNAVAILABLE/.test(String(fld.invalidText || '')),
    String(fld.invalidText))
  eq('a read that failed offers no "(pool root)"', fld.getStore().rows().length, 0)
  eq('the marked field leaves the dialog form invalid', win.down('#form').getForm().isValid(), false)
  pressSave(win)
  eq('Create sends NOTHING', state.requests.length, 0)
  // Meaning changed by the harness's real-validity model: a marked field now
  // fails the form, so the form gate refuses SILENTLY (the D-31 named refusal
  // in submitTask is the backstop behind it, not the gate that fires first).
  eq('the form gate refuses without an alert', state.alerts.length, 0)
  // Unmark the field the way a recovered read would: the named refusal still
  // stands behind it and still refuses by name.
  fld.clearInvalid()
  pressSave(win)
  eq('with the field unmarked the named backstop still sends NOTHING', state.requests.length, 0)
  ok('the refusal names the pool and the reason',
    /tank/.test(alertMsg()) && /could not be read/.test(alertMsg()), alertMsg())
  // Control: the answered listing opens the dialog normally (test 5 saves).
  reset()
  state.get = baseGets()
  const ok2 = await openTask(TASK)
  ok('control: an answered listing leaves the field unmarked',
    !ok2.down('#sourceDataset').invalidText, String(ok2.down('#sourceDataset').invalidText))
}

// --- 4d. cr4 fold (probe C3): a SUPERSEDED read's late answer changes NOTHING ---
// Two source-dataset reads in flight at once: the dialog opens on tank, the
// operator switches to backup before tank answers, then tank answers. That
// answer must not open Save (the backup read is still out — D-33), must not put
// tank's rows or dataset under backup's name (D-31), and must not clear the
// guard the newer read owns.
{
  reset()
  state.get = baseGets()
  holdPath('/pools/tank/datasets')
  holdPath('/pools/backup/datasets')
  const grid = fakeGrid()
  ANAS.replication.openTaskDialog('n1', grid, TASK)
  await settle()
  const win = lastWindow
  eq('4d: the first (tank) listing is in flight — Save is shut', win.down('#submit').disabled, true)
  win.down('#sourcePool').setValue('backup')
  await settle()
  eq('4d: the pool moved while tank was out — Save is still shut', win.down('#submit').disabled, true)

  releasePath('/pools/tank/datasets')
  await settle()
  eq('4d: the superseded tank answer does NOT open the gate', win.down('#submit').disabled, true)
  eq('4d: nor leave tank\'s dataset under backup\'s name',
    win.down('#sourceDataset').getValue() !== 'media', true)
  eq('4d: nor tank\'s rows in the listing',
    JSON.stringify(win.down('#sourceDataset').getStore().rows().map(r => r.rel)), '[]')

  releasePath('/pools/backup/datasets')
  await settle()
  eq('4d: the CURRENT backup answer opens the gate', win.down('#submit').disabled, false)
  eq('4d: and the listing is backup\'s',
    JSON.stringify(win.down('#sourceDataset').getStore().rows().map(r => r.rel)), '[""]')
  eq('4d: with the pool root selected', win.down('#sourceDataset').getValue(), '')
  eq('4d: no stale unreadable flag survived the race', win.anasSrcDatasetsUnreadable, null)
}

// --- 4e. cr4 fold (probe C2): an answered read CLEARS a failed read's mark ------
// The failed listing marks the field; the operator switches to a pool that can
// answer. The mark must go, or the form fails and Save is a silent no-op on a
// dialog that looks healthy.
{
  reset()
  state.get = baseGets({
    '/pools/tank/datasets': () => Promise.reject(
      new Error('503 UNAVAILABLE: the datasets of pool tank could not be read')),
  })
  const win = await openTask(TASK)
  const fld = win.down('#sourceDataset')
  eq('4e: the failed read marked the field', fld.invalid, true)
  win.down('#sourcePool').setValue('backup')
  await settle()
  eq('4e: the new read cleared the stale mark', fld.invalid, false)
  eq('4e: so the form is valid again', win.down('#form').getForm().isValid(), true)
  eq('4e: the stale unreadable flag is gone', win.anasSrcDatasetsUnreadable, null)
  eq('4e: the new listing is on offer', fld.getStore().rows().length, 1)
  eq('4e: Save is open', win.down('#submit').disabled, false)
  // Control: the dialog really saves now, naming the pool the listing answered.
  win.down('#schedule').setValue('weekly')
  pressSave(win)
  eq('4e: the recovered dialog sends its save', state.requests.length, 1)
  eq('4e: against the pool that answered', (state.requests[0] || { body: { source: {} } }).body.source.pool, 'backup')
  eq('4e: and no alert', state.alerts.length, 0)
}

// --- 5. An unchanged edit saves — with no retarget flag -------------------------
{
  reset()
  state.get = baseGets()
  const win = await openTask(TASK)
  eq('Save is enabled for a healthy edit', win.down('#submit').disabled, false)
  win.down('#schedule').setValue('weekly')
  pressSave(win)
  eq('one request went out', state.requests.length, 1)
  const sent = state.requests[0] || { path: '', body: { source: {}, target: {} } }
  eq('as a PUT on the task', sent.path, '/replication/tasks/nightly-media')
  ok('with no ?retarget flag', !/retarget/.test(sent.path))
  eq('and the stored source is preserved verbatim', sent.body.source.pool, 'tank')
  eq('as is the stored target', sent.body.target.pool, 'backup')
  eq('no confirmation was demanded', state.confirms.length, 0)
}

// --- 6. A DELIBERATE retarget: confirmed, flagged, sent -------------------------
{
  reset()
  state.get = baseGets()
  const win = await openTask(TASK)
  win.down('#targetPool').setValue('tank')
  pressSave(win)
  eq('the move is put to the operator', state.confirms.length, 1)
  const confirmMsg = state.confirms.length ? state.confirms[0].msg : ''
  ok('naming both ends', /backup\/media/.test(confirmMsg) && /tank\/media/.test(confirmMsg), confirmMsg)
  eq('and on yes it is sent', state.requests.length, 1)
  ok('declaring itself with ?retarget=true',
    state.requests.length === 1 && /\?retarget=true$/.test(state.requests[0].path),
    JSON.stringify(state.requests))

  // On no, nothing happens at all.
  reset()
  state.get = baseGets()
  state.confirmAnswer = 'no'
  const win2 = await openTask(TASK)
  win2.down('#targetPool').setValue('tank')
  pressSave(win2)
  eq('a declined retarget sends nothing', state.requests.length, 0)
}

// --- 6b. A pool list that came back EMPTY still opens the edit ------------------
{
  reset()
  state.get = baseGets({ '/pools': { data: [] } })
  const win = await openTask(TASK)
  ok('the dialog opens instead of vanishing', !!win && !!win.down('#submit'))
  eq('holding both stored endpoints', win.down('#sourcePool').getValue(), 'tank')
  eq('Save is disabled', win.down('#submit').disabled, true)
  pressSave(win)
  eq('pressing Save sends NOTHING', state.requests.length, 0)
}

// --- 7. CREATE is unchanged: it still defaults ---------------------------------
{
  reset()
  state.get = baseGets()
  const win = await openTask(null)
  eq('a new task defaults to the first pool', win.down('#sourcePool').getValue(), 'tank')
  eq('and the same for the target', win.down('#targetPool').getValue(), 'tank')
  eq('Save is open', win.down('#submit').disabled, false)
  eq('no guard note', win.down('#guardNote').hidden, true)
}

// --- 7b. cr4 (D-32): a failed POOLS read is said, not rendered as absence -------
// loadPools used to swallow its error and hand the callers `[]` — which both
// dialog entries then told the operator as "No pool is available for
// replication." Now the list resolves EMPTY CARRYING the reason (`unreadable`,
// the 69-snapshots.js shape) and each entry says which of the two facts it
// saw; only a list that ANSWERED empty may toast. Task dialog first: its
// create path reaches the same loadPools through the exported openTaskDialog.
{
  reset()
  state.get = baseGets({
    '/pools': () => Promise.reject(new Error('502 BAD GATEWAY: anasd is not answering')),
  })
  lastWindow = null
  await openTask(null)
  eq('a failed pools read opens no create dialog', lastWindow, null)
  eq('the create does not toast "no pool" after a failed read', state.toasts.length, 0)
  ok('the create alerts with the reason',
    state.alerts.length === 1 && /The pools could not be read/.test(alertMsg())
    && /502 BAD GATEWAY/.test(alertMsg()), JSON.stringify(state.alerts))

  // Control: a create against an ANSWERED-empty list still says so, plainly.
  reset()
  state.get = baseGets({ '/pools': { data: [] } })
  lastWindow = null
  await openTask(null)
  eq('an answered-empty pool list still toasts on create', state.toasts.length, 1)
  ok('and still with the plain true sentence',
    /No pool is available for replication/.test(state.toasts[0] || ''), state.toasts[0])
  eq('no alert for a read that answered', state.alerts.length, 0)
}

// --- 7c. cr4 (D-32): the same failed POOLS read at the once dialog ----------------
// openReplicateOnce is exported beside loadOnceSnapshots so this is provable
// from the real entry point.
{
  reset()
  state.get = baseGets({
    '/pools': () => Promise.reject(new Error('502 BAD GATEWAY: anasd is not answering')),
  })
  lastWindow = null
  ANAS.replication.openReplicateOnce('n1', fakeGrid())
  await settle()
  eq('a failed pools read opens no once dialog', lastWindow, null)
  eq('a read that failed claims no absence', state.toasts.length, 0)
  ok('it alerts with the reason',
    state.alerts.length === 1 && /The pools could not be read/.test(alertMsg())
    && /502 BAD GATEWAY/.test(alertMsg()), JSON.stringify(state.alerts))

  // Control: an ANSWERED-empty list still toasts the plain sentence.
  reset()
  state.get = baseGets({ '/pools': { data: [] } })
  lastWindow = null
  ANAS.replication.openReplicateOnce('n1', fakeGrid())
  await settle()
  eq('an answered-empty pool list still toasts at the once dialog', state.toasts.length, 1)
  ok('and with the plain true sentence there too',
    /No pool is available for replication/.test(state.toasts[0] || ''), state.toasts[0])
  eq('no alert for a read that answered', state.alerts.length, 0)
  eq('and still no dialog', lastWindow, null)
}

// --- 7d. cr4 (D-32): the once dialog after a FAILED SNAPSHOT read -----------------
// The snapshot combo used to keep '(loading snapshots…)' forever. The field
// now says what could not be read, with the reason, and what Replicate does
// instead — and pressing Replicate keeps that promise: the POST names no
// snapshot, so the daemon sends the newest when the run starts.
{
  reset()
  state.get = baseGets({
    '/pools/tank/datasets//snapshots': () => Promise.reject(
      new Error('503 UNAVAILABLE: the snapshots of dataset tank could not be read')),
  })
  state.post = {
    '/pools/tank/datasets//replicate/plan':
      { data: { mode: 'incremental', estimatedBytes: 20480, baseSnapshot: 'snapA' } },
  }
  lastWindow = null
  ANAS.replication.openReplicateOnce('n1', fakeGrid())
  await settle()
  const win = lastWindow
  ok('the once dialog opens (its pools answered)', !!win && !!win.down('#snapshot'))
  const snapFld = win.down('#snapshot')
  const shown = String(snapFld.emptyText || '')
  ok('the field says the snapshot list could not be read',
    /The snapshot list could not be read/.test(shown), shown)
  ok('that sentence carries the reason from the daemon', /503 UNAVAILABLE/.test(shown), shown)
  ok('and says what Replicate sends instead',
    /Replicate sends the newest snapshot/.test(shown), shown)
  ok('nothing on the field pretends the read is still pending',
    !/\(loading snapshots/.test(shown), shown)
  eq('the failed read offers no snapshot rows', snapFld.getStore().rows().length, 0)

  // The promise the sentence makes: press Replicate.
  const submit = win.down('#onceSubmit')
  eq('Replicate is open (the plan computed)', submit.disabled, false)
  submit.handler(submit)
  eq('one run went out', state.requests.length, 1)
  const sent = state.requests[0] || { path: '', body: {} }
  eq('as the replicate POST', sent.path, '/pools/tank/datasets//replicate')
  ok('naming no snapshot: the daemon sends the newest',
    sent.body.snapshot === undefined && sent.body.snapshotFirst === undefined,
    JSON.stringify(sent.body))
}

// --- 7e. Control: an answered snapshot list is unchanged --------------------------
{
  reset()
  state.get = baseGets({
    '/pools/tank/datasets//snapshots': { data: [{ snapshotName: 'snapB', created: 1730000000 }] },
  })
  state.post = {
    '/pools/tank/datasets//replicate/plan':
      { data: { mode: 'incremental', estimatedBytes: 1024, baseSnapshot: 'snapB' } },
  }
  lastWindow = null
  ANAS.replication.openReplicateOnce('n1', fakeGrid())
  await settle()
  const win = lastWindow
  const snapFld = win.down('#snapshot')
  eq('control: the answered list preselects the newest',
    snapFld.getValue(), ANAS.replication.NEWEST_SNAPSHOT)
  ok('control: the field carries no unreadable notice',
    !/could not be read/.test(String(snapFld.emptyText || '')), String(snapFld.emptyText))
  eq('control: the field is not marked invalid', snapFld.invalidText, undefined)
  const submit = win.down('#onceSubmit')
  submit.handler(submit)
  eq('control: one run went out', state.requests.length, 1)
  ok('control: still naming no snapshot', state.requests[0].body.snapshot === undefined,
    JSON.stringify(state.requests[0].body))
}

// --- 7f. cr4 fold: a FAILED snapshot read's sentence does not outlive the read --
// The failure sentence was set on the field and never replaced. Switch to a
// dataset whose read ANSWERS EMPTY: the old sentence would stand as fact for a
// read that did not fail, and "(loading snapshots…)" would pretend to wait.
{
  reset()
  state.get = baseGets({
    '/pools/tank/datasets//snapshots': () => Promise.reject(
      new Error('503 UNAVAILABLE: the snapshots of dataset tank could not be read')),
    '/pools/backup/datasets//snapshots': { data: [] },
  })
  lastWindow = null
  ANAS.replication.openReplicateOnce('n1', fakeGrid())
  await settle()
  const win = lastWindow
  const snapFld = win.down('#snapshot')
  ok('7f: the failed read said so first', /could not be read/.test(String(snapFld.emptyText || '')),
    String(snapFld.emptyText))
  win.down('#srcPool').setValue('backup')
  await settle()
  const shown = String(snapFld.emptyText || '')
  ok('7f: the answered read drops the failure sentence', !/could not be read/.test(shown), shown)
  ok('7f: and does not pretend the read is still in flight', !/\(loading snapshots/.test(shown), shown)
  ok('7f: it says the dataset has nothing to send',
    /no snapshot to replicate/.test(shown), shown)
  eq('7f: with no rows to pick', snapFld.getStore().rows().length, 0)
}

// --- 7g. cr4 fold: an answered non-empty list restores the ordinary text --------
{
  reset()
  state.get = baseGets({
    '/pools/tank/datasets//snapshots': () => Promise.reject(
      new Error('503 UNAVAILABLE: the snapshots of dataset tank could not be read')),
    '/pools/backup/datasets//snapshots': { data: [{ snapshotName: 'snapC', created: 1730000000 }] },
  })
  lastWindow = null
  ANAS.replication.openReplicateOnce('n1', fakeGrid())
  await settle()
  const win = lastWindow
  const snapFld = win.down('#snapshot')
  win.down('#srcPool').setValue('backup')
  await settle()
  const shown = String(snapFld.emptyText || '')
  ok('7g: the answered list drops the failure sentence', !/could not be read/.test(shown), shown)
  ok('7g: the field is back to its ordinary placeholder', /\(loading snapshots/.test(shown), shown)
  eq('7g: and the newest is preselected', snapFld.getValue(), ANAS.replication.NEWEST_SNAPSHOT)
}

// --- 7h. cr4 fold: THIS node's pool list failing at the location picker --------
// loadLocationPools' local branch ignored the `unreadable` marker D-32 added,
// so a failed GET /pools rendered as an ordinary empty dropdown. It takes the
// free-text shape a failed far side takes, with the reason in view.
{
  reset()
  state.get = baseGets({
    '/replication/locations': { data: { peers: ['nas2'], remotes: [] } },
    '/replication/peers/nas2/pools': { data: ['backup'] },
  })
  lastWindow = null
  ANAS.replication.openReplicateOnce('n1', fakeGrid())
  await settle()
  const win = lastWindow
  const combo = win.down('#targetPool')
  win.down('#targetLocation').setValue('peer:nas2')
  await settle()
  eq('7h: the peer\'s pools load into the combo',
    combo.getStore().rows().map(r => r.name).join(','), 'backup')

  // THIS node's pool list now fails.
  state.get['/pools'] = () => Promise.reject(new Error('502 BAD GATEWAY: anasd is not answering'))
  win.down('#targetLocation').setValue('local')
  await settle()
  const shown = String(combo.emptyText || '')
  ok('7h: the failure is NOT rendered as an ordinary empty dropdown',
    /this node's pools could not be read/.test(shown), shown)
  ok('7h: it does not claim a reach that happened', !/could not reach/.test(shown), shown)
  ok('7h: the reason is said once, in view',
    state.toasts.some(m => /The pools could not be read/.test(m) && /502 BAD GATEWAY/.test(m)),
    JSON.stringify(state.toasts))
  eq('7h: the combo takes free-text entry', combo.editable, true)
}

// --- 7i. cr4 fold: the once dialog refuses a source from an unread listing -----
// loadDatasetOptions dropped the `unreadable` marker, so the once dialog's
// source combo offered "(pool root)" from a listing that could not be read.
// It now offers none, says why in the field, and the save refuses by name.
{
  reset()
  state.get = baseGets({
    '/pools/tank/datasets': () => Promise.reject(
      new Error('503 UNAVAILABLE: the datasets of pool tank could not be read')),
    '/pools/tank/datasets//snapshots': { data: [] },
  })
  state.post = {
    '/pools/tank/datasets//replicate/plan':
      { data: { mode: 'incremental', estimatedBytes: 20480, baseSnapshot: 'snapA' } },
  }
  lastWindow = null
  ANAS.replication.openReplicateOnce('n1', fakeGrid())
  await settle()
  const win = lastWindow
  const fld = win.down('#srcDataset')
  ok('7i: the field says the listing could not be read, with the reason',
    /The datasets of this pool could not be read/.test(String(fld.invalidText || ''))
    && /503 UNAVAILABLE/.test(String(fld.invalidText || '')), String(fld.invalidText))
  eq('7i: a read that failed offers no "(pool root)"', fld.getStore().rows().length, 0)
  eq('7i: the field is marked invalid', fld.invalid, true)
  const submit = win.down('#onceSubmit')
  submit.handler(submit)
  eq('7i: Replicate sends NOTHING', state.requests.length, 0)
  eq('7i: the form gate refuses silently', state.alerts.length, 0)
  fld.clearInvalid()
  submit.handler(submit)
  eq('7i: the named backstop still sends NOTHING', state.requests.length, 0)
  ok('7i: naming the pool and the reason',
    /tank/.test(alertMsg()) && /could not be read/.test(alertMsg()), alertMsg())

  // Control: an answered listing offers its rows and leaves the field unmarked.
  reset()
  state.get = baseGets()
  lastWindow = null
  ANAS.replication.openReplicateOnce('n1', fakeGrid())
  await settle()
  const ok2 = lastWindow
  eq('control: an answered listing offers the pool root and its datasets',
    ok2.down('#srcDataset').getStore().rows().map(r => r.rel).join(','), ',media')
  ok('control: and leaves the field unmarked',
    !ok2.down('#srcDataset').invalid, String(ok2.down('#srcDataset').invalidText))
}

// =============================================================================
//  #40 — snapshot schedule edit
// =============================================================================

const AHR_SCHED = {
  id: 'vault-daily',
  name: 'Vault daily',
  target: { kind: 'ahr', pool: 'vault' },
  cadence: 'daily',
  retention: { daily: 7 },
  notify: 'on-failure',
  enabled: true,
}

function schedGets(extra) {
  return Object.assign({
    '/pools': POOLS,
    '/pools/tank/datasets': DATASETS,
    '/ahr': { data: [{ name: 'vault', subvolLayout: true }, { name: 'attic', subvolLayout: true }] },
  }, extra || {})
}

// --- 8. AHR inventory came back EMPTY (the fail-open [] of #40) -----------------
{
  reset()
  state.get = schedGets({ '/ahr': { data: [] } })
  const win = await openSchedule(AHR_SCHED)

  eq('the stored KIND stands — no flip to the only inventory that answered',
    win.down('#targetKind').getValue(), 'ahr')
  eq('the stored AHR pool stands', win.down('#ahrPool').getValue(), 'vault')
  ok('the kind combo offers the stored kind, marked',
    win.down('#targetKind').getStore().rows().some(r => r.kind === 'ahr' && /unavailable/.test(r.label)),
    JSON.stringify(win.down('#targetKind').getStore().rows()))
  eq('Save is disabled', win.down('#submit').disabled, true)
  ok('the reason is named', /AHR/.test(noteHtml(win)), noteHtml(win))

  pressSave(win)
  eq('pressing Save sends NOTHING', state.requests.length, 0)
  eq('and says why', state.alerts.length, 1)
}

// --- 9. An AHR pool missing from a NON-empty list -------------------------------
{
  reset()
  state.get = schedGets({ '/ahr': { data: [{ name: 'attic', subvolLayout: true }] } })
  const win = await openSchedule(AHR_SCHED)
  eq('the stored pool is not swapped for the first one listed', win.down('#ahrPool').getValue(), 'vault')
  eq('Save is disabled', win.down('#submit').disabled, true)
  pressSave(win)
  eq('pressing Save sends NOTHING', state.requests.length, 0)
}

// --- 10. The ZFS branch reads identically (parallel construction) ---------------
{
  reset()
  state.get = schedGets({ '/pools': { data: [{ name: 'backup' }] } })
  const win = await openSchedule({
    id: 'media-daily',
    name: 'Media daily',
    target: { kind: 'zfs', dataset: 'tank/media' },
    cadence: 'daily',
    retention: { daily: 7 },
    enabled: true,
  })
  eq('the stored ZFS pool stands', win.down('#zfsPool').getValue(), 'tank')
  eq('Save is disabled', win.down('#submit').disabled, true)
  pressSave(win)
  eq('pressing Save sends NOTHING', state.requests.length, 0)
}

// --- 11. A healthy schedule edit still saves its stored target ------------------
{
  reset()
  state.get = schedGets()
  const win = await openSchedule(AHR_SCHED)
  eq('Save is open', win.down('#submit').disabled, false)
  win.down('#cadence').setValue('hourly')
  pressSave(win)
  eq('one request went out', state.requests.length, 1)
  const put = state.requests[0] || { path: '', body: { target: {} } }
  eq('as a PUT on the schedule', put.path, '/schedules/vault-daily')
  eq('carrying the stored kind', put.body.target.kind, 'ahr')
  eq('and the stored pool', put.body.target.pool, 'vault')
}

// --- 11b. Both inventories empty: the edit still opens, blocked ----------------
{
  reset()
  state.get = schedGets({ '/pools': { data: [] }, '/ahr': { data: [] } })
  const win = await openSchedule(AHR_SCHED)
  ok('the dialog opens instead of vanishing', !!win && !!win.down('#submit'))
  eq('the stored kind stands', win.down('#targetKind').getValue(), 'ahr')
  eq('Save is disabled', win.down('#submit').disabled, true)
  pressSave(win)
  eq('pressing Save sends NOTHING', state.requests.length, 0)
}

// --- 12. Creating a schedule is unchanged --------------------------------------
{
  reset()
  state.get = schedGets()
  const win = await openSchedule(null)
  eq('a new schedule defaults to a kind that exists', win.down('#targetKind').getValue(), 'zfs')
  eq('Save is open', win.down('#submit').disabled, false)
  eq('no guard note', win.down('#guardNote').hidden, true)
}

// --- 12b. cr4 (D-33): the schedule dialog's dataset read is shut too -------------
// A failed read was already refused by name (win.anasDatasetsUnreadable); the
// in-flight window beside it was open: Save POSTed a schedule whose dataset and
// exclude list had never been displayed. Same rule as test 4b, same guard.
{
  reset()
  state.get = schedGets()
  state.hold = { path: '/pools/tank/datasets' }
  const grid = fakeGrid()
  ANAS.schedules.openDialog('n1', grid, null)
  await settle()
  const win = lastWindow
  eq('Save is disabled while the datasets are in flight', win.down('#submit').disabled, true)
  ok('the guard note says the read is outstanding', /loading/i.test(noteHtml(win)), noteHtml(win))
  pressSave(win)
  eq('a Save inside that window sends NOTHING', state.requests.length, 0)
  state.hold.release()
  state.hold = null
  await settle()
  eq('Save opens once the datasets have answered', win.down('#submit').disabled, false)
  eq('no guard note after the answer', win.down('#guardNote').hidden, true)
}

// =============================================================================
//  #39 companion — the rekeyed remote is repairable, and the key is recorded
// =============================================================================
// 'hostkey-changed' used to be reported as a permanent 'unreachable' whose only
// cure was hand-editing known_hosts, and hostKeyFingerprint was never written by
// anything, so the Host key column read "not pinned" forever.

const OLD_FP = 'SHA256:oldoldoldoldoldoldoldoldoldoldoldoldold01'
const NEW_FP = 'SHA256:newnewnewnewnewnewnewnewnewnewnewnewnew02'

const REGISTRY = {
  data: {
    version: 3,
    remotes: [{ name: 'nas1', host: '10.0.0.9', port: 22, user: 'root', hostKeyFingerprint: OLD_FP }],
    publicKey: 'ssh-ed25519 AAAAPUB anas-replication',
  },
}

/** Open the Remotes manager and hand back its window. */
async function openRemotes() {
  ANAS.replication.openRemotes('n1')
  await settle()
  return lastWindow
}

// --- 13. A changed host key shows BOTH fingerprints and offers re-trust ---------
// cr.64b2-ii wire: the confirmed re-trust POSTs ?retrust=true WITH the shown
// fingerprint in the body, gets 202 { job }, and the panel polls that job —
// its RESULT is the stage object the old synchronous answer used to be.
{
  reset()
  state.get = { '/replication/remotes': REGISTRY }
  state.post = {
    '/replication/remotes/test': { data: { stage: 'hostkey-changed', knownFingerprint: OLD_FP, fingerprint: NEW_FP, detail: 'Host key verification failed.' } },
    '/replication/remotes/test?retrust=true': { job: { id: 'j1' } },
  }
  state.job = { id: 'j1', status: 'completed', result: { stage: 'ok', fingerprint: NEW_FP, zfsVersion: 'zfs-2.2.3' } }
  const mgr = await openRemotes()
  click(mgr, 'anas-btn-remote-add')
  const wizard = lastWindow
  wizard.down('#name').setValue('nas1')
  wizard.down('#host').setValue('10.0.0.9')

  click(wizard, 'anas-btn-remote-testconn')
  await settle()
  const result = wizard.down('#testResult')
  const shown = result._children.map(c => c.html || '').join('')
  ok('the pinned fingerprint is shown', shown.includes(OLD_FP), shown)
  ok('so is the one the host presents now', shown.includes(NEW_FP), shown)
  ok('and the two are labelled, not merged', /Pinned:/.test(shown) && /Presented now:/.test(shown), shown)
  ok('the wording names the innocent explanation', /rebuilt|regenerated/.test(shown), shown)
  ok('and the other one, without theatrics', /something else is/.test(shown), shown)
  ok('the connection is not treated as usable', wizard._tested !== true)

  // Re-trust is a SECOND, explicit decision.
  eq('the probe carried no pin flag', (state.posts[0] || {}).path, '/replication/remotes/test')
  click(result, 'anas-btn-remote-retrust')
  eq('replacing a pinned key asks first', state.confirms.length, 1)
  const question = state.confirms.length ? state.confirms[0].msg : ''
  ok('and repeats both fingerprints in the question',
    question.includes(OLD_FP) && question.includes(NEW_FP), question)
  await settle()
  const retrustPosts = state.posts.filter(p => /retrust=true/.test(p.path))
  eq('the confirmed re-trust is the only request that asks to replace', retrustPosts.length, 1)
  eq('and it carries the SHOWN fingerprint in the body',
    (retrustPosts[0] || {}).body && retrustPosts[0].body.fingerprint, NEW_FP)
  eq('the panel polls the job the door named', state.polls.map(p => p.jobId).join(','), 'j1')
  await settle()
  ok('the job result renders as ok — the connection is usable', wizard._tested === true)

  // ...and the newly pinned key rides along when the remote is saved, so the
  // Host key column stops saying "not pinned".
  click(wizard, 'anas-btn-remote-save')
  eq('the save went out', state.requests.length, 1)
  const saved = state.requests[0] || { body: { remote: {} } }
  eq('carrying the pinned fingerprint', saved.body.remote.hostKeyFingerprint, NEW_FP)
}

// --- 13b. cr.64b2-ii: a re-trust job that FAILS STATE_CHANGED shows both keys ----
// The host stopped presenting the key the operator confirmed. The job refuses
// with both fingerprints in its error; the panel puts them back on screen with
// that sentence, keeps the connection untrusted, and a save sends no fingerprint.
{
  reset()
  state.get = { '/replication/remotes': REGISTRY }
  state.post = {
    '/replication/remotes/test': { data: { stage: 'hostkey-changed', knownFingerprint: OLD_FP, fingerprint: NEW_FP } },
    '/replication/remotes/test?retrust=true': { job: { id: 'j2' } },
  }
  state.job = {
    id: 'j2',
    status: 'failed',
    error: { code: 'STATE_CHANGED', message: `Host '10.0.0.9' presents ${NEW_FP}, not the confirmed fingerprint ${OLD_FP} — known_hosts untouched` },
  }
  const mgr = await openRemotes()
  click(mgr, 'anas-btn-remote-add')
  const wizard = lastWindow
  wizard.down('#name').setValue('nas1')
  wizard.down('#host').setValue('10.0.0.9')
  click(wizard, 'anas-btn-remote-testconn')
  await settle()
  click(wizard.down('#testResult'), 'anas-btn-remote-retrust')
  await settle()
  const retrustPosts = state.posts.filter(p => /retrust=true/.test(p.path))
  eq('the re-trust POST carries the shown fingerprint',
    (retrustPosts[0] || {}).body && retrustPosts[0].body.fingerprint, NEW_FP)
  eq('the panel polls the job', state.polls.map(p => p.jobId).join(','), 'j2')
  const shown = wizard.down('#testResult')._children.map(c => c.html || '').join('')
  ok('the pinned fingerprint is shown again', shown.includes(OLD_FP), shown)
  ok('so is the one the host presents', shown.includes(NEW_FP), shown)
  ok('the job\'s own sentence is on screen', /not the confirmed fingerprint/.test(shown), shown)
  ok('the connection is still not treated as usable', wizard._tested !== true)
  click(wizard, 'anas-btn-remote-save')
  eq('the save went out', state.requests.length, 1)
  const saved = state.requests[0] || { body: { remote: {} } }
  ok('no save sends a fingerprint after a failed pin',
    !('hostKeyFingerprint' in saved.body.remote), JSON.stringify(saved.body.remote))
}

// --- 14. A declined re-trust replaces nothing ----------------------------------
{
  reset()
  state.get = { '/replication/remotes': REGISTRY }
  state.post = {
    '/replication/remotes/test': { data: { stage: 'hostkey-changed', knownFingerprint: OLD_FP, fingerprint: NEW_FP } },
  }
  state.confirmAnswer = 'no'
  const mgr = await openRemotes()
  click(mgr, 'anas-btn-remote-add')
  const wizard = lastWindow
  wizard.down('#host').setValue('10.0.0.9')
  click(wizard, 'anas-btn-remote-testconn')
  await settle()
  click(wizard.down('#testResult'), 'anas-btn-remote-retrust')
  await settle()
  eq('nothing asked to replace the pin', state.posts.filter(p => /retrust/.test(p.path)).length, 0)
}

// --- 15. Editing a remote never blanks its pinned key --------------------------
{
  reset()
  state.get = { '/replication/remotes': REGISTRY }
  const mgr = await openRemotes()
  const grid = mgr.down('#remotesGrid')
  grid.listeners.itemdblclick(grid, makeRecord({ raw: REGISTRY.data.remotes[0] }))
  const wizard = lastWindow
  wizard.down('#user').setValue('backup')
  click(wizard, 'anas-btn-remote-save')
  eq('the edit went out', state.requests.length, 1)
  const edited = state.requests[0] || { body: { remote: {} } }
  eq('with the stored fingerprint intact', edited.body.remote.hostKeyFingerprint, OLD_FP)
  eq('and the edited field applied', edited.body.remote.user, 'backup')
}

// --- 15b. cr.62 (review L9): the GET no longer creates the cluster key ---------
// A node that never made one answers publicKey ''. The window says so and
// offers Create cluster key — the POST that makes it — instead of a read
// that wrote /etc/pve/priv as a side effect.
{
  reset()
  state.get = { '/replication/remotes': { data: { ...REGISTRY.data, publicKey: '' } } }
  const mgr = await openRemotes()
  const createKey = mgr.down('#createPublicKey')
  ok('cr.62: a Create cluster key button exists', !!createKey)
  eq('cr.62: it is shown while the node has no key', createKey && createKey.hidden, false)
  ok('cr.62: the key field says there is none yet',
    /no cluster key yet/.test(mgr.down('#publicKey').getValue() || ''), mgr.down('#publicKey').getValue())
  createKey.handler(createKey)
  await settle()
  eq('cr.62: Create POSTs the keypair verb as a job',
    state.requests.map(r => `${r.method} ${r.path}`).join(' | '), 'post /replication/remotes/keypair')

  reset()
  state.get = { '/replication/remotes': REGISTRY }
  const mgr2 = await openRemotes()
  eq('cr.62: with a key, Create is hidden', mgr2.down('#createPublicKey').hidden, true)
  eq('cr.62: and nothing was posted by opening the window', state.requests.length, 0)
}

// =============================================================================
//  pvepool.2 (U2) — the pickers list PVE pools and omit what PVE owns
// =============================================================================
//
// The pool pickers offer EVERY pool now — PVE's included. The dataset pickers
// omit what PVE OWNS (any kind, the real ANAS.pve helper from 10-api.js —
// this harness loads it) and keep the siblings. Against an older daemon (no
// per-node `pve` field in the payload) a pool PVE names keeps the whole-pool
// rule: every one of its datasets is omitted.

const PVE_POOL = { name: 'rpool', size: 8 * 1024 * 1024 * 1024, pveStorages: [{ storage: 'local-zfs', type: 'zfspool' }] }
const OWNER = (kind, ds) => ({ kind, storage: 'local-zfs', reason: `PVE storage local-zfs owns ${ds}` })
// The live contract (pvepool.1): owned rows carry `pve`, siblings carry nothing.
// A bare-pool storage — the pool root itself is owned.
const PVE_DS = { data: [
  { name: 'rpool', pve: OWNER('storage-root', 'rpool') },
  { name: 'rpool/vm-100-disk-0', pve: OWNER('guest-volume', 'rpool/vm-100-disk-0') },
  { name: 'rpool/media' },
] }
// The SAME pool on an older daemon: no row carries a `pve` field.
const PVE_DS_SKEW = { data: [
  { name: 'rpool' },
  { name: 'rpool/vm-100-disk-0' },
  { name: 'rpool/media' },
] }

// --- 16. Replication: the PVE pool appears, owned rows omitted, sibling kept ---
{
  reset()
  state.get = baseGets({
    '/pools': { data: [{ name: 'tank' }, PVE_POOL] },
    '/pools/rpool/datasets': PVE_DS,
  })
  const win = await openTask(null)
  ok('pve2(repl): the PVE pool appears in the source pool picker',
    win.down('#sourcePool').getStore().rows().some(r => r.name === 'rpool'),
    JSON.stringify(win.down('#sourcePool').getStore().rows()))
  ok('pve2(repl): …and in the target pool picker',
    win.down('#targetPool').getStore().rows().some(r => r.name === 'rpool'))

  win.down('#sourcePool').setValue('rpool')
  await settle()
  eq('pve2(repl): owned root + guest volume omitted, the sibling is listed',
    JSON.stringify(win.down('#sourceDataset').getStore().rows().map(r => r.rel)), JSON.stringify(['media']))
}

// --- 17. Replication, skew: no per-node field ⇒ the whole-pool rule ----------
{
  reset()
  state.get = baseGets({
    '/pools': { data: [{ name: 'tank' }, PVE_POOL] },
    '/pools/rpool/datasets': PVE_DS_SKEW,
  })
  const win = await openTask(null)
  win.down('#sourcePool').setValue('rpool')
  await settle()
  eq('pve2(repl skew): EVERY dataset of the PVE pool is omitted',
    win.down('#sourceDataset').getStore().rows().length, 0)
  win.down('#sourcePool').setValue('tank')
  await settle()
  eq('pve2(repl skew): the ANAS pool\'s datasets are untouched',
    JSON.stringify(win.down('#sourceDataset').getStore().rows().map(r => r.rel)), JSON.stringify(['', 'media']))
}

// --- 18. Schedule: the PVE pool appears, owned rows omitted, sibling kept ----
{
  reset()
  state.get = schedGets({
    '/pools': { data: [{ name: 'tank' }, PVE_POOL] },
    '/pools/rpool/datasets': PVE_DS,
  })
  const win = await openSchedule(null)
  ok('pve2(sched): the PVE pool appears in the ZFS pool picker',
    win.down('#zfsPool').getStore().rows().some(r => r.name === 'rpool'),
    JSON.stringify(win.down('#zfsPool').getStore().rows()))

  win.down('#zfsPool').setValue('rpool')
  await settle()
  eq('pve2(sched): owned root + guest volume omitted, the sibling is listed',
    JSON.stringify(win.down('#zfsDataset').getStore().rows().map(r => r.rel)), JSON.stringify(['media']))
}

// --- 19. Schedule, skew: no per-node field ⇒ the whole-pool rule -------------
{
  reset()
  state.get = schedGets({
    '/pools': { data: [{ name: 'tank' }, PVE_POOL] },
    '/pools/rpool/datasets': PVE_DS_SKEW,
  })
  const win = await openSchedule(null)
  win.down('#zfsPool').setValue('rpool')
  await settle()
  eq('pve2(sched skew): EVERY dataset of the PVE pool is omitted',
    win.down('#zfsDataset').getStore().rows().length, 0)
}

// =============================================================================
//  snapx.1 (#71) — exclude datasets from a recursive snapshot schedule
// =============================================================================
//
// The Exclude picker shows only for a recursive ZFS schedule, lists the
// target's STRICT descendants from the same dataset listing the target picker
// reads (PVE-owned rows kept and badged: excluding guest volumes is the use
// case), follows the target, and its picks ride the body only when non-empty.
// Edit seeds the stored list, keeping a stored entry the listing lost (marked);
// a toggle and the grid row carry the list too.

const SNAPX_DS = { data: [
  { name: 'tank' },
  { name: 'tank/media' },
  { name: 'tank/media/raw' },
  { name: 'tank/pve', pve: OWNER('storage-root', 'tank/pve') },
  { name: 'tank/pve/vm-100-disk-0', pve: OWNER('guest-volume', 'tank/pve/vm-100-disk-0') },
] }

function snapxGets() {
  return schedGets({ '/pools': { data: [{ name: 'tank' }] }, '/pools/tank/datasets': SNAPX_DS })
}

// --- 20. Create: hidden until Recursive; lists descendants; picks are sent ------
{
  reset()
  state.get = snapxGets()
  const win = await openSchedule(null)
  const excl = win.down('#exclude')
  ok('snapx: the Exclude picker exists', !!excl)
  eq('snapx: hidden while Recursive is off', excl && excl.hidden, true)
  win.down('#recursive').setValue(true)
  eq('snapx: shown once Recursive is ticked', excl && excl.hidden, false)
  eq('snapx: its hint shows with it', win.down('#excludeHint').hidden, false)
  const rows = excl ? excl.getStore().rows() : []
  eq('snapx: lists every strict descendant of the pool root, owned ones included',
    JSON.stringify(rows.map(r => r.name)),
    JSON.stringify(['tank/media', 'tank/media/raw', 'tank/pve', 'tank/pve/vm-100-disk-0']))
  const pveRow = rows.find(r => r.name === 'tank/pve/vm-100-disk-0') || {}
  ok('snapx: an owned row carries the PVE badge', /anas-gfx-badge/.test(pveRow.badge || ''), JSON.stringify(pveRow))
  eq('snapx: an unowned row carries none', (rows.find(r => r.name === 'tank/media') || {}).badge, '')

  win.down('#name').setValue('Hourly tank')
  win.down('#id').setValue('hourly-tank')
  excl.setValue(['tank/pve'])
  pressSave(win)
  const post = state.requests[0] || { body: {} }
  eq('snapx: create POSTs', post.method, 'post')
  eq('snapx: recursive is sent', post.body.recursive, true)
  eq('snapx: the picked dataset is sent as exclude', JSON.stringify(post.body.exclude), JSON.stringify(['tank/pve']))

  // Retarget to tank/media: only ITS descendants remain, the stale pick drops.
  win.down('#zfsDataset').setValue('media')
  eq('snapx: the options follow the picked target',
    JSON.stringify(excl.getStore().rows().map(r => r.name)), JSON.stringify(['tank/media/raw']))
  eq('snapx: a pick that is no longer a descendant is dropped', JSON.stringify(excl.getValue()), JSON.stringify([]))

  // Unticking Recursive hides the picker and sends no exclude at all.
  win.down('#zfsDataset').setValue('')
  excl.setValue(['tank/media'])
  win.down('#recursive').setValue(false)
  eq('snapx: hidden again when Recursive is unticked', excl.hidden, true)
  pressSave(win)
  const second = state.requests[1] || { body: {} }
  ok('snapx: a non-recursive save sends no exclude key', !('exclude' in second.body), JSON.stringify(second.body))
  ok('snapx: …and no recursive key', !('recursive' in second.body), JSON.stringify(second.body))
}

// --- 21. Recursive with nothing excluded sends `exclude: []` --------------------
// 0.4.2 test-review C5: the daemon keeps the STORED list when a PUT body has
// no `exclude` key (a 0.4.1 UI's toggle/edit), so this UI always sends the key
// on a recursive ZFS schedule — `[]` when nothing is excluded — or clearing
// the list in the dialog would be ignored. (The daemon stores `[]` as no list.)
{
  reset()
  state.get = snapxGets()
  const win = await openSchedule(null)
  win.down('#name').setValue('Hourly tank')
  win.down('#id').setValue('hourly-tank')
  win.down('#recursive').setValue(true)
  pressSave(win)
  const body = (state.requests[0] || { body: {} }).body
  eq('snapx: recursive alone is the plain -r body', body.recursive, true)
  eq('snapx: with an explicit empty exclude list', JSON.stringify(body.exclude), '[]')
}

// --- 21b. Edit: clearing every pick sends `exclude: []` (not an absent key) -----
{
  reset()
  state.get = snapxGets()
  const win = await openSchedule({
    id: 'hourly-tank',
    name: 'Hourly tank',
    target: { kind: 'zfs', dataset: 'tank' },
    cadence: 'hourly',
    retention: { hourly: 24 },
    recursive: true,
    exclude: ['tank/pve'],
    notify: 'on-failure',
    enabled: true,
  })
  win.down('#exclude').setValue([])
  pressSave(win)
  const put = state.requests[0] || { body: {} }
  eq('snapx(edit): a cleared list is saved as a PUT', put.method, 'put')
  eq('snapx(edit): …carrying exclude: []', JSON.stringify(put.body.exclude), '[]')
}

// --- 21c. Toggle of a recursive schedule with no list sends `exclude: []` ------
{
  reset()
  const sched = {
    id: 'hourly-tank',
    name: 'Hourly tank',
    target: { kind: 'zfs', dataset: 'tank' },
    cadence: 'hourly',
    retention: { hourly: 24 },
    recursive: true,
    notify: 'on-failure',
    enabled: true,
  }
  const row = ANAS.schedules.scheduleRow({ schedule: sched, lastRunResult: 'success' })
  ANAS.schedules.toggle('n1', fakeGrid(), { get: k => row[k] })
  const put = state.requests[0] || { body: {} }
  eq('snapx(toggle): a recursive ZFS toggle always sends the key', JSON.stringify(put.body.exclude), '[]')
}

// --- 22. Edit: the stored list seeds the picker; a lost entry stays, marked -----
{
  reset()
  state.get = snapxGets()
  const stored = {
    id: 'hourly-tank',
    name: 'Hourly tank',
    target: { kind: 'zfs', dataset: 'tank' },
    cadence: 'hourly',
    retention: { hourly: 24 },
    recursive: true,
    exclude: ['tank/gone', 'tank/pve'],
    notify: 'on-failure',
    enabled: true,
  }
  const win = await openSchedule(stored)
  const excl = win.down('#exclude')
  eq('snapx(edit): the picker is shown for a stored recursive schedule', excl.hidden, false)
  eq('snapx(edit): the stored picks are selected',
    JSON.stringify(excl.getValue()), JSON.stringify(['tank/gone', 'tank/pve']))
  const gone = excl.getStore().rows().find(r => r.name === 'tank/gone') || {}
  ok('snapx(edit): a stored entry the listing lost is kept and marked', /unavailable/.test(gone.label || ''), JSON.stringify(gone))
  pressSave(win)
  const put = state.requests[0] || { body: {} }
  eq('snapx(edit): saved as a PUT', put.method, 'put')
  eq('snapx(edit): the stored list round-trips', JSON.stringify(put.body.exclude), JSON.stringify(['tank/gone', 'tank/pve']))
}

// --- 23. The toggle and the grid row carry the list -----------------------------
{
  reset()
  const sched = {
    id: 'hourly-tank',
    name: 'Hourly tank',
    target: { kind: 'zfs', dataset: 'tank' },
    cadence: 'hourly',
    retention: { hourly: 24 },
    recursive: true,
    exclude: ['tank/pve'],
    notify: 'on-failure',
    enabled: true,
  }
  const row = ANAS.schedules.scheduleRow({ schedule: sched, lastRunResult: 'success' })
  const rec = { get: k => row[k] }
  ANAS.schedules.toggle('n1', fakeGrid(), rec)
  const put = state.requests[0] || { body: {} }
  eq('snapx(toggle): flips enabled', put.body.enabled, false)
  eq('snapx(toggle): keeps the exclude list', JSON.stringify(put.body.exclude), JSON.stringify(['tank/pve']))
  const html = ANAS.schedules.renderTarget(null, {}, rec)
  ok('snapx(grid): the row says "1 excluded"', /\(-r, 1 excluded\)/.test(html), html)
  ok('snapx(grid): the tooltip names the dataset', /excluded: tank\/pve/.test(html), html)
  const plain = Object.assign({}, row, { exclude: [] })
  const plainHtml = ANAS.schedules.renderTarget(null, {}, { get: k => plain[k] })
  ok('snapx(grid): a plain recursive row still reads (-r)', />\(-r\)</.test(plainHtml), plainHtml)
}

// =============================================================================
//  cr5.rt — the retention presets are the chosen cadence's own bucket
// =============================================================================

// The labels the dialog offers per cadence, verbatim (Recommended, Minimal,
// Aggressive, Custom), and the one-bucket policy each sends.
const PRESET_LABELS = {
  frequently: ['Recommended: 8 15-minute snapshots (2 hours)', 'Minimal: 4 15-minute snapshots (1 hour)', 'Aggressive: 96 15-minute snapshots (24 hours)'],
  hourly: ['Recommended: 36 hourly snapshots (36 hours)', 'Minimal: 24 hourly snapshots (24 hours)', 'Aggressive: 48 hourly snapshots (48 hours)'],
  daily: ['Recommended: 30 daily snapshots (30 days)', 'Minimal: 7 daily snapshots (7 days)', 'Aggressive: 90 daily snapshots (90 days)'],
  weekly: ['Recommended: 8 weekly snapshots (8 weeks)', 'Minimal: 4 weekly snapshots (4 weeks)', 'Aggressive: 12 weekly snapshots (12 weeks)'],
  monthly: ['Recommended: 12 monthly snapshots (12 months)', 'Minimal: 6 monthly snapshots (6 months)', 'Aggressive: 24 monthly snapshots (24 months)'],
  yearly: ['Recommended: 5 yearly snapshots (5 years)', 'Minimal: 2 yearly snapshots (2 years)', 'Aggressive: 10 yearly snapshots (10 years)'],
}
const TIER_ORDER = ['balanced', 'minimal', 'aggressive']

/** The six keep-N fields as a policy of the counts above 0 (what retentionFromFields sends). */
function keepFields(win) {
  const out = {}
  for (const b of ['frequently', 'hourly', 'daily', 'weekly', 'monthly', 'yearly']) {
    const n = Number(win.down(`#keep-${b}`).getValue())
    if (n > 0) { out[b] = n }
  }
  return out
}

// --- 24. The panel's table is the shared one --------------------------------------
eq('rt: the panel preset table equals the shared SNAPSHOT_RETENTION_PRESETS',
  JSON.stringify(ANAS.schedules.RETENTION_PRESETS), JSON.stringify(SNAPSHOT_RETENTION_PRESETS))

// cr5.rt wording: the panel's operator word per bucket equals the shared
// retentionBucketWord — the 15-minute bucket reads '15-minute' here too.
eq('rt: every panel bucket label equals the shared retentionBucketWord',
  JSON.stringify(ANAS.schedules.BUCKETS.map(b => [b.key, b.label])),
  JSON.stringify(RetentionBucket.options.map(k => [k, retentionBucketWord(k)])))

// --- 25. Create: every cadence x preset fills and sends `{ cadence: N }` ----------
for (const cadence of Object.keys(PRESET_LABELS)) {
  for (let ti = 0; ti < TIER_ORDER.length; ti++) {
    const tier = TIER_ORDER[ti]
    reset()
    state.get = schedGets()
    const win = await openSchedule(null)
    win.down('#name').setValue('Rt')
    win.down('#id').setValue('rt')
    win.down('#cadence').setValue(cadence)
    eq(`rt(${cadence}): the presets are relabelled for the cadence`,
      JSON.stringify(win.down('#preset').getStore().rows().map(r => r.label)),
      JSON.stringify([...PRESET_LABELS[cadence], 'Custom…']))
    win.down('#preset').setValue(tier)
    const want = { [cadence]: SNAPSHOT_RETENTION_PRESETS[cadence][tier] }
    eq(`rt(${cadence}/${tier}): the fields hold its own bucket only`, JSON.stringify(keepFields(win)), JSON.stringify(want))
    pressSave(win)
    const post = state.requests[0] || { body: {} }
    eq(`rt(${cadence}/${tier}): the create sends that policy`, JSON.stringify(post.body.retention), JSON.stringify(want))
    eq(`rt(${cadence}/${tier}): with that cadence`, post.body.cadence, cadence)
  }
}

// --- 26. Create: the default is Recommended, and follows a cadence change ---------
{
  reset()
  state.get = schedGets()
  const win = await openSchedule(null)
  eq('rt(create): opens on Recommended', win.down('#preset').getValue(), 'balanced')
  eq('rt(create): a daily schedule keeps 30 daily', JSON.stringify(keepFields(win)), JSON.stringify({ daily: 30 }))
  win.down('#cadence').setValue('weekly')
  eq('rt(create): still Recommended after the cadence change', win.down('#preset').getValue(), 'balanced')
  eq('rt(create): the counts follow the cadence (the finding\'s weekly keeps 8, not 1)',
    JSON.stringify(keepFields(win)), JSON.stringify({ weekly: 8 }))
}

// --- 27. Edit: a stored preset is recognised on its cadence; anything else is Custom --
{
  reset()
  state.get = schedGets()
  const win = await openSchedule(Object.assign({}, AHR_SCHED, { cadence: 'weekly', retention: { weekly: 8 } }))
  eq('rt(edit): a stored weekly 8 opens on Recommended', win.down('#preset').getValue(), 'balanced')
  eq('rt(edit): with the weekly labels', win.down('#preset').getStore().rows()[0].label, PRESET_LABELS.weekly[0])
}
{
  reset()
  state.get = schedGets()
  // The finding's stored shape: a weekly schedule on the old "36h / 30d / 12m".
  const old = Object.assign({}, AHR_SCHED, { cadence: 'weekly', retention: { hourly: 36, daily: 30, monthly: 12 } })
  const win = await openSchedule(old)
  eq('rt(edit): the old shape opens on Custom', win.down('#preset').getValue(), 'custom')
  eq('rt(edit): with the advanced counts open', win.down('#advanced').collapsed, false)
  eq('rt(edit): showing the stored counts', JSON.stringify(keepFields(win)), JSON.stringify({ hourly: 36, daily: 30, monthly: 12 }))
  win.down('#cadence').setValue('daily')
  eq('rt(edit): a cadence change on Custom leaves the operator\'s counts alone',
    JSON.stringify(keepFields(win)), JSON.stringify({ hourly: 36, daily: 30, monthly: 12 }))
  win.down('#preset').setValue('minimal')
  pressSave(win)
  const put = state.requests[0] || { body: {} }
  eq('rt(edit): picking a preset sends its one bucket', JSON.stringify(put.body.retention), JSON.stringify({ daily: 7 }))
}

// --- 28. The grid and the detail say what the daemon says the schedule keeps -----
{
  reset()
  const WARN = 'ANAS keeps only the newest snapshot this schedule takes: its retention keeps 0 weekly snapshots. '
    + 'Edit the schedule and set "keep weekly" to how many to keep, or pick a retention preset.'
  const old = Object.assign({}, AHR_SCHED, { cadence: 'weekly', retention: { hourly: 36, daily: 30, monthly: 12 } })
  const bad = ANAS.schedules.scheduleRow({ schedule: old, lastRunResult: 'success',
    keeps: { bucket: 'weekly', count: 1, ownBucket: 'unset', warning: WARN } })
  const badHtml = ANAS.schedules.renderRetention(null, {}, { get: k => bad[k] })
  ok('rt(grid): an unset row says only the newest is kept', />only the newest weekly</.test(badHtml), badHtml)
  ok('rt(grid): never the stored "36h / 30d / 12m"', !/36h/.test(badHtml), badHtml)
  ok('rt(grid): its tip is the daemon\'s warning, with the way out, encoded', badHtml.includes(`title="${WARN.replace(/"/g, '&quot;')}"`), badHtml)
  const good = ANAS.schedules.scheduleRow({ schedule: Object.assign({}, AHR_SCHED, { retention: { hourly: 36, daily: 30, monthly: 12 } }),
    lastRunResult: 'success', keeps: { bucket: 'daily', count: 30, ownBucket: 'counted' } })
  const goodHtml = ANAS.schedules.renderRetention(null, {}, { get: k => good[k] })
  ok('rt(grid): a counted row says the count of its own bucket', />30 daily</.test(goodHtml), goodHtml)
  ok('rt(grid): and not the buckets that keep none of its snapshots', !/36h|12m/.test(goodHtml), goodHtml)
  const skew = ANAS.schedules.scheduleRow({ schedule: AHR_SCHED, lastRunResult: 'success' })
  const skewHtml = ANAS.schedules.renderRetention(null, {}, { get: k => skew[k] })
  ok('rt(grid): an older daemon (no keeps) shows the stored policy as before', />7d</.test(skewHtml), skewHtml)
  const detail = ANAS.schedules.scheduleDetailHtml({ schedule: old, lastRunResult: 'success', overdue: false,
    keeps: { bucket: 'weekly', count: 1, ownBucket: 'unset', warning: WARN }, unit: '', timer: '' })
  ok('rt(detail): the warning is written out under Retention', detail.includes(`>${WARN.replace(/"/g, '&quot;')}</div>`), detail)
}

// --- 29. Folds 1-3: a Hybrid RAID row's pool-wide count and notices; a refused Custom save
{
  reset()
  const NOTICE = 'Schedule \'Daily vault\' also prunes this pool\'s hourly snapshots: its retention has a "keep hourly" count. Both schedules prune '
    + 'the pool\'s hourly snapshots, so each run of \'Daily vault\' leaves at most 36. '
    + 'Edit \'Daily vault\' and pick a retention preset, or set only its "keep daily" and clear every other count.'
  const ENC = NOTICE.replace(/'/g, '\'').replace(/"/g, '&quot;')
  const hourly = Object.assign({}, AHR_SCHED, { id: 'hourly-vault', cadence: 'hourly', retention: { hourly: 48 } })
  const keeps = { bucket: 'hourly', count: 48, ownBucket: 'counted', scope: 'pool', notices: [{ code: 'pruned-by-other-schedule', warning: NOTICE }] }
  const row = ANAS.schedules.scheduleRow({ schedule: hourly, lastRunResult: 'success', keeps })
  const html = ANAS.schedules.renderRetention(null, {}, { get: k => row[k] })
  ok('rt fold(grid): the row still says its own count', />48 hourly</.test(html), html)
  ok('rt fold 2(grid): on Hybrid RAID the tip says the count is the pool\'s',
    html.includes('title="ANAS keeps the 48 newest hourly snapshots on this Hybrid RAID pool, across all schedules."'), html)
  const zrow = ANAS.schedules.scheduleRow({ schedule: Object.assign({}, hourly, { target: { kind: 'zfs', dataset: 'tank' } }), lastRunResult: 'success',
    keeps: { bucket: 'hourly', count: 48, ownBucket: 'counted', scope: 'schedule' } })
  ok('rt fold 2(grid): a ZFS row keeps today\'s wording',
    ANAS.schedules.renderRetention(null, {}, { get: k => zrow[k] }).includes('title="ANAS keeps the 48 newest hourly snapshots this schedule takes."'))
  ok('rt fold(grid): with an amber mark whose tip is the daemon\'s notice, encoded', html.includes(`fa-exclamation-triangle" aria-hidden="true" title="${ENC}"`), html)
  const detail = ANAS.schedules.scheduleDetailHtml({ schedule: hourly, lastRunResult: 'success', overdue: false, keeps, unit: '', timer: '' })
  ok('rt fold(detail): the notice is written out under Retention', detail.includes(`>${ENC}</div>`), detail)
  // cr5.rt wording: a count of 1 reads in the singular, without the number.
  const oneZfs = ANAS.schedules.scheduleRow({ schedule: Object.assign({}, hourly, { target: { kind: 'zfs', dataset: 'tank' } }), lastRunResult: 'success',
    keeps: { bucket: 'hourly', count: 1, ownBucket: 'counted', scope: 'schedule' } })
  ok('rt count 1(grid): the ZFS tip says the newest hourly snapshot in the singular',
    ANAS.schedules.renderRetention(null, {}, { get: k => oneZfs[k] }).includes('title="ANAS keeps the newest hourly snapshot this schedule takes."'))
  const onePool = ANAS.schedules.scheduleRow({ schedule: hourly, lastRunResult: 'success',
    keeps: { bucket: 'hourly', count: 1, ownBucket: 'counted', scope: 'pool' } })
  ok('rt count 1(grid): the Hybrid RAID tip says the singular with the pool tail',
    ANAS.schedules.renderRetention(null, {}, { get: k => onePool[k] }).includes('title="ANAS keeps the newest hourly snapshot on this Hybrid RAID pool, across all schedules."'))
}
{
  // A Custom count for another period on a Hybrid RAID create: the panel does
  // not judge it; the daemon's 400 sentence reaches the operator through the
  // REAL runJob's refusal box.
  reset()
  state.get = schedGets()
  const REFUSAL = 'This daily schedule can set only "keep daily" on a Hybrid RAID pool. Remove "keep hourly". '
    + 'To keep hourly snapshots, create an hourly schedule on this pool. A Hybrid RAID pool does not record which schedule took a snapshot, so that count would prune other schedules\' snapshots.'
  const sent = []
  state.fetch = (url, opts) => {
    sent.push({ url, body: JSON.parse(opts.body) })
    return Promise.resolve({
      status: 400,
      statusText: 'Bad Request',
      headers: { get: () => null },
      text: () => Promise.resolve(JSON.stringify({ error: { code: 'VALIDATION_ERROR', message: REFUSAL } })),
    })
  }
  const recording = ANAS.runJob
  ANAS.runJob = realRunJob
  try {
    const win = await openSchedule(null)
    win.down('#targetKind').setValue('ahr')
    win.down('#name').setValue('Daily vault')
    win.down('#id').setValue('daily-vault')
    win.down('#keep-hourly').setValue(36)
    eq('rt fold(dialog): typing a count turns the preset to Custom', win.down('#preset').getValue(), 'custom')
    pressSave(win)
    await settle()
  }
  finally {
    ANAS.runJob = recording
  }
  const sentRet = (sent[0] || { body: {} }).body.retention || {}
  eq('rt fold(dialog): the panel sends the counts as typed (it decides nothing)',
    JSON.stringify(Object.keys(sentRet).sort().map(k => [k, sentRet[k]])), JSON.stringify([['daily', 30], ['hourly', 36]]))
  const box = state.msgAlerts[0] || { title: '', msg: '' }
  eq('rt fold(dialog): the refusal box is the create\'s', box.title, 'Create failed')
  eq('rt fold(dialog): it shows the daemon\'s sentence, encoded', box.msg, REFUSAL.replace(/"/g, '&quot;'))
}

// ---- Report -----------------------------------------------------------------

ok('no view warned unexpectedly', state.warnings.length === 0, state.warnings.join(' | '))

if (failures.length) {
  console.error(`FAIL — ${failures.length} of ${checks} checks failed:`)
  for (const f of failures) { console.error(`  ✗ ${f}`) }
  process.exit(1)
}
console.log(`ok — ${checks} edit-guard checks passed`)
