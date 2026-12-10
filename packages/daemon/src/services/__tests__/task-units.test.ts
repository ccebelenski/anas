import type { TaskCadence } from '@anas/shared'
import type { ExecResult } from '../../executor/types.js'
import type { TaskStatusSubject, TaskUnitKind } from '../task-units.js'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { BACKUP_SKIP_EXIT_CODE, CloudSyncTask as CloudSyncTaskSchema, TASK_CANCELLED_EXIT_CODE } from '@anas/shared'
import { MockExecutor } from '../../executor/mock.js'
import { JobCancelledError, JobQueue } from '../../jobs/queue.js'
import { BACKUP_UNIT_KIND } from '../backup-units.js'
import { CLOUD_UNIT_KIND, cloudTasks, parseServiceUnit, renderServiceUnit, renderTimerUnit } from '../cloud-units.js'
import {
  buildTaskWarnings,
  classifyTrigger,
  clearCancelledRunFailedState,
  collectTaskWarnings,
  deriveTaskRunResult,
  deriveTaskStatus,
  deriveTriggerSource,
  effectiveSchedule,
  failureDetailFromJournal,
  gateRun,
  readLastSuccessAt,
  readRecentJournal,
  readRunActive,
  readUnitTexts,
  removeTaskUnits,
  runFailed,
  runningDirectJobFields,
  runningDirectJobProgress,
  runningRunConflictMessage,
  serviceUnitName,
  superviseTaskRun,
  sweepOrphanTaskStamps,
  taskStampPath,
  timerUnitName,
  validateSchedule,
} from '../task-units.js'
import { isRunActive, messageFromJournalLine, parseHelperResult, TIMER_STATUS_PROPS } from '../unit-run-status.js'
import { withStampDir } from './stamp-dir.js'

/**
 * The extracted task-unit generics, exercised under a SECOND descriptor
 * (rclone.2 slice 1). backup-units.test.ts already proves every one of these
 * behaviours through the backup wrappers, unchanged; this file proves the
 * parameterisation is REAL — that the same code, handed `anas-cloud-` and
 * category `cloud`, derives the same answers off the cloud unit names and
 * nothing of backup's leaks in (the last describe compares the two descriptors
 * over identical inputs).
 *
 * The second descriptor is the cloud store's OWN (`cloud-units.ts`, rclone.2
 * slice 2) — it moved there when that store landed, so this file proves the
 * parameterisation against the descriptor production actually uses, not a copy
 * of it.
 */

const SYSTEMCTL = '/usr/bin/systemctl'
const SYSTEMD_ANALYZE = '/usr/bin/systemd-analyze'
const JOURNALCTL = '/usr/bin/journalctl'
/** No unit exists at this dir, so a journal read stays unbounded — the fixtures' argv (no --since). */
const NO_DIR = '/nonexistent/anas-task-units'
const TASK = 'offsite'
const SERVICE = 'anas-cloud-offsite.service'
const TIMER = 'anas-cloud-offsite.timer'
const SHOW_STATUS_PROPS = 'ActiveState,Result,ExecMainStatus,ExecMainExitTimestamp,InactiveEnterTimestamp'
const SHOW_RUN_PROPS = 'ActiveState,Result,ExecMainStatus,InvocationID'

const DAY_MS = 24 * 60 * 60 * 1000
const BIWEEKLY: TaskCadence = { kind: 'biweekly', days: ['Tue'], time: '02:00', parity: 'even' }

function task(over: Partial<TaskStatusSubject> = {}): TaskStatusSubject {
  return { name: TASK, enabled: true, schedule: '*-*-* 02:00:00', ...over }
}

/** A `systemctl show` blob from key=value pairs. */
function showBlob(props: Record<string, string>): string {
  return `${Object.entries(props).map(([k, v]) => `${k}=${v}`).join('\n')}\n`
}

function ok(stdout: string): ExecResult {
  return { stdout, stderr: '', exitCode: 0 }
}

/** The marked task JSON a unit file carries, as written (the store's own fields included). */
function markedJson(text: string): Record<string, unknown> {
  const line = text.split('\n').find(l => l.includes('X-ANAS-Task='))!
  return JSON.parse(line.slice(line.indexOf('X-ANAS-Task=') + 'X-ANAS-Task='.length)) as Record<string, unknown>
}

/** A valid cloud sync task under `name`. */
function cloudSyncTask(name: string) {
  return CloudSyncTaskSchema.parse({ name, source: '/tank/p', remote: 'gt', path: '', schedule: 'daily' })
}

/** A MockExecutor answering every systemctl call with success (unit writes/removals). */
function systemctlOk(): MockExecutor {
  const mock = new MockExecutor()
  mock.addFixture({ command: SYSTEMCTL, result: ok('') })
  return mock
}

/** `systemctl show` fixtures for the status derivation (service + timer). */
function statusMock(opts: {
  kind?: TaskUnitKind
  active?: string
  result?: string
  execStatus?: string
  exitTs?: string
  nextTs?: string
  lastTrigger?: string
  journal?: string
}): MockExecutor {
  const kind = opts.kind ?? CLOUD_UNIT_KIND
  const mock = new MockExecutor()
  mock.addFixture({
    command: SYSTEMCTL,
    args: ['show', serviceUnitName(kind, TASK), '-p', SHOW_STATUS_PROPS],
    result: ok(showBlob({
      ActiveState: opts.active ?? 'inactive',
      Result: opts.result ?? 'success',
      ExecMainStatus: opts.execStatus ?? '0',
      ExecMainExitTimestamp: opts.exitTs ?? '',
      InactiveEnterTimestamp: '',
    })),
  })
  mock.addFixture({
    command: SYSTEMCTL,
    args: ['show', timerUnitName(kind, TASK), '-p', TIMER_STATUS_PROPS],
    result: ok(`NextElapseUSecRealtime=${opts.nextTs ?? '0'}\nLastTriggerUSec=${opts.lastTrigger ?? ''}\n`),
  })
  if (opts.journal !== undefined) {
    mock.addFixture({
      command: JOURNALCTL,
      args: ['-u', serviceUnitName(kind, TASK), '-n', '200', '-o', 'short-iso', '--no-pager'],
      result: ok(opts.journal),
    })
  }
  return mock
}

/** A mock whose journalctl returns `journal` for the task's unit. */
function journalMock(journal: string, kind: TaskUnitKind = CLOUD_UNIT_KIND): MockExecutor {
  const mock = new MockExecutor()
  mock.addFixture({
    command: JOURNALCTL,
    args: ['-u', serviceUnitName(kind, TASK), '-n', '200', '-o', 'short-iso', '--no-pager'],
    result: ok(journal),
  })
  return mock
}

/** The trigger props the biweekly gate reads, both stamped at `stamp`. */
function triggerFixtures(mock: MockExecutor, stamp: string, kind: TaskUnitKind = CLOUD_UNIT_KIND): MockExecutor {
  mock.addFixture({
    command: SYSTEMCTL,
    args: ['show', timerUnitName(kind, TASK), '-p', 'LastTriggerUSec'],
    result: ok(`LastTriggerUSec=${stamp}\n`),
  })
  mock.addFixture({
    command: SYSTEMCTL,
    args: ['show', serviceUnitName(kind, TASK), '-p', 'InactiveExitTimestamp'],
    result: ok(`InactiveExitTimestamp=${stamp}\n`),
  })
  return mock
}

/** A journal blob whose newest runner result is a real success at `at`. */
function successJournal(at: string, after: string[] = [], kind: TaskUnitKind = CLOUD_UNIT_KIND): string {
  return [
    `${at} anas-pve ${kind.prefix}${TASK}[900]: {"task":"${TASK}","result":{"status":"success","bytes":4096,"files":3}}`,
    ...after,
  ].join('\n')
}

/**
 * A mock scripting a Run-Now: `systemctl show` walks `shows` (the last repeats),
 * `systemctl start` answers with `startExit`/`startStderr`, journalctl returns
 * `journal`. Everything the supervisor reads, nothing it does not.
 */
function superviseMock(opts: {
  shows: Record<string, string>[]
  journal?: string
  startExit?: number
  startStderr?: string
}): MockExecutor {
  const mock = new MockExecutor()
  mock.addFixture({
    command: SYSTEMCTL,
    args: ['show', SERVICE, '-p', SHOW_RUN_PROPS],
    results: opts.shows.map(s => ok(showBlob(s))),
  })
  mock.addFixture({
    command: SYSTEMCTL,
    args: ['start', '--no-block', SERVICE],
    result: { stdout: '', stderr: opts.startStderr ?? '', exitCode: opts.startExit ?? 0 },
  })
  mock.addFixture({
    command: JOURNALCTL,
    args: ['-u', SERVICE, '-n', '200', '-o', 'short-iso', '--no-pager'],
    result: ok(opts.journal ?? ''),
  })
  return mock
}

async function noopSleep(): Promise<void> {}
const FAST = { pollIntervalMs: 0, timeoutMs: 60000, sleep: noopSleep }

const OK_JOURNAL = [
  '2026-09-20T02:00:00+0000 anas-pve systemd[1]: Starting ANAS cloud sync task offsite...',
  `2026-09-20T02:00:07+0000 anas-pve anas-cloud-offsite[999]: {"task":"offsite","result":{"status":"success","bytes":4096,"files":3,"checks":12,"deletes":0}}`,
  '2026-09-20T02:00:07+0000 anas-pve systemd[1]: anas-cloud-offsite.service: Deactivated successfully.',
].join('\n')

/** A journalctl mock for one unit bounded at `sinceMs` (no `--since` when null). */
function boundedJournalMock(unit: string, sinceMs: number | null, journal = OK_JOURNAL): MockExecutor {
  const since = sinceMs === null ? [] : ['--since', `@${Math.floor(sinceMs / 1000)}`]
  const mock = new MockExecutor()
  mock.addFixture({ command: JOURNALCTL, args: ['-u', unit, ...since, '-n', '200', '-o', 'short-iso', '--no-pager'], result: ok(journal) })
  return mock
}

const SKIPPED_JOURNAL = [
  '2026-09-20T02:00:01+0000 anas-pve anas-cloud-offsite[1001]: {"task":"offsite","result":{"status":"skipped-off-week","reason":"ISO week 39 is odd, this task runs even weeks"}}',
  '2026-09-20T02:00:01+0000 anas-pve systemd[1]: anas-cloud-offsite.service: Deactivated successfully.',
].join('\n')

const FAILED_JOURNAL = [
  '2026-09-20T02:00:03+0000 anas-pve anas-cloud-offsite[1010]: Error: Failed to create file system for "offsite:backups": couldn\'t connect SSH: dial tcp 192.0.2.1:22: i/o timeout',
  '2026-09-20T02:00:03+0000 anas-pve systemd[1]: anas-cloud-offsite.service: Main process exited, code=exited, status=1/FAILURE',
  '2026-09-20T02:00:03+0000 anas-pve systemd[1]: anas-cloud-offsite.service: Failed with result \'exit-code\'.',
].join('\n')

describe('task units — unit names come from the descriptor', () => {
  it('the cloud prefix names both units', () => {
    assert.equal(serviceUnitName(CLOUD_UNIT_KIND, TASK), SERVICE)
    assert.equal(timerUnitName(CLOUD_UNIT_KIND, TASK), TIMER)
  })

  it('backup keeps its own names off the same code', () => {
    assert.equal(serviceUnitName(BACKUP_UNIT_KIND, TASK), 'anas-backup-offsite.service')
    assert.equal(timerUnitName(BACKUP_UNIT_KIND, TASK), 'anas-backup-offsite.timer')
  })
})

