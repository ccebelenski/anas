#!/usr/bin/env node
/*
 * ANAS — pollJob harness (story cr.45, docs/WAVE3-DESIGN.md §7.2).
 *
 * Loads the real 00-core.js + 10-api.js (+ 69-schedules-common.js for the
 * cancel-run flow, and the four view files for the delete-through-runJob
 * cases) in a vm sandbox with a stub Ext, a scripted stub fetch and a FAKE
 * clock: setTimeout records timers and the driver fires them in order,
 * draining microtasks between firings so the real promise chains run. The
 * sandbox's Date.now() IS the fake clock, so pollJob's wall-clock windows
 * (cr.45 review) measure fake time. Nothing sleeps for real.
 *
 * Checked sequences:
 *   a  completes → onComplete once
 *   b  running past maxMs → onStillRunning once, still polling, then
 *      completed → onComplete once (and only then)
 *   b2 maxMs is wall-clock: one still-running poll that takes 30 s to answer
 *      announces onStillRunning at its response
 *   c  still running at maxMs → onComplete NOT called
 *   d  404 → terminal lost: onLost(err), or onFailed(null) without onLost;
 *      polling stops
 *   e  two network errors then success → resumes normal polling, with the
 *      1 s and 2 s retry delays observed
 *   f  60 s without a successful poll → lost contact, onFailed(null); the
 *      <what> interpolation is HTML-encoded (cr.11 idiom)
 *   f2 the lost-contact window is wall-clock: every poll takes 30 s to fail,
 *      so the terminal fires at the first failure whose end is ≥ 60 s after
 *      the last success (~3 polls, ~62 s), not at ~365 s after ~11
 *   g  view destroyed mid-poll → silent stop, no callbacks
 *   h  the cancel-run flow (69-schedules-common.js) toasts "Run cancelled"
 *      only when the cancel job reaches completed
 *   r1–r9 cr.48 ANAS.readJob over this real pollJob: progress, completed,
 *      failed and lost reach their callbacks with NO modal; a door refusal is
 *      onError; Cancel posts the job's own cancel door once (early clicks
 *      wait for the id, a lost race is silent); a pre-cr.48 200 + data is the
 *      result; a view gone before the 202 cancels the orphaned read
 *   i–n a delete that ends failed or lost reloads its grid: the replication
 *      task delete, the snapshot-schedule delete and the backup task delete
 *      (the last through confirmAndRun's 409→confirm→202 dance) each fire the
 *      reload from onFailed when the real runJob → pollJob sees status failed,
 *      and from onFailed(null) when the job is lost (404)
 *   o  a mutation the daemon REFUSED outright (jobRejected): the refusal alert
 *      is the only modal up, and the reload onFailed(null) does rides that
 *      alert's dismiss callback — a reload whose own GET fails cannot replace
 *      the refusal in the singleton Ext.Msg before the operator reads it
 *      (cr.48g, D14)
 *   w1–w9 cr5.jw: a completed job whose result carries operator warnings is
 *      shown those warnings by pollJob itself — ONE box (the door's own title
 *      when it gives one), body encoded, the success toast first, and
 *      onComplete riding the box's dismiss exactly once. Both opt-outs
 *      (alerts: false, warnings: false), the not-warnings shapes (absent /
 *      null / [] / a string / an object / empty strings), a box that cannot
 *      be raised, and the runJob / casWrite submit paths.
 *   s  static (dialog-contracts style): the four doors that used to raise
 *      their own warnings box now only pass warningsTitle — no
 *      warningsHtml / result.warnings left anywhere in their file — and the
 *      backup run door keeps its richer prune/warnings/notices merge with
 *      warnings: false.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = join(HERE, '..', 'src')
const coreSrc = readFileSync(join(SRC, '00-core.js'), 'utf8')
const apiSrc = readFileSync(join(SRC, '10-api.js'), 'utf8')
const schedSrc = readFileSync(join(SRC, '69-schedules-common.js'), 'utf8')
// The four view files: the delete callers (65-replication, 69-snapshots,
// 68-backup) and the scrub loader (69-scrubs) so their flows run against the
// REAL runJob → pollJob. 69-scrubs is loaded for symmetry with the loaders the
// sibling harness exercises; only deleteTask/deleteSchedule are driven here.
const replSrc = readFileSync(join(SRC, '65-replication.js'), 'utf8')
const snapSrc = readFileSync(join(SRC, '69-snapshots.js'), 'utf8')
const backupSrc = readFileSync(join(SRC, '68-backup.js'), 'utf8')
const scrubSrc = readFileSync(join(SRC, '69-scrubs.js'), 'utf8')

// ---- env factory: fresh sandbox, fake clock and scripted fetch per case ----

function makeEnv(handle) {
  const toasts = []
  const alerts = []
  const dismissals = [] // dismiss callbacks the alerts carried (cr.48g)
  const delays = [] // every setTimeout delay in scheduling order
  const calls = [] // every fetch: { method, url }
  let now = 0
  let seq = 0
  const timers = []

  const Ext = {
    String: {
      htmlEncode: function (s) {
        return ('' + s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
          .replace(/>/g, '&gt;').replace(/"/g, '&quot;')
      },
    },
    toast: function (msg) { toasts.push(msg) },
    Msg: {
      // A dismiss callback (cr.48g: jobRejected rides the reload on one) is
      // RECORDED, not answered — the real box stays up until the operator
      // dismisses it, and row o proves the reload waits for exactly that.
      alert: function (title, msg, fn) {
        alerts.push({ title, msg })
        if (fn) { dismissals.push(fn) }
      },
      // The delete callers confirm first; the driver answers 'yes'. The 409
      // confirm path (68-backup) re-uses it for the challenge dialog.
      confirm: function (title, msg, fn) { fn('yes') },
    },
  }

  // A handle's fetch answer: { status, statusText, body, networkError?,
  // confirmCode? } plus delayMs to make a request take wall-clock time — the
  // response lands on a real timer, so pollJob's Date.now() windows measure
  // it. confirmCode is surfaced through X-Anas-Confirm-Code for the 409 dance.
  const sandbox = {
    console,
    Promise,
    // The fake clock doubles as Date.now — pollJob's wall-clock windows
    // (cr.45 review) must be driven by the same timers that fire the polls.
    Date: {
      now: function () { return now },
      parse: Date.parse,
    },
    Ext,
    fetch: function (url, opts) {
      const method = ((opts && opts.method) || 'GET').toUpperCase()
      calls.push({ method, url })
      const r = handle(method, url, calls)
      const respond = function () {
        if (r && r.networkError) return Promise.reject(new Error(r.networkError))
        const body = typeof r.body === 'string' ? r.body : JSON.stringify(r.body)
        return Promise.resolve({
          status: r.status || 200,
          statusText: r.statusText || (r.status === 200 ? 'OK' : 'Err'),
          headers: {
            get: function (name) {
              if (name === 'x-anas-confirm-code' && r && r.confirmCode) {
                return r.confirmCode
              }
              return null
            },
          },
          text: function () { return Promise.resolve(body) },
        })
      }
      if (r && r.delayMs) {
        return new Promise(function (resolve, reject) {
          timers.push({ at: now + r.delayMs, seq: seq++, fn: function () {
            respond().then(resolve, reject)
          } })
        })
      }
      return respond()
    },
    setTimeout: function (fn, ms) {
      delays.push({ at: now, ms: ms || 0 })
      timers.push({ at: now + (ms || 0), seq: seq++, fn })
      return seq
    },
    clearTimeout: function () {},
  }
  sandbox.window = sandbox
  vm.createContext(sandbox)
  vm.runInContext(coreSrc, sandbox, { filename: '00-core.js' })
  vm.runInContext(apiSrc, sandbox, { filename: '10-api.js' })
  vm.runInContext(schedSrc, sandbox, { filename: '69-schedules-common.js' })
  vm.runInContext(replSrc, sandbox, { filename: '65-replication.js' })
  vm.runInContext(snapSrc, sandbox, { filename: '69-snapshots.js' })
  vm.runInContext(backupSrc, sandbox, { filename: '68-backup.js' })
  vm.runInContext(scrubSrc, sandbox, { filename: '69-scrubs.js' })

  // Drain the real promise chains the fired timers kick off (doFetch wraps
  // fetch().then(res.text().then(...)) — a handful of generations).
  async function flush() {
    for (let i = 0; i < 100; i++) await Promise.resolve()
  }

  // Fire every timer due by `limit` (fake ms), oldest first, microtasks
  // drained after each — the poll's own re-schedule lands in this list.
  async function advanceTo(limit) {
    await flush()
    for (;;) {
      timers.sort((a, b) => (a.at - b.at) || (a.seq - b.seq))
      const idx = timers.findIndex(function (t) { return t.at <= limit })
      if (idx === -1) break
      const t = timers.splice(idx, 1)[0]
      now = t.at
      t.fn()
      await flush()
    }
    await flush()
  }

  function jobPolls() {
    return calls.filter(function (c) {
      return c.method === 'GET' && c.url.indexOf('/jobs/') !== -1
    }).length
  }

  // Retry delays = scheduled after the first 500 ms poll: drop the first.
  function scheduledDelays() {
    return delays.map(function (d) { return d.ms })
  }

  // The driver dismissing the most recent alert that carried a callback —
  // what the operator does with the mouse. Answers 'ok' like the real box.
  function dismissLast() {
    const fn = dismissals.pop()
    if (fn) { fn('ok'); return true }
    return false
  }

  return {
    sandbox,
    ANAS: sandbox.window.ANAS,
    toasts,
    alerts,
    calls,
    jobPolls,
    scheduledDelays,
    nowValue: function () { return now },
    advanceTo,
    dismissLast,
  }
}

const run = () => ({ status: 200, body: { job: { id: 'J', status: 'running', operation: 'test.op' } } })
const done = () => ({ status: 200, body: { job: { id: 'J', status: 'completed', operation: 'test.op' } } })
const netErr = () => ({ networkError: 'connect ECONNREFUSED' })

// ---- grid / view stand-ins for the delete → reload cases -------------------
//
// The loader's success path calls setLoading, getStore().loadData/findExact,
// getSelectionModel().getSelection/select and updateButtons — the last walks
// grid.down('#…') and no-ops on null.

function makeGridStub() {
  const grid = {
    destroyed: false,
    destroying: false,
    loading: false,
    _rows: [],
    _sel: [],
    setLoading(v) { grid.loading = !!v },
    getStore: () => store,
    getSelectionModel: () => selModel,
    getSelection: () => grid._sel.slice(),
    down: () => null,
    names() { return grid._rows.map(r => r.get('name')) },
  }
  const store = {
    loadData(rows) {
      grid._rows = (rows || []).map(r => ({ get: k => r[k], data: r }))
      grid._sel = []
    },
    findExact(field, value) {
      return grid._rows.findIndex(r => r.get(field) === value)
    },
  }
  const selModel = {
    select() {},
    getSelection: () => grid._sel.slice(),
  }
  return grid
}

// 68-backup's loadTasks resolves the grid THROUGH the view; the real backup
// window's down('#backupGrid') is stubbed here to return the grid.
function makeBackupView(grid) {
  return {
    destroyed: false,
    destroying: false,
    down: function (q) { return q === '#backupGrid' ? grid : null },
  }
}

// One full reload the fixture answers; grid must have been populated before.
function taskRows(ofName) {
  return { data: [{ task: { name: ofName, source: {}, target: {} }, lastRunResult: 'success' }] }
}

// ---- assertions ----

let failures = 0
function assert(label, cond) {
  if (!cond) {
    failures++
    console.error('FAIL:', label)
  }
  else {
    console.log('ok', label)
  }
}

function count(arr) { return arr.length }
function contains(hay, needle) { return String(hay).indexOf(needle) !== -1 }

async function main() {
  // --- a: completes → onComplete once -------------------------------------
  {
    let polls = 0
    const env = makeEnv(function () { polls++; return polls >= 3 ? done() : run() })
    let completes = 0
    let failed = 0
    let lost = 0
    env.ANAS.pollJob('pve1', 'J', {
      onComplete: function () { completes++ },
      onFailed: function () { failed++ },
      onLost: function () { lost++ },
    })
    await env.advanceTo(60000)
    assert('a: onComplete once', completes === 1)
    assert('a: no onFailed/onLost', failed === 0 && lost === 0)
    assert('a: three polls', env.jobPolls() === 3)
  }

  // --- b: running past maxMs → onStillRunning once, keeps polling, then
  //        completes → onComplete once -------------------------------------
  {
    let polls = 0
    const env = makeEnv(function () { polls++; return polls >= 8 ? done() : run() })
    let completes = 0
    let still = 0
    env.ANAS.pollJob('pve1', 'J', {
      maxMs: 3000,
      onComplete: function () { completes++ },
      onStillRunning: function () { still++ },
    })
    await env.advanceTo(13000) // announced at 3000, then 5 s cadence: 8000, 13000 → completed
    assert('b: onStillRunning once', still === 1)
    assert('b: onComplete once, only after completed', completes === 1)
    assert('b: kept polling after the announcement', env.jobPolls() === 8)
    // Delays: 0.5 s polls to 3 s, then 5 s while announced.
    assert('b: 0.5 s cadence before the announcement',
      env.scheduledDelays().slice(0, 4).join(',') === '500,500,500,500')
    assert('b: 5 s cadence after the announcement',
      env.scheduledDelays().filter(function (d) { return d === 5000 }).length >= 1)
  }

  // --- c: still running at maxMs → onComplete NOT called -------------------
  {
    const env = makeEnv(run)
    let completes = 0
    let still = 0
    env.ANAS.pollJob('pve1', 'J', {
      onComplete: function () { completes++ },
      onStillRunning: function () { still++ },
    })
    await env.advanceTo(60000) // well past the 15 s default
    assert('c: onComplete NOT called while running', completes === 0)
    assert('c: onStillRunning once at maxMs', still === 1)
    assert('c: still polling', env.jobPolls() > 15)
  }

  // --- d: 404 → terminal lost ----------------------------------------------
  {
    const env = makeEnv(function () { return { status: 404, body: { error: { code: 'NOT_FOUND', message: 'no job' } } } })
    let lostErr = 'none'
    let failed = 0
    env.ANAS.pollJob('pve1', 'J', {
      onLost: function (e) { lostErr = e },
      onFailed: function () { failed++ },
    })
    await env.advanceTo(300000)
    assert('d: onLost called with the 404', lostErr && lostErr.status === 404)
    assert('d: onFailed NOT called when onLost given', failed === 0)
    assert('d: alert shown', count(env.alerts) === 1
      && contains(env.alerts[0].msg, 'The node no longer knows this job'))
    assert('d: polling stopped', env.jobPolls() === 1)
  }
  {
    const env = makeEnv(function () { return { status: 404, body: {} } })
    let failedArg = 'none'
    let failedCalls = 0
    env.ANAS.pollJob('pve1', 'J', {
      onFailed: function (j) { failedArg = j; failedCalls++ },
    })
    await env.advanceTo(300000)
    assert('d: without onLost → onFailed(null) once', failedCalls === 1 && failedArg === null)
  }

  // --- e: two network errors then success → resumes, 1 s and 2 s observed --
  {
    let polls = 0
    const env = makeEnv(function () {
      polls++
      if (polls <= 2) return netErr()
      return polls >= 4 ? done() : run()
    })
    let completes = 0
    env.ANAS.pollJob('pve1', 'J', { onComplete: function () { completes++ } })
    await env.advanceTo(60000)
    // Schedule: 500 (poll1 err) → 1000 (poll2 err) → 2000 (poll3 ok) → 500
    // (normal cadence) → completed.
    assert('e: retry delays 1 s then 2 s',
      env.scheduledDelays().join(',') === '500,1000,2000,500')
    assert('e: resumed and completed once', completes === 1)
    assert('e: four polls total', env.jobPolls() === 4)
  }

  // --- f: 60 s of errors → lost contact, onFailed(null), <what> encoded ----
  {
    const env = makeEnv(netErr)
    let failedArg = 'none'
    let failedCalls = 0
    env.ANAS.pollJob('pve1', 'J', {
      what: '<i>scrub tank</i>',
      onFailed: function (j) { failedArg = j; failedCalls++ },
    })
    await env.advanceTo(300000)
    assert('f: onFailed(null) once', failedCalls === 1 && failedArg === null)
    assert('f: one lost-contact alert', count(env.alerts) === 1
      && contains(env.alerts[0].msg, 'Lost contact with the node')
      && contains(env.alerts[0].msg, 'it may still be running'))
    assert('f: <what> HTML-encoded in the alert',
      contains(env.alerts[0].msg, '&lt;i&gt;scrub tank&lt;/i&gt;')
      && !contains(env.alerts[0].msg, '<i>scrub tank</i>'))
    assert('f: polling stopped', env.jobPolls() === 10)
    // No successful poll for 60 s: the terminal fired on the first failure
    // after the 60 s window opened (500+1000+2000+4000+8000+10000·n ms).
    assert('f: terminal after ≥ 60 s of failures',
      env.scheduledDelays().reduce(function (a, d) { return a + d }, 0) >= 60000)
  }

  // --- g: view destroyed → silent stop, no callbacks -----------------------
  {
    const env = makeEnv(run)
    const view = { destroyed: false }
    let called = 0
    env.ANAS.pollJob('pve1', 'J', {
      view,
      onComplete: function () { called++ },
      onFailed: function () { called++ },
      onLost: function () { called++ },
      onStillRunning: function () { called++ },
    })
    await env.advanceTo(1200)
    const before = env.jobPolls()
    assert('g: polled while alive', before >= 2)
    view.destroyed = true
    await env.advanceTo(300000)
    assert('g: no polls after destroy', env.jobPolls() === before)
    assert('g: no callbacks', called === 0)
    assert('g: silent — no toast, no alert',
      count(env.toasts) === 0 && count(env.alerts) === 0)
  }

  // --- h: cancel-run flow toasts "Run cancelled" only on completed ---------
  {
    let polls = 0
    const env = makeEnv(function (method) {
      if (method === 'POST') return { status: 202, body: { job: { id: 'J', status: 'running', operation: 'job.cancel' } } }
      polls++
      return polls >= 3 ? done() : run()
    })
    // The confirm window is UI; the flow under test is what it hands to the
    // gateway: run the captured opts through the real runJob → pollJob.
    env.ANAS.confirmAndRun = env.ANAS.runJob
    let reloads = 0
    env.ANAS.sched.cancelRun({
      node: 'pve1',
      jobId: 'J',
      name: 'nightly',
      view: null,
      reload: function () { reloads++ },
    })
    await env.advanceTo(1200) // two running polls in (next due at 1500)
    assert('h: no "Run cancelled" toast while the cancel job runs',
      !env.toasts.some(function (t) { return contains(t, 'Run cancelled') }))
    await env.advanceTo(60000)
    const cancelledToasts = env.toasts.filter(function (t) { return contains(t, 'Run cancelled') })
    assert('h: "Run cancelled" toasted once on completed', count(cancelledToasts) === 1)
    assert('h: toast names the task', count(cancelledToasts) === 1 && contains(cancelledToasts[0], 'nightly'))
    assert('h: reload ran', reloads >= 1)
    assert('h: three polls', env.jobPolls() === 3)
  }

  // --- b2: maxMs is WALL-CLOCK — a still-running poll that takes 30 s to
  //        answer announces at ITS response, not after accumulated delays ---
  {
    let polls = 0
    const env = makeEnv(function () {
      polls++
      if (polls === 1) return {
        status: 200,
        body: { job: { id: 'J', status: 'running', operation: 'test.op' } },
        delayMs: 30000,
      }
      return done()
    })
    let still = 0
    let completes = 0
    env.ANAS.pollJob('pve1', 'J', {
      onComplete: function () { completes++ },
      onStillRunning: function () { still++ },
    })
    await env.advanceTo(60000)
    // The first response lands at ~30.5 s wall — past the 15 s default maxMs,
    // so the announcement fires on the FIRST answer (the old code, counting
    // only scheduled delays, would not announce within this window).
    assert('b2: announced at the first wall-clock response', still === 1)
    assert('b2: completed after the announced 5 s cadence', completes === 1)
    assert('b2: exactly two polls', env.jobPolls() === 2)
  }

  // --- f2: the LOST-CONTACT window is WALL-CLOCK. One success, then every
  //        poll takes 30 s to fail: the terminal fires at the first failure
  //        whose end is ≥ 60 s after the last success (~62 s, 3 polls), not
  //        at ~365 s after ~11 polls (the old delay-accumulation count) ------
  {
    let polls = 0
    const env = makeEnv(function () {
      polls++
      if (polls === 1) return run()
      return { networkError: 'connect timed out', delayMs: 30000 }
    })
    let failedCalls = 0
    let failedArg = 'none'
    env.ANAS.pollJob('pve1', 'J', {
      onFailed: function (j) { failedCalls++; failedArg = j },
    })
    await env.advanceTo(150000)
    assert('f2: lost contact on the first failure ending ≥ 60 s after the last success', failedCalls === 1)
    assert('f2: the lost terminal calls onFailed(null)', failedArg === null)
    assert('f2: one success + two failing polls reached the terminal', env.jobPolls() === 3)
    assert('f2: terminal fired at ~62 s of wall clock, not ~365 s', env.nowValue() < 100000)
    assert('f2: a lost-contact alert', count(env.alerts) === 1 && contains(env.alerts[0].msg, 'Lost contact'))
  }

  // --- f3: no `what` → the DEFAULT subject is capitalised, so the lost-contact
  //        sentence must not stick it mid-sentence (D6: "while The job was
  //        running"). The subject starts its own sentence; `opts.what` was NOT
  //        lowercased (a caller's label keeps its case).
  {
    const env = makeEnv(netErr)
    let failedCalls = 0
    env.ANAS.pollJob('pve1', 'J', {
      onFailed: function (j) { failedCalls++ },
    })
    await env.advanceTo(300000)
    assert('f3: lost contact once', failedCalls === 1)
    assert('f3: one alert', count(env.alerts) === 1)
    const body = env.alerts[0].msg
    assert('f3: names what was running', contains(body, 'The job was still running'))
    assert('f3: not "while The job" — no capitalised subject mid-sentence', !contains(body, 'while The job'))
    assert('f3: keeps the lost-contact fact', contains(body, 'Lost contact with the node'))
    assert('f3: still says it may be running', contains(body, 'it may still be running'))
  }

  // ---- i–n: a delete that ends failed or lost reloads its grid, through the
  //      REAL runJob → pollJob (cr.45 review) -------------------------------

  // i: replication task delete → job FAILED → onFailed reloads the grid.
  {
    const env = makeEnv(function (method, url) {
      if (method === 'DELETE') return { status: 202, body: { job: { id: 'J', status: 'running', operation: 'repl.delete' } } }
      if (method === 'GET' && url.indexOf('/jobs/') !== -1) return {
        status: 200,
        body: { job: { id: 'J', status: 'failed', operation: 'repl.delete', error: { message: 'repl-boom' } } },
      }
      if (method === 'GET' && url.indexOf('/replication/tasks') !== -1) return { status: 200, body: taskRows('alpha') }
      return { status: 200, body: {} }
    })
    const grid = makeGridStub()
    env.ANAS.replication.deleteTask('pve1', grid, { get: k => ({ name: 'alpha' }[k]) })
    await env.advanceTo(5000)
    const reloadGets = env.calls.filter(c => c.method === 'GET' && c.url.indexOf('/replication/tasks') !== -1).length
    assert('i: a failed delete reloads the grid', reloadGets === 1)
    assert('i: the reload repopulated the grid', grid.names().indexOf('alpha') !== -1)
    assert('i: the job failure alerted', count(env.alerts) === 1 && contains(env.alerts[0].msg, 'repl-boom'))
  }

  // j: replication task delete → 404 lost → onFailed(null) reloads the grid.
  {
    const env = makeEnv(function (method, url) {
      if (method === 'DELETE') return { status: 202, body: { job: { id: 'J', status: 'running', operation: 'repl.delete' } } }
      if (method === 'GET' && url.indexOf('/jobs/') !== -1) return { status: 404, body: {} }
      if (method === 'GET' && url.indexOf('/replication/tasks') !== -1) return { status: 200, body: taskRows('alpha') }
      return { status: 200, body: {} }
    })
    const grid = makeGridStub()
    env.ANAS.replication.deleteTask('pve1', grid, { get: k => ({ name: 'alpha' }[k]) })
    await env.advanceTo(5000)
    const reloadGets = env.calls.filter(c => c.method === 'GET' && c.url.indexOf('/replication/tasks') !== -1).length
    assert('j: a lost delete reloads the grid', reloadGets === 1)
    assert('j: the reload repopulated the grid', grid.names().indexOf('alpha') !== -1)
    assert('j: the lost job alerted', count(env.alerts) === 1 && contains(env.alerts[0].msg, 'no longer knows'))
  }

  // k: snapshot-schedule delete → job FAILED → onFailed reloads the grid.
  {
    const env = makeEnv(function (method, url) {
      if (method === 'DELETE') return { status: 202, body: { job: { id: 'J', status: 'running', operation: 'sched.delete' } } }
      if (method === 'GET' && url.indexOf('/jobs/') !== -1) return {
        status: 200,
        body: { job: { id: 'J', status: 'failed', operation: 'sched.delete', error: { message: 'sched-boom' } } },
      }
      if (method === 'GET' && url.indexOf('/schedules') !== -1) return {
        status: 200,
        body: { data: [{ schedule: { id: 'vault', name: 'Vault', target: {} }, lastRunResult: 'unknown' }] },
      }
      return { status: 200, body: {} }
    })
    const grid = makeGridStub()
    env.ANAS.schedules.deleteSchedule('pve1', grid, { get: k => ({ id: 'vault', name: 'Vault' }[k]) })
    await env.advanceTo(5000)
    const reloadGets = env.calls.filter(c => c.method === 'GET' && c.url.indexOf('/schedules') !== -1).length
    assert('k: a failed schedule delete reloads the grid', reloadGets === 1)
    assert('k: the reload repopulated the grid', grid.names().indexOf('Vault') !== -1)
    assert('k: the job failure alerted', count(env.alerts) === 1 && contains(env.alerts[0].msg, 'sched-boom'))
  }

  // l: snapshot-schedule delete → 404 lost → onFailed(null) reloads the grid.
  {
    const env = makeEnv(function (method, url) {
      if (method === 'DELETE') return { status: 202, body: { job: { id: 'J', status: 'running', operation: 'sched.delete' } } }
      if (method === 'GET' && url.indexOf('/jobs/') !== -1) return { status: 404, body: {} }
      if (method === 'GET' && url.indexOf('/schedules') !== -1) return {
        status: 200,
        body: { data: [{ schedule: { id: 'vault', name: 'Vault', target: {} }, lastRunResult: 'unknown' }] },
      }
      return { status: 200, body: {} }
    })
    const grid = makeGridStub()
    env.ANAS.schedules.deleteSchedule('pve1', grid, { get: k => ({ id: 'vault', name: 'Vault' }[k]) })
    await env.advanceTo(5000)
    const reloadGets = env.calls.filter(c => c.method === 'GET' && c.url.indexOf('/schedules') !== -1).length
    assert('l: a lost schedule delete reloads the grid', reloadGets === 1)
    assert('l: the reload repopulated the grid', grid.names().indexOf('Vault') !== -1)
    assert('l: the lost job alerted', count(env.alerts) === 1 && contains(env.alerts[0].msg, 'no longer knows'))
  }

  // m: backup task delete — through confirmAndRun's 409 → confirm → resend —
  //    job FAILED → onFailed reloads the grid. The window shadow stays out of
  //    scope: deleteTask's op is NOT confirmWindow, so Ext.Msg.confirm drives.
  {
    let deletes = 0
    const env = makeEnv(function (method, url) {
      if (method === 'DELETE') {
        deletes++
        if (deletes === 1) return {
          status: 409,
          statusText: 'Conflict',
          confirmCode: 'C1',
          body: { error: { code: 'CONFIRMATION_REQUIRED', message: 'confirm first', warnings: [] } },
        }
        return { status: 202, body: { job: { id: 'J', status: 'running', operation: 'backup.delete' } } }
      }
      if (method === 'GET' && url.indexOf('/jobs/') !== -1) return {
        status: 200,
        body: { job: { id: 'J', status: 'failed', operation: 'backup.delete', error: { message: 'backup-boom' } } },
      }
      if (method === 'GET' && url.indexOf('/backup/repos') !== -1) return { status: 200, body: { data: [] } }
      if (method === 'GET' && url.indexOf('/backup/tasks') !== -1) return { status: 200, body: taskRows('alpha') }
      return { status: 200, body: {} }
    })
    const grid = makeGridStub()
    const view = makeBackupView(grid)
    env.ANAS.backup.deleteTask(view, 'pve1', { get: k => ({ name: 'alpha' }[k]) })
    await env.advanceTo(5000)
    assert('m: the confirm challenge preceded the delete', deletes === 2)
    const reloadGets = env.calls.filter(c => c.method === 'GET' && c.url.indexOf('/backup/tasks') !== -1).length
    assert('m: a failed backup delete reloads the grid', reloadGets === 1)
    assert('m: the reload repopulated the grid', grid.names().indexOf('alpha') !== -1)
    assert('m: the job failure alerted', count(env.alerts) === 1 && contains(env.alerts[0].msg, 'backup-boom'))
  }

  // n: backup task delete → 404 lost after the confirmed resend → onFailed(null)
  //    reloads the grid.
  {
    let deletes = 0
    const env = makeEnv(function (method, url) {
      if (method === 'DELETE') {
        deletes++
        if (deletes === 1) return {
          status: 409,
          statusText: 'Conflict',
          confirmCode: 'C1',
          body: { error: { code: 'CONFIRMATION_REQUIRED', message: 'confirm first', warnings: [] } },
        }
        return { status: 202, body: { job: { id: 'J', status: 'running', operation: 'backup.delete' } } }
      }
      if (method === 'GET' && url.indexOf('/jobs/') !== -1) return { status: 404, body: {} }
      if (method === 'GET' && url.indexOf('/backup/repos') !== -1) return { status: 200, body: { data: [] } }
      if (method === 'GET' && url.indexOf('/backup/tasks') !== -1) return { status: 200, body: taskRows('alpha') }
      return { status: 200, body: {} }
    })
    const grid = makeGridStub()
    const view = makeBackupView(grid)
    env.ANAS.backup.deleteTask(view, 'pve1', { get: k => ({ name: 'alpha' }[k]) })
    await env.advanceTo(5000)
    const reloadGets = env.calls.filter(c => c.method === 'GET' && c.url.indexOf('/backup/tasks') !== -1).length
    assert('n: a lost backup delete reloads the grid', reloadGets === 1)
    assert('n: the reload repopulated the grid', grid.names().indexOf('alpha') !== -1)
    assert('n: the lost job alerted', count(env.alerts) === 1 && contains(env.alerts[0].msg, 'no longer knows'))
  }

  // o: a mutation the daemon REFUSED outright (jobRejected) — cr.48g, D14.
  //    The wave-2b node probe saved an rclone remote, the daemon refused with
  //    a 500, and the save dialog's onFailed reloaded the remote list — whose
  //    own GET failed and alerted ~0.1 s later in the singleton Ext.Msg,
  //    REPLACING the refusal before the operator read it. Now the reload rides
  //    the refusal alert's dismiss callback: the refusal is the only modal up,
  //    and the reload (and any alert it fails with) starts only after the
  //    operator dismisses. The reload here fails exactly as the node's did.
  {
    const env = makeEnv(function (method, url) {
      if (method === 'PUT') {
        return {
          status: 500, statusText: 'Internal Server Error',
          body: { error: { message: 'the rclone config could not be read' } },
        }
      }
      if (method === 'GET' && url.indexOf('/cloud/remotes') !== -1) {
        return {
          status: 500, statusText: 'Internal Server Error',
          body: { error: { message: 'EISDIR: illegal operation on a directory, read' } },
        }
      }
      return { status: 200, body: {} }
    })
    env.ANAS.runJob({
      node: 'pve1', method: 'put', path: '/cloud/remotes/gt', body: { name: 'gt' },
      failTitle: 'Save failed',
      onFailed: function () {
        // The cloud dialog's reload, 72-cloud.js:390's shape: a failed load
        // alerts through ANAS.alertMsg.
        env.ANAS.api.get('pve1', '/cloud/remotes').then(function () {}, function (err) {
          env.ANAS.alertMsg('Load failed', 'Failed to load the rclone remotes: ' + env.ANAS.errText(err))
        })
      },
    })
    await env.advanceTo(5000)
    const reloadGets = env.calls.filter(c => c.method === 'GET' && c.url.indexOf('/cloud/remotes') !== -1).length
    assert('o: the refused save has NOT reloaded — the reload rides the alert', reloadGets === 0)
    assert('o: the only modal up is the refusal, carrying the daemon sentence',
      count(env.alerts) === 1 && env.alerts[0].title === 'Save failed' &&
      contains(env.alerts[0].msg, 'the rclone config could not be read'))
    env.dismissLast()
    await env.advanceTo(5000)
    const reloadGets2 = env.calls.filter(c => c.method === 'GET' && c.url.indexOf('/cloud/remotes') !== -1).length
    assert('o: dismissing the refusal runs the reload', reloadGets2 === 1)
    assert('o: the reload failure alerts only AFTER the operator read the refusal',
      count(env.alerts) === 2 && env.alerts[1].title === 'Load failed' &&
      contains(env.alerts[1].msg, 'Failed to load the rclone remotes'))
  }

  // ======================================================================
  //  cr.48 — ANAS.readJob over the REAL pollJob (fake clock, scripted fetch)
  // ======================================================================

  // A recorder for one readJob's callbacks.
  function readRecorder() {
    const seen = []
    const opts = {}
    for (const name of ['onSubmitted', 'onProgress', 'onResult', 'onError', 'onCancelled', 'onLost', 'onCancelling', 'onCancelFailed']) {
      opts[name] = function () { seen.push({ name, args: Array.prototype.slice.call(arguments) }) }
    }
    return { seen, opts, names: () => seen.map(s => s.name) }
  }
  const readJobBody = { job: { id: 'R', status: 'running', operation: 'read.cloud.preview' } }

  // --- r1: 202 → running (progress) → completed → onResult(job.result) -------
  {
    let polls = 0
    const env = makeEnv(function (method, url) {
      if (method === 'POST') return { status: 202, body: readJobBody }
      polls++
      if (polls < 3) return { status: 200, body: { job: { id: 'R', status: 'running', progress: `${polls} checked` } } }
      return { status: 200, body: { job: { id: 'R', status: 'completed', result: { transfers: 2 } } } }
    })
    const rec = readRecorder()
    env.ANAS.readJob(Object.assign({ node: 'pve1', path: '/cloud/tasks/preview', body: { name: 't' } }, rec.opts))
    await env.advanceTo(60000)
    assert('r1: submitted, two progress lines, one result', rec.names().join(',') === 'onSubmitted,onProgress,onProgress,onResult')
    assert('r1: the progress line is the job\'s own', rec.seen[1].args[0] === '1 checked' && rec.seen[2].args[0] === '2 checked')
    assert('r1: the result is job.result', rec.seen[3].args[0].transfers === 2)
    assert('r1: no modal, no toast', count(env.alerts) === 0 && count(env.toasts) === 0)
    assert('r1: polled the job the 202 named', env.calls.some(c => c.method === 'GET' && c.url.indexOf('/jobs/R') !== -1))
  }

  // --- r2: failed → onError with the job's message, NO modal ------------------
  {
    const env = makeEnv(function (method) {
      if (method === 'POST') return { status: 202, body: readJobBody }
      return { status: 200, body: { job: { id: 'R', status: 'failed', error: { code: 'JOB_FAILED', message: 'rclone is not installed' } } } }
    })
    const rec = readRecorder()
    env.ANAS.readJob(Object.assign({ node: 'pve1', path: '/cloud/remotes/test', body: { name: 'gt' } }, rec.opts))
    await env.advanceTo(60000)
    assert('r2: one onError with the job\'s message', rec.names().join(',') === 'onSubmitted,onError' && rec.seen[1].args[0] === 'rclone is not installed')
    assert('r2: no modal (the dialog says it inline)', count(env.alerts) === 0)
  }

  // --- r3: a refusal at the door (400) → onError, nothing polled --------------
  {
    const env = makeEnv(function () {
      return { status: 400, statusText: 'Bad Request', body: { error: { code: 'VALIDATION_ERROR', message: '/mnt/x is not mounted' } } }
    })
    const rec = readRecorder()
    env.ANAS.readJob(Object.assign({ node: 'pve1', path: '/cloud/tasks/preview', body: {} }, rec.opts))
    await env.advanceTo(60000)
    assert('r3: one onError carrying the daemon\'s sentence', rec.names().join(',') === 'onError' && contains(rec.seen[0].args[0], 'is not mounted'))
    assert('r3: the refused error keeps its status', rec.seen[0].args[1] && rec.seen[0].args[1].status === 400)
    assert('r3: nothing polled', env.jobPolls() === 0)
  }

  // --- r4: lost (404 on the poll) → onLost, NO modal ---------------------------
  {
    const env = makeEnv(function (method) {
      if (method === 'POST') return { status: 202, body: readJobBody }
      return { status: 404, statusText: 'Not Found', body: { error: { code: 'NOT_FOUND', message: 'gone' } } }
    })
    const rec = readRecorder()
    env.ANAS.readJob(Object.assign({ node: 'pve1', path: '/backup/restore/browse', body: {} }, rec.opts))
    await env.advanceTo(60000)
    assert('r4: one onLost with the restart sentence', rec.names().join(',') === 'onSubmitted,onLost' && contains(rec.seen[1].args[0], 'no longer knows this request'))
    assert('r4: no modal', count(env.alerts) === 0)
  }

  // --- r5: Cancel → POST /jobs/R/cancel (no confirm) → cancelled → onCancelled -
  {
    let cancelled = false
    const env = makeEnv(function (method, url) {
      if (method === 'POST' && url.indexOf('/cancel') !== -1) {
        cancelled = true
        return { status: 202, body: { job: { id: 'C', status: 'running', operation: 'job.cancel' } } }
      }
      if (method === 'POST') return { status: 202, body: readJobBody }
      return { status: 200, body: { job: { id: 'R', status: cancelled ? 'cancelled' : 'running', result: cancelled ? { status: 'cancelled', reason: 'cancelled by root@pam at x' } : null } } }
    })
    const rec = readRecorder()
    const handle = env.ANAS.readJob(Object.assign({ node: 'pve1', path: '/cloud/tasks/preview', body: {} }, rec.opts))
    await env.advanceTo(600)
    assert('r5: the cancel is accepted by the handle', handle.cancel() === true)
    assert('r5: a second click is a no-op while the first runs', handle.cancel() === false)
    await env.advanceTo(60000)
    const cancelPosts = env.calls.filter(c => c.method === 'POST' && c.url.indexOf('/jobs/R/cancel') !== -1)
    assert('r5: ONE cancel posted to the job\'s own door', cancelPosts.length === 1)
    assert('r5: onCancelling, then onCancelled', rec.names().indexOf('onCancelling') !== -1 && rec.names()[rec.names().length - 1] === 'onCancelled')
    assert('r5: no result, no error', rec.names().indexOf('onResult') === -1 && rec.names().indexOf('onError') === -1)
    assert('r5: no confirm dialog, no modal', count(env.alerts) === 0)
  }

  // --- r6: a cancel clicked BEFORE the 202 is sent the moment the id exists ----
  {
    const env = makeEnv(function (method, url) {
      if (method === 'POST' && url.indexOf('/cancel') !== -1) return { status: 202, body: { job: { id: 'C' } } }
      if (method === 'POST') return { status: 202, body: readJobBody, delayMs: 300 }
      return { status: 200, body: { job: { id: 'R', status: 'cancelled' } } }
    })
    const rec = readRecorder()
    const handle = env.ANAS.readJob(Object.assign({ node: 'pve1', path: '/cloud/tasks/preview', body: {} }, rec.opts))
    handle.cancel()
    await env.advanceTo(60000)
    assert('r6: the early cancel reached the job once its id was known', env.calls.filter(c => c.url.indexOf('/jobs/R/cancel') !== -1).length === 1)
    assert('r6: and the job ended cancelled', rec.names()[rec.names().length - 1] === 'onCancelled')
  }

  // --- r7: the cancel lost the race (the job ended first) → silent; the poll says --
  {
    const env = makeEnv(function (method, url) {
      if (method === 'POST' && url.indexOf('/cancel') !== -1) {
        return { status: 409, statusText: 'Conflict', body: { error: { code: 'CONFLICT', message: 'not running — it already ended completed' } } }
      }
      if (method === 'POST') return { status: 202, body: readJobBody }
      return { status: 200, body: { job: { id: 'R', status: 'completed', result: { verdict: 'ok', message: '' } } }, delayMs: 50 }
    })
    const rec = readRecorder()
    const handle = env.ANAS.readJob(Object.assign({ node: 'pve1', path: '/cloud/remotes/test', body: {} }, rec.opts))
    await env.advanceTo(100)
    handle.cancel()
    await env.advanceTo(60000)
    assert('r7: the race is silent — no onCancelFailed, no modal', rec.names().indexOf('onCancelFailed') === -1 && count(env.alerts) === 0)
    assert('r7: the outcome is the job\'s own (completed)', rec.names()[rec.names().length - 1] === 'onResult')
  }

  // --- r8: a pre-cr.48 daemon answers 200 + data → onResult, nothing polled ----
  {
    const env = makeEnv(function () { return { status: 200, body: { data: { verdict: 'ok', message: '' } } } })
    const rec = readRecorder()
    env.ANAS.readJob(Object.assign({ node: 'pve1', path: '/cloud/remotes/test', body: {} }, rec.opts))
    await env.advanceTo(60000)
    assert('r8: an older daemon\'s synchronous answer is the result', rec.names().join(',') === 'onResult' && rec.seen[0].args[0].verdict === 'ok')
    assert('r8: nothing polled', env.jobPolls() === 0)
  }

  // --- r9: the view goes away before the 202 → the read is cancelled, quietly --
  {
    const view = { destroyed: false, destroying: false }
    const env = makeEnv(function (method, url) {
      if (method === 'POST' && url.indexOf('/cancel') !== -1) return { status: 202, body: { job: { id: 'C' } } }
      if (method === 'POST') return { status: 202, body: readJobBody, delayMs: 300 }
      return { status: 200, body: { job: { id: 'R', status: 'running' } } }
    })
    const rec = readRecorder()
    env.ANAS.readJob(Object.assign({ node: 'pve1', path: '/backup/restore/browse', body: {}, view }, rec.opts))
    view.destroyed = true
    await env.advanceTo(60000)
    assert('r9: the orphaned read was cancelled', env.calls.filter(c => c.url.indexOf('/jobs/R/cancel') !== -1).length === 1)
    assert('r9: no callback reached the dead view', rec.names().length === 0)
    assert('r9: and it was never polled', env.jobPolls() === 0)
  }

  // ======================================================================
  //  cr5.jw — a completed job's warnings are ALWAYS shown (the ONE place)
  // ======================================================================

  // A completed job carrying operator sentences on its result — what about
  // forty daemon operations return, and what 27+ panel doors used to drop.
  function warned() {
    return {
      status: 200,
      body: {
        job: {
          id: 'J', status: 'completed', operation: 'test.op',
          result: { warnings: ['a <b>', 'c'] },
        },
      },
    }
  }

  // --- w1: completed with warnings → ONE box (default title, encoded body);
  //        onComplete NOT before the dismiss, exactly once after, with the
  //        job (the door's reload waits; Ext.Msg is one singleton) ---------
  {
    const env = makeEnv(warned)
    const seen = []
    env.ANAS.pollJob('pve1', 'J', {
      onComplete: function (j) { seen.push(j) },
    })
    await env.advanceTo(60000)
    const box = env.alerts[0] || {}
    assert('w1: one box with the default title', count(env.alerts) === 1
      && box.title === 'Completed with warnings')
    assert('w1: the body is warningsHtml output with each item encoded',
      box.msg === '<ul><li>a &lt;b&gt;</li><li>c</li></ul>'
      && !contains(box.msg, '<b>'))
    assert('w1: onComplete NOT called while the box is up', seen.length === 0)
    assert('w1: the box carries a dismiss callback', env.dismissLast() === true)
    assert('w1: onComplete once on dismiss, with the completed job',
      seen.length === 1 && !!seen[0] && seen[0].status === 'completed')
  }

  // --- w1b: the view went away while the box was up → no callback on the
  //         dismiss (the same silence as a view gone mid-poll, case g) -----
  {
    const env = makeEnv(warned)
    const view = { destroyed: false, destroying: false }
    let completes = 0
    env.ANAS.pollJob('pve1', 'J', {
      view: view,
      onComplete: function () { completes++ },
    })
    await env.advanceTo(60000)
    assert('w1b: the box is up', count(env.alerts) === 1)
    view.destroyed = true
    env.dismissLast()
    assert('w1b: a view gone before the dismiss gets no onComplete', completes === 0)
  }

  // --- w1c (review F1): Ext.Msg is ONE box. Two jobs end with warnings while
  //         the first box is up: the second box WAITS, and each door's
  //         onComplete runs once, in order, on its own dismiss. The stub here
  //         is the singleton: only the current box and its callback exist ----
  {
    const env = makeEnv(warned)
    let box = null
    const shown = []
    env.sandbox.Ext.Msg.alert = function (title, msg, fn) { box = { title: title, fn: fn }; shown.push(title) }
    const order = []
    env.ANAS.pollJob('pve1', 'A', { warningsTitle: 'Job A', onComplete: function () { order.push('A') } })
    env.ANAS.pollJob('pve1', 'B', { warningsTitle: 'Job B', onComplete: function () { order.push('B') } })
    await env.advanceTo(60000)
    assert('w1c: only the first box is up, the second waits', shown.join(',') === 'Job A' && order.length === 0)
    box.fn('ok')
    assert('w1c: the first dismiss runs A and raises B', order.join(',') === 'A' && shown.join(',') === 'Job A,Job B')
    box.fn('ok')
    assert('w1c: the second dismiss runs B; each exactly once', order.join(',') === 'A,B')
  }

  // --- w1d (review F1): a job that FAILS while a warnings box is up does not
  //         replace it; its alert follows the dismiss, its onFailed is not
  //         delayed -----------------------------------------------------------
  {
    const env = makeEnv(function (method, url) {
      if (url.indexOf('/jobs/A') !== -1) return warned()
      return { status: 200, body: { job: { id: 'B', status: 'failed', error: { message: 'boom <x>' } } } }
    })
    let box = null
    const shown = []
    env.sandbox.Ext.Msg.alert = function (title, msg, fn) { box = { title: title, msg: msg, fn: fn }; shown.push(title) }
    let doneA = 0
    let failedB = 0
    env.ANAS.pollJob('pve1', 'A', { warningsTitle: 'Job A', onComplete: function () { doneA++ } })
    await env.advanceTo(30000)
    env.ANAS.pollJob('pve1', 'B', { onFailed: function () { failedB++ } })
    await env.advanceTo(60000)
    assert('w1d: the warnings box is still the one up', shown.join(',') === 'Job A' && doneA === 0)
    assert('w1d: the failed door was told at once', failedB === 1)
    box.fn('ok')
    assert('w1d: A ran on its dismiss, then the failure is shown, encoded',
      doneA === 1 && shown.join(',') === 'Job A,Operation failed' && box.msg === 'boom &lt;x&gt;')
  }

  // --- w1e (review F1): something ELSE replaced the box (a door's own alert).
  //         Where Ext.Msg can say it is no longer showing, the door still
  //         gets its onComplete, once -----------------------------------------
  {
    const env = makeEnv(warned)
    let visible = false
    let ours = null
    env.sandbox.Ext.Msg.alert = function (title, msg, fn) { visible = true; ours = fn }
    env.sandbox.Ext.Msg.isVisible = function () { return visible }
    let completes = 0
    env.ANAS.pollJob('pve1', 'J', { onComplete: function () { completes++ } })
    await env.advanceTo(30000)
    assert('w1e: the box is up, onComplete waits', visible === true && completes === 0)
    ours = null // a foreign alert took the singleton: our callback is unreachable
    await env.advanceTo(40000)
    assert('w1e: while a box still shows, nothing runs', completes === 0)
    visible = false // the operator dismissed the foreign box
    await env.advanceTo(45000)
    assert('w1e: once no box shows, onComplete runs', completes === 1)
    await env.advanceTo(90000)
    assert('w1e: and only once', completes === 1)
  }

  // --- w2: the door's own translated title rides the box --------------------
  {
    const env = makeEnv(warned)
    let completes = 0
    env.ANAS.pollJob('pve1', 'J', {
      warningsTitle: 'Volume resized with a warning',
      onComplete: function () { completes++ },
    })
    await env.advanceTo(60000)
    const box = env.alerts[0] || {}
    assert('w2: one box with the door title', count(env.alerts) === 1
      && box.title === 'Volume resized with a warning')
    env.dismissLast()
    assert('w2: onComplete once after the dismiss', completes === 1)
  }

  // --- w3: not-warnings shapes (and none) → no box, onComplete at once -----
  {
    const variants = [
      ['no result at all', { id: 'J', status: 'completed' }],
      ['result null', { id: 'J', status: 'completed', result: null }],
      ['warnings absent', { id: 'J', status: 'completed', result: {} }],
      ['warnings []', { id: 'J', status: 'completed', result: { warnings: [] } }],
      ['warnings a string', { id: 'J', status: 'completed', result: { warnings: 'text' } }],
      ['warnings an object', { id: 'J', status: 'completed', result: { warnings: { note: 'x' } } }],
      ['warnings only empty strings', { id: 'J', status: 'completed', result: { warnings: [''] } }],
    ]
    for (const [label, job] of variants) {
      const env = makeEnv(function () { return { status: 200, body: { job } } })
      let completes = 0
      let completeArg = 'none'
      env.ANAS.pollJob('pve1', 'J', {
        onComplete: function (j) { completes++; completeArg = j },
      })
      await env.advanceTo(60000)
      assert('w3 (' + label + '): no box', count(env.alerts) === 0)
      assert('w3 (' + label + '): onComplete at once, as today',
        completes === 1 && !!completeArg && completeArg.status === 'completed')
    }
  }

  // --- w4: alerts: false (an INLINE-outcome dialog: ANAS.readJob, the
  //        replication remote test) → no box even with warnings --------------
  {
    const env = makeEnv(warned)
    let completes = 0
    env.ANAS.pollJob('pve1', 'J', {
      alerts: false,
      onComplete: function () { completes++ },
    })
    await env.advanceTo(60000)
    assert('w4: alerts:false — no box, onComplete at once',
      count(env.alerts) === 0 && completes === 1)
  }

  // --- w5: warnings: false (the door renders them itself, richer — the
  //        backup run merge) → no box ---------------------------------------
  {
    const env = makeEnv(warned)
    let completes = 0
    env.ANAS.pollJob('pve1', 'J', {
      warnings: false,
      onComplete: function () { completes++ },
    })
    await env.advanceTo(60000)
    assert('w5: warnings:false — no box, onComplete at once',
      count(env.alerts) === 0 && completes === 1)
  }

  // --- w6: the box cannot be raised → the warnings go to the console and
  //        onComplete still runs, exactly once (jobRejected's rule) ---------
  {
    const env = makeEnv(warned)
    env.sandbox.Ext.Msg.alert = function () { throw new Error('no box for you') }
    let completes = 0
    env.ANAS.pollJob('pve1', 'J', {
      onComplete: function () { completes++ },
    })
    await env.advanceTo(60000)
    assert('w6: a box that throws still runs onComplete exactly once', completes === 1)
  }

  // --- w7: through the REAL runJob (202 → completed poll) the box is raised;
  //        the success toast is up before it and onComplete waits ------------
  {
    const env = makeEnv(function (method) {
      if (method === 'POST') return { status: 202, body: { job: { id: 'J', status: 'running', operation: 'test.op' } } }
      return warned()
    })
    let completes = 0
    env.ANAS.runJob({
      node: 'pve1', method: 'post', path: '/test/op', body: {},
      successMsg: 'Done',
      onComplete: function () { completes++ },
    })
    await env.advanceTo(60000)
    assert('w7: runJob raises the box too', count(env.alerts) === 1
      && env.alerts[0].title === 'Completed with warnings')
    assert('w7: the success toast is shown alongside', env.toasts.some(function (t) { return contains(t, 'Done') }))
    assert('w7: onComplete NOT before the dismiss', completes === 0)
    env.dismissLast()
    assert('w7: onComplete once after the dismiss', completes === 1)
  }

  // --- w8: through casWrite the box is raised AND warningsTitle is forwarded
  //        (casWrite builds a fresh opts object for pollJob — it must carry
  //        the warnings fields) ----------------------------------------------
  {
    const env = makeEnv(function (method) {
      if (method === 'PUT') return { status: 202, body: { job: { id: 'J', status: 'running', operation: 'test.op' } } }
      return warned()
    })
    let completes = 0
    env.ANAS.casWrite({
      node: 'pve1', method: 'put', path: '/test/op', body: {},
      warningsTitle: 'Removed with a warning',
      onComplete: function () { completes++ },
    })
    await env.advanceTo(60000)
    assert('w8: casWrite forwards warningsTitle and the box is raised',
      count(env.alerts) === 1 && env.alerts[0].title === 'Removed with a warning')
    assert('w8: onComplete NOT before the dismiss', completes === 0)
    env.dismissLast()
    assert('w8: onComplete once after the dismiss', completes === 1)
  }

  // --- w9: the success toast is STILL shown when warnings follow -------------
  {
    const env = makeEnv(warned)
    let completes = 0
    env.ANAS.pollJob('pve1', 'J', {
      successMsg: 'Volume resized',
      onComplete: function () { completes++ },
    })
    await env.advanceTo(60000)
    assert('w9: the success toast is shown when there are warnings',
      env.toasts.some(function (t) { return contains(t, 'Volume resized') }))
    assert('w9: and the box follows', count(env.alerts) === 1)
    env.dismissLast()
    assert('w9: onComplete once after the dismiss', completes === 1)
  }

  // --- s: static (dialog-contracts' style) — the doors that used to raise
  //        their OWN warnings box now hand the title to pollJob and build no
  //        box; the behaviour is w1–w9's, this proves no door re-derives it --
  {
    function fnBody(src, name) {
      const at = src.indexOf('function ' + name + '(')
      if (at < 0) { return null }
      const next = src.indexOf('\n    function ', at)
      return src.slice(at, next < 0 ? src.length : next)
    }
    const doors = [
      ['60-datasets.js', 'submitVolumeResize', 'Volume resized with a warning'],
      ['67-mounts.js', 'mountEnableDisable', 'Mount disabled'],
      ['67-mounts.js', 'runRemoveMount', 'Mount removed'],
      ['75-iscsi.js', 'submitResizeLun', 'LUN resized with a warning'],
    ]
    for (const [file, fn, title] of doors) {
      const body = fnBody(readFileSync(join(SRC, file), 'utf8'), fn)
      assert('s: ' + fn + ' exists', body !== null)
      assert('s: ' + fn + ' passes warningsTitle "' + title + '"',
        body !== null && contains(body, 'warningsTitle:') && contains(body, '\'' + title + '\''))
      assert('s: ' + fn + ' builds no box of its own',
        body !== null && !contains(body, 'warningsHtml') && !contains(body, 'result.warnings'))
    }
    for (const f of ['60-datasets.js', '67-mounts.js', '75-iscsi.js']) {
      assert('s: ' + f + ' calls ANAS.warningsHtml nowhere',
        !contains(readFileSync(join(SRC, f), 'utf8'), 'warningsHtml'))
    }
    const runTask = fnBody(readFileSync(join(SRC, '68-backup.js'), 'utf8'), 'runTaskByName')
    assert('s: runTaskByName exists', runTask !== null)
    assert('s: the backup run door opts out of the central box (warnings: false)',
      runTask !== null && contains(runTask, 'warnings: false'))
    assert('s: and keeps its richer prune/warnings/notices merge',
      runTask !== null && contains(runTask, 'warningsHtml')
      && contains(runTask, 'result.notices') && contains(runTask, 'result.prune'))
  }

  if (!failures) {
    console.log('All pollJob checks passed')
  }
  else {
    process.exitCode = 1
  }
}

main().catch(function (e) {
  console.error('FAIL: harness error', e)
  process.exitCode = 1
})