describe('task units — status derivation under the cloud prefix', () => {
  const futureUsec = String((Date.now() + 3_600_000) * 1000)
  const pastUsec = String((Date.now() - 3_600_000) * 1000)

  it('deriveTaskRunResult maps systemd state to a result', () => {
    assert.equal(deriveTaskRunResult({ ActiveState: 'activating', Result: '' }), 'running')
    assert.equal(deriveTaskRunResult({ ActiveState: 'failed', Result: 'exit-code' }), 'failure')
    assert.equal(deriveTaskRunResult({ ActiveState: 'inactive', Result: 'success' }), 'success')
    assert.equal(deriveTaskRunResult({ ActiveState: 'inactive', Result: 'exit-code' }), 'failure')
    assert.equal(deriveTaskRunResult({}), 'unknown')
  })

  it('the deliberate-skip exit code reads as `skipped`, not success or failure', () => {
    const skipped = { ActiveState: 'inactive', Result: 'success', ExecMainStatus: String(BACKUP_SKIP_EXIT_CODE) }
    assert.equal(deriveTaskRunResult(skipped), 'skipped')
    assert.equal(runFailed(skipped), false)
  })

  it('ENABLED with a future next run reads success and is not overdue', async () => {
    const st = await deriveTaskStatus(CLOUD_UNIT_KIND, NO_DIR, statusMock({ exitTs: 'Sun 2026-09-20 02:00:07 UTC', nextTs: futureUsec }), task())
    assert.equal(st.lastRunResult, 'success')
    assert.equal(st.lastRunAt, '2026-09-20T02:00:07.000Z')
    assert.equal(st.overdue, false)
    assert.notEqual(st.nextRunAt, null)
  })

  it('ENABLED with a next elapse in the PAST is overdue (the timer never caught up)', async () => {
    const st = await deriveTaskStatus(CLOUD_UNIT_KIND, NO_DIR, statusMock({ exitTs: 'Sun 2026-09-20 02:00:07 UTC', nextTs: pastUsec }), task({ enabled: true }))
    assert.equal(st.overdue, true)
  })

  it('DISABLED reports `disabled` with no run to date, and is never overdue (F9)', async () => {
    const st = await deriveTaskStatus(CLOUD_UNIT_KIND, NO_DIR, statusMock({ nextTs: pastUsec }), task({ enabled: false }))
    assert.equal(st.lastRunResult, 'disabled')
    assert.equal(st.lastRunAt, null)
    assert.equal(st.overdue, false)
  })

  it('ENABLED with no retained history reads `never-run`, never a fabricated success', async () => {
    const st = await deriveTaskStatus(CLOUD_UNIT_KIND, NO_DIR, statusMock({ nextTs: futureUsec }), task())
    assert.equal(st.lastRunResult, 'never-run')
  })

  it('a FAILED unit reads failure', async () => {
    const st = await deriveTaskStatus(CLOUD_UNIT_KIND, NO_DIR, statusMock({ active: 'failed', result: 'exit-code', execStatus: '1', exitTs: 'Sun 2026-09-20 02:00:03 UTC' }), task())
    assert.equal(st.lastRunResult, 'failure')
  })

  it('a SKIPPED run keeps the cadence honest: 8 days is fine, 15 is overdue', async () => {
    const now = Date.UTC(2026, 8, 22, 2, 0, 0)
    const futureTs = String((now + DAY_MS) * 1000)
    const stamp = (ms: number): string => new Date(ms).toISOString().replace('.000Z', '+0000')
    const skipped = {
      execStatus: String(BACKUP_SKIP_EXIT_CODE),
      exitTs: 'Tue 2026-09-22 02:00:01 UTC',
      nextTs: futureTs,
    }

    const recent = await deriveTaskStatus(CLOUD_UNIT_KIND, NO_DIR, statusMock({ ...skipped, journal: successJournal(stamp(now - 8 * DAY_MS)) }), task({ cadence: BIWEEKLY }), now)
    assert.equal(recent.lastRunResult, 'skipped')
    assert.equal(recent.lastSuccessAt, new Date(now - 8 * DAY_MS).toISOString())
    assert.equal(recent.overdue, false)

    const stale = await deriveTaskStatus(CLOUD_UNIT_KIND, NO_DIR, statusMock({ ...skipped, journal: successJournal(stamp(now - 15 * DAY_MS)) }), task({ cadence: BIWEEKLY }), now)
    assert.equal(stale.overdue, true)
  })

  it('a raw-schedule task never pays for the journal read (no period to measure)', async () => {
    // A live skipped run (this boot's exit timestamp): with no record at all the
    // reboot fallback reads the journal by design (taskstatus.1).
    const mock = statusMock({ execStatus: String(BACKUP_SKIP_EXIT_CODE), exitTs: 'Tue 2026-09-22 02:00:01 UTC', journal: '' })
    const st = await deriveTaskStatus(CLOUD_UNIT_KIND, NO_DIR, mock, task(), Date.now())
    assert.equal(st.lastSuccessAt, null)
    assert.equal(mock.calls.some(c => c.command === JOURNALCTL), false)
  })

  it('every source fails OPEN: an executor with no fixtures blanks nothing', async () => {
    const st = await deriveTaskStatus(CLOUD_UNIT_KIND, NO_DIR, new MockExecutor(), task())
    assert.equal(st.lastRunResult, 'unknown')
    assert.equal(st.lastRunAt, null)
    assert.equal(st.nextRunAt, null)
    assert.equal(st.overdue, false)
  })
})

describe('task units — the last run survives a reboot (taskstatus.1 wiring)', () => {
  // The precedence itself is proven once in unit-run-status.test.ts; this
  // proves the task kinds reach it with their own units and result map.
  it('empty post-reboot props + the runner\'s result line → that verdict and time (backup and cloud)', async () => {
    for (const kind of [BACKUP_UNIT_KIND, CLOUD_UNIT_KIND]) {
      const st = await deriveTaskStatus(kind, NO_DIR, statusMock({ kind, journal: successJournal('2026-10-05T02:00:07+0000', [], kind) }), task())
      assert.equal(st.lastRunResult, 'success')
      assert.equal(st.lastRunAt, '2026-10-05T02:00:07.000Z')
      assert.equal(st.lastRunNote, undefined)
    }
  })

  it('one journal read per row: the derivation\'s rung and the cadence last-success lookup share it', async () => {
    // After a reboot the newest line is an off-week skip, so the derivation
    // reads the journal AND the weekly cadence asks for the last success.
    const skip = `2026-10-05T02:00:09+0000 anas-pve anas-cloud-${TASK}[901]: {"task":"${TASK}","result":{"status":"skipped-off-week"}}`
    const mock = statusMock({ journal: successJournal('2026-09-28T02:00:07+0000', [skip]), lastTrigger: 'Mon 2026-10-05 02:00:00 UTC' })
    const st = await deriveTaskStatus(CLOUD_UNIT_KIND, NO_DIR, mock, task({ cadence: { kind: 'weekly', days: ['Mon'], time: '02:00' } }), Date.UTC(2026, 9, 6))
    assert.equal(st.lastRunResult, 'skipped')
    assert.equal(st.lastSuccessAt, '2026-09-28T02:00:07.000Z')
    assert.equal(mock.calls.filter(c => c.command === JOURNALCTL).length, 1)
    // …and one timer show, whichever rung answered.
    assert.equal(mock.calls.filter(c => c.args.includes(timerUnitName(CLOUD_UNIT_KIND, TASK))).length, 1)
  })

  it('a disabled task with no live record reads disabled without touching the journal', async () => {
    const mock = statusMock({ journal: successJournal('2026-10-05T02:00:07+0000') })
    const st = await deriveTaskStatus(CLOUD_UNIT_KIND, NO_DIR, mock, task({ enabled: false }))
    assert.equal(st.lastRunResult, 'disabled')
    assert.equal(st.lastRunAt, null)
    assert.equal(mock.calls.some(c => c.command === JOURNALCTL), false)
  })

  it('empty post-reboot props + no result line + the timer stamp → unknown with the note', async () => {
    const mock = statusMock({ journal: '', lastTrigger: 'Mon 2026-10-05 02:00:00 UTC' })
    const st = await deriveTaskStatus(CLOUD_UNIT_KIND, NO_DIR, mock, task())
    assert.equal(st.lastRunResult, 'unknown')
    assert.equal(st.lastRunAt, '2026-10-05T02:00:00.000Z')
    assert.equal(st.lastRunNote, 'ran at 2026-10-05 02:00 UTC; result not retained across the reboot')
  })
})

describe('task units — journald reads under the cloud prefix', () => {
  it('readRecentJournal reads the CLOUD unit and fails open to ""', async () => {
    const mock = journalMock(OK_JOURNAL)
    assert.match(await readRecentJournal(CLOUD_UNIT_KIND, NO_DIR, mock, TASK), /anas-cloud-offsite/)
    assert.deepEqual(mock.calls[0].args, ['-u', SERVICE, '-n', '200', '-o', 'short-iso', '--no-pager'])
    // A journal fixture for the BACKUP unit is not this task's journal.
    assert.equal(await readRecentJournal(BACKUP_UNIT_KIND, NO_DIR, mock, TASK), '')
    assert.equal(await readRecentJournal(CLOUD_UNIT_KIND, NO_DIR, new MockExecutor(), TASK), '')
  })

  it('messageFromJournalLine strips the syslog prefix, bracket or not', () => {
    assert.equal(
      messageFromJournalLine('2026-09-20T02:00:03+0000 anas-pve anas-cloud-offsite[1010]: Error: nope'),
      'Error: nope',
    )
    assert.equal(
      messageFromJournalLine('2026-09-20T02:00:03+0000 anas-pve rclone: transferred 3 files'),
      'transferred 3 files',
    )
  })

  it('parseHelperResult recovers the runner result JSON, typed by the caller', () => {
    const r = parseHelperResult<{ status?: string, bytes?: number, files?: number }>(OK_JOURNAL)
    assert.ok(r)
    assert.equal(r!.status, 'success')
    assert.equal(r!.bytes, 4096)
    assert.equal(r!.files, 3)
    // A failure logs stderr, not a result line.
    assert.equal(parseHelperResult(FAILED_JOURNAL), null)
  })

  it('readLastSuccessAt finds the newest REAL success past skips and failures', async () => {
    const journal = successJournal('2026-09-08T02:00:07+0000', [
      '2026-09-15T02:00:01+0000 anas-pve anas-cloud-offsite[930]: {"task":"offsite","result":{"status":"skipped-off-week","reason":"off week"}}',
      '2026-09-22T02:00:03+0000 anas-pve anas-cloud-offsite[940]: Error: directory not found',
    ])
    assert.equal(await readLastSuccessAt(CLOUD_UNIT_KIND, NO_DIR, journalMock(journal), TASK), '2026-09-08T02:00:07.000Z')
    // No record (rotated journal / never run) is null, never a guess.
    assert.equal(await readLastSuccessAt(CLOUD_UNIT_KIND, NO_DIR, journalMock(''), TASK), null)
    assert.equal(await readLastSuccessAt(CLOUD_UNIT_KIND, NO_DIR, new MockExecutor(), TASK), null)
  })

  it('failureDetailFromJournal prefers the verbatim Error line over systemd boilerplate', () => {
    assert.match(failureDetailFromJournal(CLOUD_UNIT_KIND, FAILED_JOURNAL) ?? '', /^Error: Failed to create file system/)
  })

  it('the boilerplate filter is built from the DESCRIPTOR prefix', () => {
    // No `Error:` line: the fallback must skip systemd's own `<unit>.service: …`
    // trailer for THIS kind and land on the runner's failure line.
    const journal = [
      '2026-09-20T02:00:03+0000 anas-pve anas-cloud-offsite[1010]: rclone failed with exit code 7',
      '2026-09-20T02:00:03+0000 anas-pve systemd[1]: anas-cloud-offsite.service: Failed with result \'exit-code\'.',
    ].join('\n')
    assert.equal(failureDetailFromJournal(CLOUD_UNIT_KIND, journal), 'rclone failed with exit code 7')
    // The SAME journal read with backup's descriptor: `anas-cloud-…service:` is
    // not backup's boilerplate, so the trailer is taken as the failure line.
    assert.match(failureDetailFromJournal(BACKUP_UNIT_KIND, journal) ?? '', /^anas-cloud-offsite\.service: Failed/)
  })

  it('cause hints are per-kind: backup\'s owner-mismatch line is not cloud\'s', () => {
    const journal = [
      '2026-09-20T02:00:03+0000 anas-pve anas-cloud-offsite[1010]: owner mismatch on the target',
      '2026-09-20T02:00:03+0000 anas-pve anas-cloud-offsite[1010]: cleanup skipped',
      '2026-09-20T02:00:03+0000 anas-pve systemd[1]: anas-cloud-offsite.service: Failed with result \'exit-code\'.',
    ].join('\n')
    // Backup's hint REACHES BACK past a later line to the real cause.
    assert.equal(failureDetailFromJournal(BACKUP_UNIT_KIND, journal), 'owner mismatch on the target')
    // Cloud declares no such hint, so it takes the last line the unit itself
    // printed — honest, and nothing of backup's vocabulary leaks in.
    assert.equal(failureDetailFromJournal(CLOUD_UNIT_KIND, journal), 'cleanup skipped')
  })

  it('a guard refusal beats systemd\'s "Failed to start <unit>" sentence', () => {
    // The real shape, captured on the stunt node (rclone.2 slice 3): the
    // runner prints the refusal, which says nothing about failing, and systemd
    // then writes three lines of its own — one of which puts the unit name
    // INSIDE the sentence rather than in front of it. The operator must get the
    // refusal, never systemd's "Failed to start …".
    const refusal = '/mnt/gt-unmounted is a mount defined in /etc/fstab but not mounted right now - '
      + 'the directory would be empty or incomplete, so the run is refused instead of reading through it. '
      + 'Mount /mnt/gt-unmounted and run it again.'
    const journal = [
      '2026-09-24T21:30:15+0000 anas-pve systemd[1]: Starting anas-cloud-gtunmounted.service - ANAS cloud sync task gtunmounted...',
      `2026-09-24T21:30:25+0000 anas-pve node[1884805]: ${refusal}`,
      '2026-09-24T21:30:25+0000 anas-pve systemd[1]: anas-cloud-gtunmounted.service: Main process exited, code=exited, status=1/FAILURE',
      '2026-09-24T21:30:25+0000 anas-pve systemd[1]: anas-cloud-gtunmounted.service: Failed with result \'exit-code\'.',
      '2026-09-24T21:30:25+0000 anas-pve systemd[1]: Failed to start anas-cloud-gtunmounted.service - ANAS cloud sync task gtunmounted.',
      '2026-09-24T21:30:25+0000 anas-pve systemd[1]: anas-cloud-gtunmounted.service: Consumed 698ms CPU time, 81.8M memory peak.',
    ].join('\n')
    assert.equal(failureDetailFromJournal(CLOUD_UNIT_KIND, journal), refusal)
  })

  it('an empty journal yields no detail at all', () => {
    assert.equal(failureDetailFromJournal(CLOUD_UNIT_KIND, ''), null)
  })
})

describe('task units — the store binds kind and directory once (own.13 0a)', () => {
  it('a journal read bounds at the unit\'s createdAt in the STORE\'S dir', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anas-store-dir-'))
    try {
      const stored = CloudSyncTaskSchema.parse({
        name: TASK,
        source: '/tank/pictures',
        remote: 'backblaze',
        path: 'pve1/pictures',
        mode: 'copy',
        schedule: '*-*-* 02:00:00',
      })
      const store = cloudTasks(dir)
      const writes = new MockExecutor()
      writes.addFixture({ command: SYSTEMCTL, result: ok('') })
      await store.put(writes, stored)
      // The bound is when the UNIT was created, carried in the marked JSON
      // (own.13 0b) and read from THIS dir's file — what is new here is that
      // the store, not the caller, supplies the directory.
      const created = markedJson(await readFile(join(dir, SERVICE), 'utf-8')).createdAt as string
      assert.ok(Date.parse(created) > 0)
      const argv = ['-u', SERVICE, '--since', `@${Math.floor(Date.parse(created) / 1000)}`, '-n', '200', '-o', 'short-iso', '--no-pager']
      const mock = new MockExecutor()
      mock.addFixture({ command: JOURNALCTL, args: argv, result: ok(OK_JOURNAL) })
      assert.match(await store.readRecentJournal(mock, TASK), /anas-cloud-offsite/)
      assert.deepEqual(mock.calls[0].args, argv)
      // No unit file in its dir → no bound, exactly as before.
      const unbounded = journalMock(OK_JOURNAL)
      await cloudTasks(NO_DIR).readRecentJournal(unbounded, TASK)
      assert.deepEqual(unbounded.calls[0].args, ['-u', SERVICE, '-n', '200', '-o', 'short-iso', '--no-pager'])
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('task units — own.13 0b: one list answer', () => {
  it('a missing directory and a file where the directory should be are both unlistable (own.13 2a)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anas-list-'))
    try {
      const missingDir = join(dir, 'absent')
      const missing = await cloudTasks(missingDir).list()
      assert.ok(missing.code === 'unlistable')
      assert.equal(missing.reason, `the cloud sync task units in ${missingDir} could not be listed (the directory does not exist)`)
      const notDir = join(dir, 'systemd')
      await writeFile(notDir, 'not a directory', 'utf-8')
      const list = await cloudTasks(notDir).list()
      assert.ok(list.code === 'unlistable')
      assert.equal(list.reason, `the cloud sync task units in ${notDir} could not be listed (ENOTDIR)`)
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('one good unit, and the three rows that are not a task', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anas-list-'))
    try {
      await writeFile(join(dir, 'anas-cloud-good.service'), renderServiceUnit(cloudSyncTask('good')), 'utf-8')
      await mkdir(join(dir, 'anas-cloud-unread.service'))
      await writeFile(join(dir, 'anas-cloud-legacy.service'), '# X-ANAS-Task={not json\n', 'utf-8')
      await writeFile(join(dir, 'anas-cloud-renamed.service'), renderServiceUnit(cloudSyncTask('original')), 'utf-8')
      const list = await cloudTasks(dir).list()
      assert.ok(list.code === 'ok')
      assert.deepEqual(list.items.map(t => t.name), ['good'])
      assert.deepEqual(list.unreadable.map(u => [u.name, u.file, u.why]), [
        ['legacy', 'anas-cloud-legacy.service', 'parsed'],
        ['renamed', 'anas-cloud-renamed.service', 'name-mismatch'],
        ['unread', 'anas-cloud-unread.service', 'read'],
      ])
      const renamed = list.unreadable.find(u => u.why === 'name-mismatch')!
      assert.equal(renamed.reason, 'its unit file anas-cloud-renamed.service names the task \'original\', not \'renamed\'')
      assert.match(list.unreadable.find(u => u.why === 'read')!.reason, /its unit file anas-cloud-unread\.service could not be read \(EISDIR\)/)
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('the list names a mismatched unit unreadable and its skip line names both names', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anas-list-'))
    const warnings: string[] = []
    const original = console.warn
    try {
      await writeFile(join(dir, 'anas-cloud-good.service'), renderServiceUnit(cloudSyncTask('good')), 'utf-8')
      await writeFile(join(dir, 'anas-cloud-renamed.service'), renderServiceUnit(cloudSyncTask('original')), 'utf-8')
      console.warn = (msg?: unknown) => {
        warnings.push(String(msg))
      }
      const store = cloudTasks(dir)
      const listed = await store.list()
      store.warnSkippedUnits(listed.code === 'ok' ? listed.unreadable : [])
      assert.deepEqual(listed.code === 'ok' ? listed.items.map(t => t.name) : [], ['good'])
    }
    finally {
      console.warn = original
      await rm(dir, { recursive: true, force: true })
    }
    assert.ok(warnings.some(w => /\[cloud\] skipping anas-cloud-renamed\.service: its unit file anas-cloud-renamed\.service names the task 'original', not 'renamed'/.test(w)), warnings.join('\n'))
  })

  it('a single read refuses a unit whose stored name contradicts its file name', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anas-list-'))
    try {
      await writeFile(join(dir, 'anas-cloud-renamed.service'), renderServiceUnit(cloudSyncTask('original')), 'utf-8')
      const read = await cloudTasks(dir).get('renamed')
      assert.ok(read.state === 'unreadable')
      assert.equal(read.path, join(dir, 'anas-cloud-renamed.service'))
      assert.equal(read.reason, 'its unit file anas-cloud-renamed.service names the task \'original\', not \'renamed\'')
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('a mismatched unit is still deletable: the raw-text entry answers it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anas-list-'))
    try {
      await writeFile(join(dir, 'anas-cloud-renamed.service'), renderServiceUnit(cloudSyncTask('original')), 'utf-8')
      const entry = await cloudTasks(dir).entry('renamed')
      assert.equal(entry.state, 'present')
      assert.match(entry.unit, /X-ANAS-Task=/)
      assert.match(entry.unit, /"name":"original"/)
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('task units — own.13 0b: a task\'s history survives an edit', () => {
  const OLD = '2020-05-01T12:00:00.000Z'
  const OLD_MS = Date.parse(OLD)

  it('an edit keeps the createdAt an existing unit carries, and the journal bound with it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anas-history-'))
    try {
      // A unit created years ago, written out by hand.
      await writeFile(join(dir, SERVICE), renderServiceUnit(cloudSyncTask(TASK), OLD), 'utf-8')
      const before = boundedJournalMock(SERVICE, OLD_MS)
      await cloudTasks(dir).readRecentJournal(before, TASK)
      const argv = ['-u', SERVICE, '--since', `@${Math.floor(OLD_MS / 1000)}`, '-n', '200', '-o', 'short-iso', '--no-pager']
      assert.deepEqual(before.calls[0].args, argv)
      // The edit rewrites the files (atomic rename: a NEW file birth) but must
      // keep the task's own birthday.
      await cloudTasks(dir).put(systemctlOk(), { ...cloudSyncTask(TASK), path: 'pve1/moved' })
      assert.equal(markedJson(await readFile(join(dir, SERVICE), 'utf-8')).createdAt, OLD)
      const after = boundedJournalMock(SERVICE, OLD_MS)
      await cloudTasks(dir).readRecentJournal(after, TASK)
      assert.deepEqual(after.calls[0].args, argv)
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('a unit without the field keeps its birth-time bound and gains the field at its next save with that instant', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anas-history-'))
    try {
      await writeFile(join(dir, SERVICE), renderServiceUnit(cloudSyncTask(TASK)), 'utf-8')
      const st = await stat(join(dir, SERVICE))
      const birth = st.birthtimeMs > 0 ? st.birthtimeMs : st.ctimeMs
      const argv = ['-u', SERVICE, '--since', `@${Math.floor(birth / 1000)}`, '-n', '200', '-o', 'short-iso', '--no-pager']
      const born = boundedJournalMock(SERVICE, birth)
      await cloudTasks(dir).readRecentJournal(born, TASK)
      assert.deepEqual(born.calls[0].args, argv)
      // The next save records the instant the unit was born — the history it
      // already had does not move.
      await cloudTasks(dir).put(systemctlOk(), cloudSyncTask(TASK))
      const saved = markedJson(await readFile(join(dir, SERVICE), 'utf-8')).createdAt as string
      assert.equal(Math.floor(Date.parse(saved) / 1000), Math.floor(birth / 1000))
      const next = boundedJournalMock(SERVICE, Date.parse(saved))
      await cloudTasks(dir).readRecentJournal(next, TASK)
      assert.deepEqual(next.calls[0].args, argv)
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('a createdAt in the future is not believed: the journal binds at the file birth and the next save records that', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anas-history-'))
    try {
      // A unit hand-written with a createdAt far past any clock this store will
      // see. Believed, it would bound every journal read past the task's own
      // history (the two reviews of 0b reproduced exactly this).
      const FUTURE = '2099-01-01T00:00:00.000Z'
      await writeFile(join(dir, SERVICE), renderServiceUnit(cloudSyncTask(TASK), FUTURE), 'utf-8')
      const st = await stat(join(dir, SERVICE))
      const birth = st.birthtimeMs > 0 ? st.birthtimeMs : st.ctimeMs
      assert.ok(Date.parse(FUTURE) > Date.now(), 'the fixture carries a future instant')
      const argv = ['-u', SERVICE, '--since', `@${Math.floor(birth / 1000)}`, '-n', '200', '-o', 'short-iso', '--no-pager']
      const bounded = boundedJournalMock(SERVICE, birth)
      await cloudTasks(dir).readRecentJournal(bounded, TASK)
      assert.deepEqual(bounded.calls[0].args, argv, 'the read falls back to the file birth, not the future instant')
      // The next save records the birth it fell back to — a future field is
      // replaced, exactly as a missing or unparseable one is.
      await cloudTasks(dir).put(systemctlOk(), cloudSyncTask(TASK))
      const saved = markedJson(await readFile(join(dir, SERVICE), 'utf-8')).createdAt as string
      assert.equal(Math.floor(Date.parse(saved) / 1000), Math.floor(birth / 1000))
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('delete and re-create starts a new createdAt and a new journal bound', async () => {
    await withStampDir(async () => {
      const dir = await mkdtemp(join(tmpdir(), 'anas-history-'))
      try {
        await writeFile(join(dir, SERVICE), renderServiceUnit(cloudSyncTask(TASK), OLD), 'utf-8')
        const store = cloudTasks(dir)
        await store.remove(systemctlOk(), TASK)
        assert.deepEqual(await readdir(dir), [])
        await new Promise(r => setTimeout(r, 10))
        await store.put(systemctlOk(), cloudSyncTask(TASK))
        const ms = Date.parse(markedJson(await readFile(join(dir, SERVICE), 'utf-8')).createdAt as string)
        assert.ok(ms > OLD_MS)
        const argv = ['-u', SERVICE, '--since', `@${Math.floor(ms / 1000)}`, '-n', '200', '-o', 'short-iso', '--no-pager']
        const bound = boundedJournalMock(SERVICE, ms)
        await store.readRecentJournal(bound, TASK)
        assert.deepEqual(bound.calls[0].args, argv)
      }
      finally {
        await rm(dir, { recursive: true, force: true })
      }
    })
  })

  it('a failed edit puts the previous text back, createdAt and all', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anas-history-'))
    try {
      const original = renderServiceUnit(cloudSyncTask(TASK), OLD)
      await writeFile(join(dir, SERVICE), original, 'utf-8')
      await writeFile(join(dir, TIMER), renderTimerUnit(cloudSyncTask(TASK)), 'utf-8')
      const failing = new MockExecutor()
      failing.addFixture({ command: SYSTEMCTL, args: ['daemon-reload'], result: { stdout: '', stderr: 'boom', exitCode: 1 } })
      failing.addFixture({ command: SYSTEMCTL, result: ok('') })
      await assert.rejects(cloudTasks(dir).put(failing, { ...cloudSyncTask(TASK), path: 'pve1/moved' }), /boom/)
      assert.equal(await readFile(join(dir, SERVICE), 'utf-8'), original)
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('a task parsed from a unit carrying createdAt has no createdAt key', async () => {
    // The shared schemas strip it (no `.strict()`), so no API reply or request
    // ever carries the store's own field.
    const parsed = parseServiceUnit(renderServiceUnit(cloudSyncTask(TASK), OLD))
    assert.ok(parsed)
    assert.equal('createdAt' in parsed, false)
    assert.equal('createdAt' in CloudSyncTaskSchema.parse({ ...cloudSyncTask(TASK), createdAt: OLD }), false)
  })
})

describe('task units — trigger classification under the cloud prefix', () => {
  it('classifyTrigger: the TIMER fired it iff its last trigger is not older than this run', () => {
    const started = 'Tue 2026-09-22 02:00:00 UTC'
    assert.equal(classifyTrigger({ LastTriggerUSec: started }, { InactiveExitTimestamp: started }), 'scheduled')
    assert.equal(
      classifyTrigger({ LastTriggerUSec: started }, { InactiveExitTimestamp: 'Tue 2026-09-22 10:31:07 UTC' }),
      'manual',
    )
    // Unknowable → manual, which leaves the gate open (never a missed run).
    assert.equal(classifyTrigger({ LastTriggerUSec: 'n/a' }, { InactiveExitTimestamp: started }), 'manual')
    assert.equal(classifyTrigger({}, {}), 'manual')
  })

  it('deriveTriggerSource reads the CLOUD timer + service props (fail-open to manual)', async () => {
    const mock = triggerFixtures(new MockExecutor(), 'Tue 2026-09-22 02:00:00 UTC')
    assert.equal(await deriveTriggerSource(CLOUD_UNIT_KIND, mock, TASK), 'scheduled')
    assert.deepEqual(mock.calls.map(c => c.args[1]).sort(), [SERVICE, TIMER])
    assert.equal(await deriveTriggerSource(CLOUD_UNIT_KIND, new MockExecutor(), TASK), 'manual')
  })
})

describe('task units — the biweekly parity gate under the cloud prefix', () => {
  it('no cadence: never gated, and nothing is read at all', async () => {
    const mock = new MockExecutor()
    const d = await gateRun(CLOUD_UNIT_KIND, NO_DIR, mock, task(), new Date(2026, 8, 22))
    assert.equal(d.run, true)
    assert.equal(d.reason, 'ungated')
    assert.equal(mock.calls.length, 0)
  })

  // ISO weeks (`date +%V`): 2026-09-22 is week 39 (ODD), 2026-09-29 is week 40
  // (EVEN) — and the cadence above runs EVEN weeks.
  it('an EVEN-week scheduled fire of an even-parity task runs, without a journal read', async () => {
    const mock = triggerFixtures(journalMock(successJournal('2026-09-15T02:00:07+0000')), 'Tue 2026-09-29 02:00:00 UTC')
    const d = await gateRun(CLOUD_UNIT_KIND, NO_DIR, mock, task({ cadence: BIWEEKLY }), new Date(2026, 8, 29, 2, 0))
    assert.equal(d.run, true)
    assert.equal(d.reason, 'on-week')
    assert.equal(mock.calls.some(c => c.command === JOURNALCTL), false)
  })

  it('an ODD-week scheduled fire skips, reading the journal for the heal check', async () => {
    const mock = triggerFixtures(journalMock(successJournal('2026-09-15T02:00:07+0000')), 'Tue 2026-09-22 02:00:00 UTC')
    const d = await gateRun(CLOUD_UNIT_KIND, NO_DIR, mock, task({ cadence: BIWEEKLY }), new Date(2026, 8, 22, 2, 0))
    assert.equal(d.run, false)
    assert.equal(d.reason, 'off-week')
    assert.ok(mock.calls.some(c => c.command === JOURNALCTL))
  })

  it('the HEAL rule: an off week runs anyway when a full period passed without a success', async () => {
    const stale = new Date(Date.UTC(2026, 7, 25, 2, 0, 0)).toISOString().replace('.000Z', '+0000')
    const mock = triggerFixtures(journalMock(successJournal(stale)), 'Tue 2026-09-22 02:00:00 UTC')
    const d = await gateRun(CLOUD_UNIT_KIND, NO_DIR, mock, task({ cadence: BIWEEKLY }), new Date(2026, 8, 22, 2, 0))
    assert.equal(d.run, true)
    assert.equal(d.reason, 'heal')
  })

  it('no last-success record at all: run rather than risk a missed one', async () => {
    const mock = triggerFixtures(journalMock(''), 'Tue 2026-09-22 02:00:00 UTC')
    const d = await gateRun(CLOUD_UNIT_KIND, NO_DIR, mock, task({ cadence: BIWEEKLY }), new Date(2026, 8, 22, 2, 0))
    assert.equal(d.run, true)
    assert.equal(d.reason, 'no-record')
  })

  it('a MANUAL run of an off-week task is never gated', async () => {
    // No timer trigger stamp → classifyTrigger says manual, and the gate opens.
    const mock = journalMock(successJournal('2026-09-15T02:00:07+0000'))
    const d = await gateRun(CLOUD_UNIT_KIND, NO_DIR, mock, task({ cadence: BIWEEKLY }), new Date(2026, 8, 22, 2, 0))
    assert.equal(d.run, true)
    assert.equal(d.reason, 'manual')
  })
})

describe('task units — Run-Now supervision under the cloud prefix', () => {
  it('isRunActive classifies systemd snapshots', () => {
    assert.equal(isRunActive({ ActiveState: 'activating' }), true)
    assert.equal(isRunActive({ ActiveState: 'active' }), true)
    assert.equal(isRunActive({ ActiveState: 'reloading' }), true)
    assert.equal(isRunActive({ ActiveState: 'inactive' }), false)
    assert.equal(isRunActive({}), false)
  })

  it('runFailed: a non-success Result or a non-zero exit is a failure; the skip code is not', () => {
    assert.equal(runFailed({ ActiveState: 'inactive', Result: 'success', ExecMainStatus: '0' }), false)
    assert.equal(runFailed({ ActiveState: 'failed', Result: 'exit-code' }), true)
    assert.equal(runFailed({ ActiveState: 'inactive', Result: 'success', ExecMainStatus: '1' }), true)
    assert.equal(
      runFailed({ ActiveState: 'inactive', Result: 'success', ExecMainStatus: String(BACKUP_SKIP_EXIT_CODE) }),
      false,
    )
  })

  it('active → completed: starts the CLOUD unit, polls to terminal, hands back the runner result', async () => {
    const mock = superviseMock({
      shows: [
        { ActiveState: 'inactive', Result: 'success', InvocationID: 'OLD' }, // pre-check
        { ActiveState: 'activating', Result: 'success', InvocationID: 'NEW' }, // running
        { ActiveState: 'inactive', Result: 'success', ExecMainStatus: '0', InvocationID: 'NEW' }, // done
      ],
      journal: OK_JOURNAL,
    })
    const progress: string[] = []
    const run = await superviseTaskRun<{ status?: string, bytes?: number }>(CLOUD_UNIT_KIND, NO_DIR, mock, TASK, { ...FAST, onProgress: m => progress.push(m) })
    assert.equal(run.status, 'success')
    assert.equal(run.alreadyRunning, false)
    assert.equal(run.reason, undefined)
    assert.equal(run.helper?.bytes, 4096)
    // The run went through the task's OWN unit, so one history holds both.
    assert.ok(mock.calls.some(c => c.command === SYSTEMCTL && c.args[0] === 'start' && c.args[2] === SERVICE))
    assert.deepEqual(progress, [`started cloud sync task '${TASK}'`])
  })

  it('active → failed: throws the journal\'s error line (so the job fails)', async () => {
    const mock = superviseMock({
      shows: [
        { ActiveState: 'inactive', Result: 'success', InvocationID: 'OLD' },
        { ActiveState: 'activating', InvocationID: 'NEW' },
        { ActiveState: 'failed', Result: 'exit-code', ExecMainStatus: '1', InvocationID: 'NEW' },
      ],
      journal: FAILED_JOURNAL,
    })
    await assert.rejects(superviseTaskRun(CLOUD_UNIT_KIND, NO_DIR, mock, TASK, FAST), /couldn't connect SSH/)
  })

  it('a failed run with NO journal line still throws, naming the kind and the task', async () => {
    const mock = superviseMock({
      shows: [
        { ActiveState: 'inactive', Result: 'success', InvocationID: 'OLD' },
        { ActiveState: 'failed', Result: 'exit-code', ExecMainStatus: '1', InvocationID: 'NEW' },
      ],
      journal: '',
    })
    await assert.rejects(
      superviseTaskRun(CLOUD_UNIT_KIND, NO_DIR, mock, TASK, FAST),
      /cloud sync task 'offsite' failed \(see the recent journal\)/,
    )
  })

  it('a deliberate skip is reported as skipped, with the runner\'s own reason carried', async () => {
    const mock = superviseMock({
      shows: [
        { ActiveState: 'inactive', Result: 'success', InvocationID: 'OLD' },
        // Fast finish: never observed active, but the invocation changed + exit 0.
        { ActiveState: 'inactive', Result: 'success', ExecMainStatus: '0', InvocationID: 'NEW' },
      ],
      journal: SKIPPED_JOURNAL,
    })
    const run = await superviseTaskRun<{ status?: string, reason?: string }>(CLOUD_UNIT_KIND, NO_DIR, mock, TASK, FAST)
    assert.equal(run.status, 'skipped')
    assert.match(run.helper?.reason ?? '', /ISO week 39 is odd/)
  })

  it('already running: supervises the in-flight run, starts no second one', async () => {
    const mock = superviseMock({
      shows: [
        { ActiveState: 'active', InvocationID: 'CUR' }, // pre-check: already running
        { ActiveState: 'active', InvocationID: 'CUR' },
        { ActiveState: 'inactive', Result: 'success', ExecMainStatus: '0', InvocationID: 'CUR' },
      ],
      journal: OK_JOURNAL,
    })
    const progress: string[] = []
    const run = await superviseTaskRun(CLOUD_UNIT_KIND, NO_DIR, mock, TASK, { ...FAST, onProgress: m => progress.push(m) })
    assert.equal(run.alreadyRunning, true)
    assert.equal(run.status, 'success')
    assert.equal(mock.calls.some(c => c.args[0] === 'start'), false)
    assert.deepEqual(progress, [`cloud sync task '${TASK}' is already running — waiting for it to finish`])
  })

  it('the TIMEOUT ceiling is truthful, not a failure', async () => {
    const mock = superviseMock({
      shows: [
        { ActiveState: 'inactive', Result: 'success', InvocationID: 'OLD' },
        { ActiveState: 'activating', InvocationID: 'NEW' }, // never leaves running
      ],
      journal: '',
    })
    let clock = 0
    const run = await superviseTaskRun(CLOUD_UNIT_KIND, NO_DIR, mock, TASK, {
      pollIntervalMs: 0,
      timeoutMs: 10,
      sleep: noopSleep,
      now: () => (clock += 4),
    })
    assert.equal(run.status, 'running')
    assert.equal(run.helper, null)
    // rclone.3 human-pass finding 2: the ceiling names where the run keeps
    // showing — the task row, which now carries the direct job's progress.
    assert.match(
      run.reason ?? '',
      /still running after 0s — systemd continues it; the task row shows its progress until it ends/,
    )
  })

  it('a failed systemctl start throws (there is nothing to supervise)', async () => {
    const mock = superviseMock({
      shows: [{ ActiveState: 'inactive', Result: 'success', InvocationID: 'OLD' }],
      startExit: 1,
      startStderr: `Failed to start ${SERVICE}: Unit not found.`,
    })
    await assert.rejects(superviseTaskRun(CLOUD_UNIT_KIND, NO_DIR, mock, TASK, FAST), /Unit not found/)
  })
})

describe('task units — the Run-Now gate inputs (rclone.3 human-pass findings)', () => {
  const SHOW_ACTIVE_PROPS = 'ActiveState,InactiveExitTimestamp'
  /** 2026-09-25T10:00:00Z in the usec form systemd actually prints. */
  const SINCE_USEC = String(Date.parse('2026-09-25T10:00:00Z') * 1000)

  function activeMock(props: Record<string, string>): MockExecutor {
    const mock = new MockExecutor()
    mock.addFixture({
      command: SYSTEMCTL,
      args: ['show', SERVICE, '-p', SHOW_ACTIVE_PROPS],
      result: ok(showBlob(props)),
    })
    return mock
  }

  it('readRunActive: an active unit answers active with the invocation start', async () => {
    const mock = activeMock({ ActiveState: 'active', InactiveExitTimestamp: SINCE_USEC })
    const run = await readRunActive(mock, CLOUD_UNIT_KIND, TASK)
    assert.deepEqual(run, { active: true, since: '2026-09-25T10:00:00.000Z' })
    // The ONE read the door makes — the two props the answer needs, no more.
    assert.deepEqual(mock.calls.at(0)?.args, ['show', SERVICE, '-p', SHOW_ACTIVE_PROPS])
  })

  it('readRunActive: a terminal run answers not-running, and never dates it (InactiveExit is when it ENDED)', async () => {
    const mock = activeMock({ ActiveState: 'inactive', InactiveExitTimestamp: SINCE_USEC })
    const run = await readRunActive(mock, CLOUD_UNIT_KIND, TASK)
    assert.deepEqual(run, { active: false, since: null })
  })

  it('readRunActive: an unreadable unit fails OPEN to not-running (the gate must not wedge)', async () => {
    const mock = new MockExecutor() // no fixture: the exec comes back 127 / empty
    const run = await readRunActive(mock, CLOUD_UNIT_KIND, TASK)
    assert.deepEqual(run, { active: false, since: null })
  })

  it('runningDirectJobProgress: the in-flight DIRECT run\'s progress text, verbatim, and nothing else', () => {
    const queue = new JobQueue()
    const watched = queue.submit('cloud.task.run', { user: 'root@pam', uid: 0, params: { task: TASK, direct: true } }, () => new Promise<void>(() => {}))
    // No progress yet — null, not ''.
    assert.equal(runningDirectJobProgress(queue, 'cloud.task.run', TASK), null)
    queue.get(watched.id)!.progress = 'copy: 1527851 of 17283186 bytes, 363 transferred, ETA 62685s'
    assert.equal(runningDirectJobProgress(queue, 'cloud.task.run', TASK), 'copy: 1527851 of 17283186 bytes, 363 transferred, ETA 62685s')
    // A different task, a different operation, and a FINISHED job all read as none.
    assert.equal(runningDirectJobProgress(queue, 'cloud.task.run', 'other'), null)
    assert.equal(runningDirectJobProgress(queue, 'backup.task.run', TASK), null)
    const finished = queue.submit('cloud.task.run', { user: 'root@pam', uid: 0, params: { task: TASK, direct: true } }, () => new Promise<void>(() => {}))
    queue.get(finished.id)!.status = 'completed'
    queue.get(finished.id)!.progress = 'stale last run'
    assert.equal(runningDirectJobProgress(queue, 'cloud.task.run', TASK), 'copy: 1527851 of 17283186 bytes, 363 transferred, ETA 62685s')
    // The supervising (non-direct) job never passes for the run itself.
    const supervisor = queue.submit('cloud.task.run', { user: 'root@pam', uid: 0, params: { task: TASK } }, () => new Promise<void>(() => {}))
    queue.get(supervisor.id)!.progress = 'cloud sync task \'offsite\' is already running — waiting for it to finish'
    assert.equal(runningDirectJobProgress(queue, 'cloud.task.run', TASK), 'copy: 1527851 of 17283186 bytes, 363 transferred, ETA 62685s')
  })

  it('runningRunConflictMessage: the run, its start, what continues it — and the live progress', () => {
    const active = { active: true as const, since: '2026-09-25T10:00:00.000Z' }
    assert.equal(
      runningRunConflictMessage(CLOUD_UNIT_KIND, TASK, active, 'copy: 1527851 of 17283186 bytes'),
      'Cloud sync task \'offsite\' is already running since 2026-09-25T10:00:00.000Z; '
      + 'it continues under systemd — wait for it to finish — copy: 1527851 of 17283186 bytes',
    )
    // No progress known (the direct job not yet started, or already polled away):
    // the sentence stands without it.
    assert.equal(
      runningRunConflictMessage(CLOUD_UNIT_KIND, TASK, active, null),
      'Cloud sync task \'offsite\' is already running since 2026-09-25T10:00:00.000Z; '
      + 'it continues under systemd — wait for it to finish',
    )
    // systemd could not date the invocation: the sentence keeps its shape.
    assert.equal(
      runningRunConflictMessage(BACKUP_UNIT_KIND, 'nightly', { active: true, since: null }, 'pbc: 4 of 9 snapshots'),
      'Backup task \'nightly\' is already running; '
      + 'it continues under systemd — wait for it to finish — pbc: 4 of 9 snapshots',
    )
  })

  it('deriveTaskStatus carries runActive off the same systemctl show it already read', async () => {
    const mock = new MockExecutor()
    mock.addFixture({
      command: SYSTEMCTL,
      args: ['show', SERVICE, '-p', SHOW_STATUS_PROPS],
      result: ok(showBlob({ ActiveState: 'active', Result: 'success' })),
    })
    mock.addFixture({ command: SYSTEMCTL, args: ['show', TIMER, '-p', TIMER_STATUS_PROPS], result: ok('NextElapseUSecRealtime=n/a\n') })
    const st = await deriveTaskStatus(CLOUD_UNIT_KIND, NO_DIR, mock, task())
    assert.equal(st.runActive, true)
  })
})

describe('task units — a cancelled run (rclone.5)', () => {
  const CANCELLED_JOURNAL = [
    '2026-09-25T14:02:20+0000 anas-pve anas-cloud-offsite[1200]: {"task":"offsite","result":{"status":"cancelled","reason":"cancelled by alice@pve at 2026-09-25T14:02:11.000Z","cancelledBy":"alice@pve","cancelledAt":"2026-09-25T14:02:11.000Z"}}',
    '2026-09-25T14:02:20+0000 anas-pve systemd[1]: anas-cloud-offsite.service: Main process exited, code=exited, status=130/n/a',
    '2026-09-25T14:02:20+0000 anas-pve systemd[1]: anas-cloud-offsite.service: Failed with result \'exit-code\'.',
  ].join('\n')

  it('the runner\'s cancel exit (130) reads `cancelled` — never failure — whichever way systemd recorded it', () => {
    assert.equal(TASK_CANCELLED_EXIT_CODE, 130)
    // The unit as rendered today: 130 is not a declared success → systemd says failed.
    assert.equal(deriveTaskRunResult({ ActiveState: 'failed', Result: 'exit-code', ExecMainStatus: '130' }), 'cancelled')
    // A unit that declared it a success would read Result=success — still cancelled.
    assert.equal(deriveTaskRunResult({ ActiveState: 'inactive', Result: 'success', ExecMainStatus: '130' }), 'cancelled')
    // Any other failure stays a failure; a RUNNING unit is running, whatever the last exit was.
    assert.equal(deriveTaskRunResult({ ActiveState: 'failed', Result: 'exit-code', ExecMainStatus: '1' }), 'failure')
    assert.equal(deriveTaskRunResult({ ActiveState: 'active', Result: 'success', ExecMainStatus: '130' }), 'running')
  })

  it('the status carries "cancelled by <user> at <time>" from the runner\'s result line, and never warns', async () => {
    const st = await deriveTaskStatus(CLOUD_UNIT_KIND, NO_DIR, statusMock({ active: 'failed', result: 'exit-code', execStatus: '130', exitTs: 'Thu 2026-09-25 14:02:20 UTC', journal: CANCELLED_JOURNAL }), task())
    assert.equal(st.lastRunResult, 'cancelled')
    assert.equal(st.lastRunNote, 'cancelled by alice@pve at 2026-09-25T14:02:11.000Z')
    assert.equal(st.lastRunAt, '2026-09-25T14:02:20.000Z')
    assert.deepEqual(buildTaskWarnings(CLOUD_UNIT_KIND, [{ name: TASK, enabled: true, lastRunResult: 'cancelled', overdue: false }]), [])
  })

  it('no note once the journal has rotated past the line — and none for any other result', async () => {
    const rotated = await deriveTaskStatus(CLOUD_UNIT_KIND, NO_DIR, statusMock({ active: 'failed', result: 'exit-code', execStatus: '130', exitTs: 'Thu 2026-09-25 14:02:20 UTC', journal: '' }), task())
    assert.equal(rotated.lastRunResult, 'cancelled')
    assert.equal(rotated.lastRunNote, undefined)
    const ok = await deriveTaskStatus(CLOUD_UNIT_KIND, NO_DIR, statusMock({ exitTs: 'Sun 2026-09-20 02:00:07 UTC', journal: CANCELLED_JOURNAL }), task())
    assert.equal(ok.lastRunNote, undefined)
  })

  it('a Run-Now whose watched run was cancelled ends its OWN job `cancelled` with the runner\'s sentence', async () => {
    const mock = superviseMock({
      shows: [
        { ActiveState: 'inactive', Result: 'success', InvocationID: 'OLD' },
        { ActiveState: 'activating', InvocationID: 'NEW' },
        { ActiveState: 'failed', Result: 'exit-code', ExecMainStatus: '130', InvocationID: 'NEW' },
      ],
      journal: CANCELLED_JOURNAL,
    })
    await assert.rejects(
      superviseTaskRun(CLOUD_UNIT_KIND, NO_DIR, mock, TASK, FAST),
      (err: unknown) => err instanceof JobCancelledError && err.message === 'cancelled by alice@pve at 2026-09-25T14:02:11.000Z',
    )
  })

  it('runningDirectJobFields: the progress AND the id of the one in-flight direct job', () => {
    const queue = new JobQueue()
    assert.deepEqual(runningDirectJobFields(queue, 'cloud.task.run', TASK), {})
    const direct = queue.submit('cloud.task.run', { user: 'root@pam', uid: 0, params: { task: TASK, direct: true } }, () => new Promise<void>(() => {}))
    // No progress yet: the id alone (the run is still cancellable).
    assert.deepEqual(runningDirectJobFields(queue, 'cloud.task.run', TASK), { runningJobId: direct.id })
    queue.get(direct.id)!.progress = 'copy: 1 of 2 bytes'
    assert.deepEqual(runningDirectJobFields(queue, 'cloud.task.run', TASK), { runningProgress: 'copy: 1 of 2 bytes', runningJobId: direct.id })
    // The supervising job is never the one to cancel.
    const q2 = new JobQueue()
    q2.submit('cloud.task.run', { user: 'root@pam', uid: 0, params: { task: TASK } }, () => new Promise<void>(() => {}))
    assert.deepEqual(runningDirectJobFields(q2, 'cloud.task.run', TASK), {})
  })
})

describe('task units — the failed-state settle after a cancelled run (0.4.1)', () => {
  function settleMock(shows: Record<string, string>[], service = SERVICE): MockExecutor {
    const mock = new MockExecutor()
    mock.addFixture({ command: SYSTEMCTL, args: ['show', service, '-p', SHOW_RUN_PROPS], results: shows.map(s => ok(showBlob(s))) })
    return mock
  }

  it('waits for the unit to go terminal, then reset-faileds it when the exit was the cancel code', async () => {
    // The runner still polls (activating) at the first read, then exits 130.
    const mock = settleMock([
      { ActiveState: 'activating', Result: 'success' },
      { ActiveState: 'failed', Result: 'exit-code', ExecMainStatus: '130' },
    ])
    const reset = await clearCancelledRunFailedState(CLOUD_UNIT_KIND, mock, TASK, { pollIntervalMs: 0, timeoutMs: 60_000, sleep: noopSleep })
    assert.equal(reset, true)
    const argv = mock.calls.filter(c => c.command === SYSTEMCTL).map(c => c.args.join(' '))
    assert.ok(argv.includes('reset-failed anas-cloud-offsite.service'), argv.join(' | '))
  })

  it('the row still reads cancelled after the reset — Result=success + ExecMainStatus=130', () => {
    // What systemd reports once reset-failed has cleared the failed flag: the
    // Result resets to success, the exit code stays. The derivation answers
    // from the exit code — the same pin rclone.5 polish made, now the state a
    // settled unit actually carries.
    assert.equal(deriveTaskRunResult({ ActiveState: 'inactive', Result: 'success', ExecMainStatus: '130' }), 'cancelled')
  })

  it('a unit that failed for a REAL reason is left in the failed list', async () => {
    const mock = settleMock([{ ActiveState: 'failed', Result: 'exit-code', ExecMainStatus: '1' }])
    const reset = await clearCancelledRunFailedState(CLOUD_UNIT_KIND, mock, TASK, { pollIntervalMs: 0, timeoutMs: 60_000, sleep: noopSleep })
    assert.equal(reset, false)
    assert.deepEqual(mock.calls.filter(c => c.args[0] === 'reset-failed'), [])
  })

  it('a unit still activating at the ceiling gets no reset — a state we cannot see is not ours to clear', async () => {
    const mock = settleMock([{ ActiveState: 'activating', Result: 'success' }])
    const reset = await clearCancelledRunFailedState(CLOUD_UNIT_KIND, mock, TASK, { pollIntervalMs: 0, timeoutMs: 10, sleep: noopSleep })
    assert.equal(reset, false)
    assert.deepEqual(mock.calls.filter(c => c.args[0] === 'reset-failed'), [])
  })

  it('a systemd read that fails open to nothing resets nothing', async () => {
    const mock = new MockExecutor() // no fixtures: show answers 127 → {}
    const reset = await clearCancelledRunFailedState(CLOUD_UNIT_KIND, mock, TASK, { pollIntervalMs: 0, timeoutMs: 60_000, sleep: noopSleep })
    assert.equal(reset, false)
    assert.deepEqual(mock.calls.filter(c => c.args[0] === 'reset-failed'), [])
  })

  it('the settle works off the BACKUP unit name too — one helper, both kinds', async () => {
    const mock = settleMock([{ ActiveState: 'failed', Result: 'exit-code', ExecMainStatus: '130' }], 'anas-backup-offsite.service')
    const reset = await clearCancelledRunFailedState(BACKUP_UNIT_KIND, mock, TASK, { pollIntervalMs: 0, timeoutMs: 60_000, sleep: noopSleep })
    assert.equal(reset, true)
    const argv = mock.calls.filter(c => c.command === SYSTEMCTL).map(c => c.args.join(' '))
    assert.ok(argv.includes('reset-failed anas-backup-offsite.service'), argv.join(' | '))
  })
})

describe('task units — dashboard warnings in the kind\'s own category', () => {
  it('failures + silently-overdue only; disabled never warns; category is cloud', () => {
    const warnings = buildTaskWarnings(CLOUD_UNIT_KIND, [
      { name: 'ok', enabled: true, lastRunResult: 'success', overdue: false },
      { name: 'failing', enabled: true, lastRunResult: 'failure', overdue: false },
      { name: 'overdue', enabled: true, lastRunResult: 'success', overdue: true },
      { name: 'disabled-failing', enabled: false, lastRunResult: 'failure', overdue: true },
      { name: 'skipped', enabled: true, lastRunResult: 'skipped', overdue: false },
    ])
    assert.deepEqual(warnings.map(w => w.ref), ['failing', 'overdue'])
    for (const w of warnings) {
      assert.equal(w.category, 'cloud')
      assert.equal(w.level, 'warning')
    }
    assert.equal(warnings[0].message, 'Cloud sync task \'failing\' last run failed — check the Cloud Sync view')
    assert.equal(warnings[1].message, 'Cloud sync task \'overdue\' is overdue — check the Cloud Sync view')
  })

  it('collectTaskWarnings derives from the store\'s own list; an unlistable read throws (cr3 INVENTED-STATE-H1)', async () => {
    const mock = statusMock({ active: 'failed', result: 'exit-code', execStatus: '1', exitTs: 'Sun 2026-09-20 02:00:03 UTC' })
    const warnings = await collectTaskWarnings(
      CLOUD_UNIT_KIND,
      mock,
      '/etc/systemd/system',
      { code: 'ok', items: [task()], unreadable: [] },
    )
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0].category, 'cloud')
    assert.match(warnings[0].message, /last run failed/)

    // cr3 INVENTED-STATE-H1: an unlistable store is a FAILED read, never "no
    // warnings" — the dashboard's readDashboardSection marks the section
    // unavailable on the throw. A unit directory that cannot be listed is the
    // same failure (here: not a directory); an ABSENT one is an empty store.
    await assert.rejects(
      collectTaskWarnings(CLOUD_UNIT_KIND, mock, '/dev/null', { code: 'unlistable', reason: 'could not be listed (ENOTDIR)' }),
      /could not be listed/,
    )
    assert.deepEqual(await collectTaskWarnings(CLOUD_UNIT_KIND, mock, '/nonexistent/anas-cr3/systemd', { code: 'ok', items: [], unreadable: [] }), [])
  })
})

describe('task units — the store plumbing that is prefix-only', () => {
  it('readUnitTexts / removeTaskUnits work off the cloud names', async () => {
    // The removal deletes the timer's Persistent stamp — the stamp dir MUST be
    // pointed at a scratch dir first, or the unlink reaches the real
    // /var/lib/systemd/timers (review D1: this test omitted the override).
    await withStampDir(async () => {
      const dir = await mkdtemp(join(tmpdir(), 'anas-task-units-'))
      try {
        const mock = new MockExecutor()
        mock.addFixture({ command: SYSTEMCTL, result: ok('') })
        await writeFile(join(dir, SERVICE), '[Unit]\nDescription=ANAS cloud sync task offsite\n')
        await writeFile(join(dir, TIMER), '[Timer]\nOnCalendar=Tue 02:00\n')
        await writeFile(join(dir, 'keep.txt'), 'x')

        const texts = await readUnitTexts(CLOUD_UNIT_KIND, dir, TASK)
        assert.match(texts.unit, /cloud sync task offsite/)
        assert.match(texts.timer, /OnCalendar=Tue 02:00/)
        assert.deepEqual(await readUnitTexts(CLOUD_UNIT_KIND, dir, 'absent'), { unit: '', timer: '' })
        // Backup's descriptor does not see the cloud store's files.
        assert.deepEqual(await readUnitTexts(BACKUP_UNIT_KIND, dir, TASK), { unit: '', timer: '' })

        await removeTaskUnits(CLOUD_UNIT_KIND, mock, dir, TASK)
        assert.deepEqual(await readdir(dir), ['keep.txt'])
        const cmds = mock.calls.map(c => c.args.join(' '))
        assert.ok(cmds.includes(`disable --now ${TIMER}`))
        assert.ok(cmds.includes('daemon-reload'))
      }
      finally {
        await rm(dir, { recursive: true, force: true })
      }
    })
  })

  // SCHEDULES-GT-17/18 (operator ruling 2026-09-25): the removal must take
  // systemd's own bookkeeping down with the units — the Persistent stamp (its
  // leftover makes a re-created task fire at once) and the failed-state ghost.
  it('removeTaskUnits deletes the stamp beside the units and issues reset-failed for both units', async () => {
    await withStampDir(async (stampDir) => {
      const dir = await mkdtemp(join(tmpdir(), 'anas-task-units-'))
      try {
        const mock = new MockExecutor()
        mock.addFixture({ command: SYSTEMCTL, result: ok('') })
        await writeFile(join(dir, SERVICE), '[Unit]\n')
        await writeFile(join(dir, TIMER), '[Timer]\n')
        await writeFile(join(stampDir, `stamp-${TIMER}`), '')
        // Another task's stamp — one removal must not reach past its own name.
        await writeFile(join(stampDir, 'stamp-anas-cloud-other.timer'), '')

        await removeTaskUnits(CLOUD_UNIT_KIND, mock, dir, TASK)

        assert.deepEqual(await readdir(stampDir), ['stamp-anas-cloud-other.timer'])
        assert.equal(taskStampPath(CLOUD_UNIT_KIND, TASK), `${stampDir}/stamp-${TIMER}`)
        const cmds = mock.calls.map(c => c.args.join(' '))
        // ONE unit per call (review R2): a not-loaded unit must not be able to
        // short-circuit the other's reset in one combined argv.
        assert.ok(cmds.includes(`reset-failed ${SERVICE}`))
        assert.ok(cmds.includes(`reset-failed ${TIMER}`))
        // No combined reset-failed: every reset call names exactly ONE unit.
        assert.ok(!mock.calls.some(c => c.args[0] === 'reset-failed' && c.args.length > 2))
        // The argv sequence, in order: disable, the two reset-failed (both
        // tolerated failures), then the reload.
        assert.deepEqual(
          mock.calls.filter(c => c.command === SYSTEMCTL).map(c => c.args[0]),
          ['disable', 'reset-failed', 'reset-failed', 'daemon-reload'],
        )
      }
      finally {
        await rm(dir, { recursive: true, force: true })
      }
    })
  })

  // Review D1: the removal's stamp unlink goes ONLY where the env points. A
  // file planted in a second dir — the shape the real /var/lib/systemd/timers
  // would take if the env were missing — must survive untouched.
  it('removeTaskUnits never touches a path outside the env-provided stamp dir', async () => {
    await withStampDir(async (stampDir) => {
      const dir = await mkdtemp(join(tmpdir(), 'anas-task-units-'))
      const elsewhere = await mkdtemp(join(tmpdir(), 'anas-elsewhere-stamps-'))
      try {
        const mock = new MockExecutor()
        mock.addFixture({ command: SYSTEMCTL, result: ok('') })
        await writeFile(join(dir, SERVICE), '[Unit]\n')
        await writeFile(join(dir, TIMER), '[Timer]\n')
        // The exact stamp name this removal WOULD delete, planted one dir over.
        const planted = join(elsewhere, `stamp-${TIMER}`)
        await writeFile(planted, '')

        await removeTaskUnits(CLOUD_UNIT_KIND, mock, dir, TASK)

        assert.equal(await readFile(planted, 'utf-8'), '', 'the planted file outside the env dir survives')
        assert.deepEqual(await readdir(stampDir), [], 'the env-provided dir takes the delete')
        assert.equal(process.env.ANAS_TIMERS_STAMP_DIR, stampDir, 'the env was restored to the scratch dir, not unset')
      }
      finally {
        await rm(dir, { recursive: true, force: true })
        await rm(elsewhere, { recursive: true, force: true })
      }
    })
  })

  it('removeTaskUnits tolerates nothing-to-remove: absent units, absent stamp, reset-failed nonzero', async () => {
    await withStampDir(async (stampDir) => {
      const dir = await mkdtemp(join(tmpdir(), 'anas-task-units-'))
      try {
        const mock = new MockExecutor()
        // disable/reset-failed exit nonzero (unit already gone / not failed);
        // daemon-reload must still run and the whole removal must not throw.
        mock.addFixture({
          command: SYSTEMCTL,
          args: ['disable', '--now', TIMER],
          result: { stdout: '', stderr: 'Failed to disable unit', exitCode: 1 },
        })
        mock.addFixture({
          command: SYSTEMCTL,
          args: ['reset-failed', SERVICE],
          result: { stdout: '', stderr: '', exitCode: 1 },
        })
        mock.addFixture({
          command: SYSTEMCTL,
          args: ['reset-failed', TIMER],
          result: { stdout: '', stderr: '', exitCode: 1 },
        })
        mock.addFixture({ command: SYSTEMCTL, args: ['daemon-reload'], result: ok('') })
        // cr3.backup L10: a failed disable is now followed by the timer's
        // state; systemd answers `inactive` (exit 0) for a unit that is gone.
        mock.addFixture({ command: SYSTEMCTL, args: ['show', '-p', 'ActiveState', '--value', TIMER], result: ok('inactive\n') })

        await removeTaskUnits(CLOUD_UNIT_KIND, mock, dir, TASK)
        assert.deepEqual(await readdir(dir), [])
        assert.deepEqual(await readdir(stampDir), [])
        assert.ok(mock.calls.some(c => c.args[0] === 'daemon-reload'))
      }
      finally {
        await rm(dir, { recursive: true, force: true })
      }
    })
  })

  it('validateSchedule asks systemd, and surfaces its stderr', async () => {
    const good = new MockExecutor()
    good.addFixture({ command: SYSTEMD_ANALYZE, args: ['calendar', 'Tue 02:00'], result: ok('Normalized form: Tue *-*-* 02:00:00\n') })
    assert.deepEqual(await validateSchedule(good, 'Tue 02:00'), { ok: true })

    const bad = new MockExecutor()
    bad.addFixture({
      command: SYSTEMD_ANALYZE,
      args: ['calendar', 'nope'],
      result: { stdout: '', stderr: 'Failed to parse calendar specification \'nope\'', exitCode: 1 },
    })
    assert.deepEqual(await validateSchedule(bad, 'nope'), {
      ok: false,
      error: 'Failed to parse calendar specification \'nope\'',
    })
  })

  it('effectiveSchedule: a cadence generates the expression, a raw schedule stands', () => {
    assert.equal(effectiveSchedule({ schedule: '*-*-* 02:00:00' }), '*-*-* 02:00:00')
    assert.equal(effectiveSchedule({ schedule: '*-*-* 02:00:00', cadence: BIWEEKLY }), 'Tue 02:00')
    // A biweekly cadence deliberately generates a WEEKLY expression — the parity
    // gate skips the off weeks, because OnCalendar cannot.
    assert.equal(
      effectiveSchedule({ schedule: 'x', cadence: { kind: 'weekly', days: ['Thu', 'Tue'], time: '02:00' } }),
      'Tue,Thu 02:00',
    )
    // `custom` generates nothing: the raw expression is the schedule.
    assert.equal(effectiveSchedule({ schedule: '*-*-* 03:00:00', cadence: { kind: 'custom', days: [] } }), '*-*-* 03:00:00')
  })
})

describe('task units — the boot sweep of orphan task stamps (SCHEDULES-GT-18)', () => {
  /**
   * The `startedAt` the sweep tests pass: the test stamps are written "now",
   * so the fake process start sits a minute AHEAD of them, making every
   * fixture stamp count as pre-boot (the real daemon's start is in the past,
   * and real orphan stamps are older still).
   */
  const startedAfterFixtures = (): number => Date.now() + 60_000

  /** A stamp dir + unit dir with the sweep's whole decision table laid out. */
  async function sweepFixture(): Promise<{ unitDir: string, stampDir: string }> {
    const unitDir = await mkdtemp(join(tmpdir(), 'anas-task-units-'))
    const stampDir = await mkdtemp(join(tmpdir(), 'anas-task-stamps-'))
    // A live task: both units exist → its stamp is the missed-run heal. KEPT.
    await writeFile(join(unitDir, 'anas-backup-live.service'), '[Unit]\n')
    await writeFile(join(unitDir, 'anas-backup-live.timer'), '[Timer]\n')
    // A half-removed remnant (service only): the .service is the store's own
    // existence test, so its task still exists — KEPT (review R3).
    await writeFile(join(unitDir, 'anas-backup-halftaken.service'), '[Unit]\n')
    // The other remnant shape: timer file only, NO .service → SWEPT (R3).
    await writeFile(join(unitDir, 'anas-backup-timeronly.timer'), '[Timer]\n')
    // Orphans of ours: no units → swept.
    await writeFile(join(stampDir, 'stamp-anas-cloud-orphan.timer'), '')
    await writeFile(join(stampDir, 'stamp-anas-backup-gone.timer'), '')
    await writeFile(join(stampDir, 'stamp-anas-backup-timeronly.timer'), '')
    // A stamp whose units still exist, either flavour. KEPT.
    await writeFile(join(stampDir, 'stamp-anas-backup-live.timer'), '')
    await writeFile(join(stampDir, 'stamp-anas-backup-halftaken.timer'), '')
    // Another store's stamp (the scrub pair is not a unit store passed here). KEPT.
    await writeFile(join(stampDir, 'stamp-anas-scrub.timer'), '')
    // Near-miss pins (review N1): one dash or one character off our prefix.
    // If the prefix match ever loses its trailing dash, these get swept and
    // this fixture fails — that is the point.
    await writeFile(join(stampDir, 'stamp-anas-backupX.timer'), '')
    await writeFile(join(stampDir, 'stamp-anas-backup.timer'), '')
    // Foreign stamps and noise. KEPT.
    await writeFile(join(stampDir, 'stamp-someone-elses.timer'), '')
    await writeFile(join(stampDir, 'stamp-ana-backupx.timer'), '')
    await writeFile(join(stampDir, 'unrelated.txt'), '')
    return { unitDir, stampDir }
  }

  it('sweeps exactly the stamps of OUR kinds whose .service unit is absent', async () => {
    const { unitDir, stampDir } = await sweepFixture()
    try {
      const swept = await sweepOrphanTaskStamps(
        [BACKUP_UNIT_KIND, CLOUD_UNIT_KIND],
        unitDir,
        stampDir,
        startedAfterFixtures(),
      )
      assert.deepEqual(
        swept.sort(),
        ['stamp-anas-backup-gone.timer', 'stamp-anas-backup-timeronly.timer', 'stamp-anas-cloud-orphan.timer'],
      )
      const left = await readdir(stampDir)
      assert.ok(left.includes('stamp-anas-backup-live.timer'), 'a live task\'s stamp stays')
      assert.ok(left.includes('stamp-anas-backup-halftaken.timer'), 'a service-only remnant\'s stamp stays')
      assert.ok(left.includes('stamp-anas-scrub.timer'), 'the scrub store\'s stamp is not a passed store\'s')
      assert.ok(left.includes('stamp-anas-backupX.timer'), 'a near-miss name (X, no dash) stays')
      assert.ok(left.includes('stamp-anas-backup.timer'), 'a near-miss name (no trailing dash) stays')
      assert.ok(left.includes('stamp-someone-elses.timer'), 'foreign stamps stay')
      assert.ok(left.includes('stamp-ana-backupx.timer'), 'a near-miss name that is not under a prefix stays')
      assert.ok(left.includes('unrelated.txt'))
    }
    finally {
      await rm(unitDir, { recursive: true, force: true })
      await rm(stampDir, { recursive: true, force: true })
    }
  })

  it('a kind added later is swept the day it is passed — the list comes from the descriptors', async () => {
    const { unitDir, stampDir } = await sweepFixture()
    try {
      // Backup alone: the cloud orphan is not this call's business.
      const swept = await sweepOrphanTaskStamps([BACKUP_UNIT_KIND], unitDir, stampDir, startedAfterFixtures())
      assert.deepEqual(swept.sort(), ['stamp-anas-backup-gone.timer', 'stamp-anas-backup-timeronly.timer'])
      assert.ok((await readdir(stampDir)).includes('stamp-anas-cloud-orphan.timer'))
    }
    finally {
      await rm(unitDir, { recursive: true, force: true })
      await rm(stampDir, { recursive: true, force: true })
    }
  })

  // Review D2: the replication and snapshot-schedule stores have no task-kind
  // descriptor — the sweep takes their bare prefix constants and cleans their
  // orphans the same way.
  it('bare prefix sources sweep the replication and snapshot stores\' orphans too', async () => {
    const unitDir = await mkdtemp(join(tmpdir(), 'anas-task-units-'))
    const stampDir = await mkdtemp(join(tmpdir(), 'anas-task-stamps-'))
    try {
      // A live replication task: its .service lists → its stamp stays.
      await writeFile(join(unitDir, 'anas-repl-live.service'), '[Unit]\n')
      await writeFile(join(stampDir, 'stamp-anas-repl-gone.timer'), '')
      await writeFile(join(stampDir, 'stamp-anas-snap-gone.timer'), '')
      await writeFile(join(stampDir, 'stamp-anas-repl-live.timer'), '')

      const swept = await sweepOrphanTaskStamps(
        [{ prefix: 'anas-repl-' }, { prefix: 'anas-snap-' }],
        unitDir,
        stampDir,
        startedAfterFixtures(),
      )
      assert.deepEqual(swept.sort(), ['stamp-anas-repl-gone.timer', 'stamp-anas-snap-gone.timer'])
      assert.ok((await readdir(stampDir)).includes('stamp-anas-repl-live.timer'))
    }
    finally {
      await rm(unitDir, { recursive: true, force: true })
      await rm(stampDir, { recursive: true, force: true })
    }
  })

  // Review R1: the sweep reads the listing, then unlinks a beat later. A task
  // created inside that window writes its stamp at `enable --now` — deleting
  // it would hand a fresh task the immediate-fire the removal exists to
  // prevent. So a stamp at or after the process start is never ours.
  it('a stamp fresher than the process start is skipped, never swept', async () => {
    const unitDir = await mkdtemp(join(tmpdir(), 'anas-task-units-'))
    const stampDir = await mkdtemp(join(tmpdir(), 'anas-task-stamps-'))
    try {
      const fresh = join(stampDir, 'stamp-anas-cloud-inflight.timer')
      await writeFile(fresh, '')
      const { mtimeMs } = await stat(fresh)
      const swept = await sweepOrphanTaskStamps([CLOUD_UNIT_KIND], unitDir, stampDir, mtimeMs)
      assert.deepEqual(swept, [])
      assert.equal(await readFile(fresh, 'utf-8'), '', 'the fresh stamp survives')
    }
    finally {
      await rm(unitDir, { recursive: true, force: true })
      await rm(stampDir, { recursive: true, force: true })
    }
  })

  it('a missing stamp dir is quiet; an unreadable one throws (the boot caller logs and starts anyway)', async () => {
    const unitDir = await mkdtemp(join(tmpdir(), 'anas-task-units-'))
    try {
      assert.deepEqual(await sweepOrphanTaskStamps([CLOUD_UNIT_KIND], unitDir, join(unitDir, 'no-such-dir')), [])
      // Not a directory at all: readdir fails with ENOTDIR, which is NOT the
      // quiet case — the sweep must surface it for the boot caller to log.
      const notADir = join(unitDir, 'plain-file')
      await writeFile(notADir, 'x')
      await assert.rejects(sweepOrphanTaskStamps([CLOUD_UNIT_KIND], unitDir, notADir))
    }
    finally {
      await rm(unitDir, { recursive: true, force: true })
    }
  })

  // Review N2: an unreadable UNIT dir must never read as an empty store —
  // that would declare every task gone and widen the delete.
  it('an unreadable unit dir throws rather than sweeping everything', async () => {
    const unitDir = await mkdtemp(join(tmpdir(), 'anas-task-units-'))
    const stampDir = await mkdtemp(join(tmpdir(), 'anas-task-stamps-'))
    try {
      await writeFile(join(stampDir, 'stamp-anas-cloud-orphan.timer'), '')
      const notADir = join(unitDir, 'plain-file')
      await writeFile(notADir, 'x')
      await assert.rejects(sweepOrphanTaskStamps([CLOUD_UNIT_KIND], notADir, stampDir, startedAfterFixtures()))
      assert.ok((await readdir(stampDir)).includes('stamp-anas-cloud-orphan.timer'), 'nothing swept on the error path')
    }
    finally {
      await rm(unitDir, { recursive: true, force: true })
      await rm(stampDir, { recursive: true, force: true })
    }
  })
})

// ---------------------------------------------------------------------------
//  The point of the extraction: ONE implementation. Identical inputs through
//  both descriptors must differ ONLY where the descriptor says they differ —
//  the unit names the calls address, and the warning category/prose.
// ---------------------------------------------------------------------------
describe('task units — both descriptors, identical inputs, identical answers', () => {
  const PROPS = {
    ActiveState: 'inactive',
    Result: 'success',
    ExecMainStatus: '0',
    ExecMainExitTimestamp: 'Sun 2026-09-20 02:00:07 UTC',
    InactiveEnterTimestamp: '',
  }

  it('status derivation is the same answer off either prefix', async () => {
    const nextTs = String((Date.now() + 3_600_000) * 1000)
    const forKind = async (kind: TaskUnitKind): Promise<unknown> => {
      const mock = new MockExecutor()
      mock.addFixture({
        command: SYSTEMCTL,
        args: ['show', serviceUnitName(kind, TASK), '-p', SHOW_STATUS_PROPS],
        result: ok(showBlob(PROPS)),
      })
      mock.addFixture({
        command: SYSTEMCTL,
        args: ['show', timerUnitName(kind, TASK), '-p', TIMER_STATUS_PROPS],
        result: ok(`NextElapseUSecRealtime=${nextTs}\n`),
      })
      return deriveTaskStatus(kind, NO_DIR, mock, task(), Date.UTC(2026, 8, 22, 2, 0, 0))
    }
    assert.deepEqual(await forKind(CLOUD_UNIT_KIND), await forKind(BACKUP_UNIT_KIND))
  })

  it('the gate decides the same way off either prefix — only the NOUN differs', async () => {
    // The gate's `now` is a fixed UTC instant, not a local-time `new Date(...)`,
    // and the expected "N.N days ago" is derived from the same fixed values —
    // a local-time construction made the sentence depend on the runner's
    // timezone (CI run 36285643453: 7.2 days on a UTC-5 box, 7.0 on UTC).
    const nowMs = Date.UTC(2026, 8, 22, 2, 0, 0)
    const lastMs = Date.parse('2026-09-15T02:00:07Z')
    const days = ((nowMs - lastMs) / 3_600_000 / 24).toFixed(1)
    const forKind = async (kind: TaskUnitKind) => {
      // An OFF week (39, odd), so the decision pays for the journal read too.
      const mock = triggerFixtures(
        journalMock(successJournal('2026-09-15T02:00:07+0000', [], kind), kind),
        'Tue 2026-09-22 02:00:00 UTC',
        kind,
      )
      return gateRun(kind, NO_DIR, mock, task({ cadence: BIWEEKLY }), new Date(nowMs))
    }
    const cloud = await forKind(CLOUD_UNIT_KIND)
    const backup = await forKind(BACKUP_UNIT_KIND)
    assert.deepEqual(
      { run: cloud.run, reason: cloud.reason },
      { run: backup.run, reason: backup.reason },
      'the decision itself is one implementation',
    )
    // The detail is the same sentence with the kind's own word in it — a cloud
    // sync's skip must never journal "backup" (rclone.2), and backup's string
    // must not change because cloud exists.
    assert.equal(
      backup.detail,
      `ISO week 39 is odd, this task runs even weeks — skipped (off week); last successful backup ${days} days ago`,
    )
    assert.equal(cloud.detail, backup.detail.replace('successful backup', 'successful cloud sync'))
  })

  it('supervision reports the same run off either prefix', async () => {
    const forKind = async (kind: TaskUnitKind): Promise<unknown> => {
      const service = serviceUnitName(kind, TASK)
      const mock = new MockExecutor()
      mock.addFixture({
        command: SYSTEMCTL,
        args: ['show', service, '-p', SHOW_RUN_PROPS],
        results: [
          ok(showBlob({ ActiveState: 'inactive', Result: 'success', InvocationID: 'OLD' })),
          ok(showBlob({ ActiveState: 'activating', Result: 'success', InvocationID: 'NEW' })),
          ok(showBlob({ ActiveState: 'inactive', Result: 'success', ExecMainStatus: '0', InvocationID: 'NEW' })),
        ],
      })
      mock.addFixture({ command: SYSTEMCTL, args: ['start', '--no-block', service], result: ok('') })
      mock.addFixture({
        command: JOURNALCTL,
        args: ['-u', service, '-n', '200', '-o', 'short-iso', '--no-pager'],
        result: ok(`2026-09-20T02:00:07+0000 anas-pve ${kind.prefix}${TASK}[999]: {"task":"${TASK}","result":{"status":"success","bytes":4096}}`),
      })
      return superviseTaskRun(kind, NO_DIR, mock, TASK, FAST)
    }
    assert.deepEqual(await forKind(CLOUD_UNIT_KIND), await forKind(BACKUP_UNIT_KIND))
  })

  it('warnings differ ONLY in category and the view they name', () => {
    const inputs = [{ name: 'x', enabled: true, lastRunResult: 'failure' as const, overdue: false }]
    const cloud = buildTaskWarnings(CLOUD_UNIT_KIND, inputs)
    const backup = buildTaskWarnings(BACKUP_UNIT_KIND, inputs)
    assert.equal(cloud.length, backup.length)
    assert.equal(cloud[0].level, backup[0].level)
    assert.equal(cloud[0].ref, backup[0].ref)
    assert.equal(cloud[0].category, 'cloud')
    assert.equal(backup[0].category, 'backup')
    assert.equal(backup[0].message, 'Backup task \'x\' last run failed — check the Backup view')
    assert.equal(cloud[0].message, 'Cloud sync task \'x\' last run failed — check the Cloud Sync view')
  })

  it('the pure helpers take no descriptor at all — one answer for every kind', () => {
    const props = { ActiveState: 'inactive', Result: 'success', ExecMainStatus: '0' }
    assert.equal(deriveTaskRunResult(props), 'success')
    assert.equal(isRunActive(props), false)
    assert.equal(runFailed(props), false)
    assert.equal(classifyTrigger({}, {}), 'manual')
    assert.equal(messageFromJournalLine('a b c[1]: msg'), 'msg')
  })
})
