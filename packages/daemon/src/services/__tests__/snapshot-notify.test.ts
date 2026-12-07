import type { SnapshotSchedule as SnapshotScheduleT } from '@anas/shared'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { SnapshotSchedule } from '@anas/shared'
import { MockExecutor } from '../../executor/mock.js'
import { ANAS_SNAPSHOT_NOTIFY_TEMPLATE } from '../pve-notify.js'
import {
  buildSnapshotNotifyBody,
  notifyScheduleRun,
  pruneSummaryLine,
  retentionKeepsLine,
  snapshotNotifyOutcome,
  snapshotNotifyTitle,
  snapshotTargetLine,
} from '../snapshot-notify.js'
import { notifySeverity, shouldNotify } from '../unattended-notify.js'

/**
 * Snapshot schedule run notifications (story 9.4, extended to FULL backup parity
 * 2026-08-19) — the per-schedule mode gate, the four-outcome mapping, and the
 * body an operator reads instead of the run.
 */

const PERL = '/usr/bin/perl'
/** Every notification string we build must survive the PVE→delivery pipeline. */
const ASCII_ONLY = /^[\x20-\x7E\n]*$/

function makeSchedule(over: Partial<SnapshotScheduleT> = {}): SnapshotScheduleT {
  return SnapshotSchedule.parse({
    id: 'nightly-media',
    name: 'Nightly media',
    target: { kind: 'zfs', dataset: 'testpool/media' },
    cadence: 'daily',
    retention: { daily: 7, weekly: 4 },
    recursive: false,
    enabled: true,
    ...over,
  })
}

const CLEAN_RUN = {
  schedule: 'nightly-media',
  taken: 'anas-daily-2026-08-19T020000Z',
  pruned: ['anas-daily-2026-08-12T020000Z'],
  skippedHeld: [],
}
const HELD_RUN = { ...CLEAN_RUN, skippedHeld: ['anas-daily-2026-08-11T020000Z'] }

describe('snapshot schedule notifications — the mode gate (9.4)', () => {
  it('the full matrix: both modes x all four outcomes', () => {
    // `always` mails every real run; `on-failure` only what went wrong; a skip
    // (no unattended family produces one today) is silent in both.
    assert.equal(shouldNotify('always', 'success'), true)
    assert.equal(shouldNotify('always', 'warning'), true)
    assert.equal(shouldNotify('always', 'failure'), true)
    assert.equal(shouldNotify('always', 'skip'), false)
    assert.equal(shouldNotify('on-failure', 'success'), false)
    assert.equal(shouldNotify('on-failure', 'warning'), true)
    assert.equal(shouldNotify('on-failure', 'failure'), true)
    assert.equal(shouldNotify('on-failure', 'skip'), false)
  })

  it('the default mode is the QUIET one — a schedule can fire every 15 minutes', () => {
    assert.equal(makeSchedule().notify, 'on-failure')
  })

  it('a schedule stored before the field existed reads back as on-failure', () => {
    // Version skew: 518a0e3 shipped no `notify` at all, so every unit written
    // then must keep exactly the failure-only behaviour it had.
    const parsed = SnapshotSchedule.parse({
      id: 'legacy',
      name: 'Legacy',
      target: { kind: 'zfs', dataset: 'testpool/old' },
      cadence: 'hourly',
      retention: { hourly: 24 },
      enabled: true,
    })
    assert.equal(parsed.notify, 'on-failure')
  })

  it('outcome: error = failure, held-and-unprunable = warning, clean = success', () => {
    const schedule = makeSchedule()
    assert.equal(snapshotNotifyOutcome({ schedule, error: 'cannot create snapshot' }), 'failure')
    assert.equal(snapshotNotifyOutcome({ schedule, result: HELD_RUN }), 'warning')
    assert.equal(snapshotNotifyOutcome({ schedule, result: CLEAN_RUN }), 'success')
  })

  it('severity is the routing signal PVE matches on', () => {
    assert.equal(notifySeverity('failure'), 'error')
    assert.equal(notifySeverity('warning'), 'warning')
    assert.equal(notifySeverity('success'), 'info')
  })

  it('the title names the schedule and the verdict (the subject template renders it)', () => {
    const s = makeSchedule()
    assert.equal(snapshotNotifyTitle(s, 'failure'), 'snapshot schedule \'Nightly media\' FAILED')
    assert.equal(snapshotNotifyTitle(s, 'warning'), 'snapshot schedule \'Nightly media\' completed with warnings')
    assert.equal(snapshotNotifyTitle(s, 'success'), 'snapshot schedule \'Nightly media\' succeeded')
  })

  it('the target line spells out either backend, never truncated', () => {
    assert.equal(snapshotTargetLine({ kind: 'zfs', dataset: 'testpool/media' }), 'ZFS dataset testpool/media')
    assert.equal(snapshotTargetLine({ kind: 'ahr', pool: 'bay1' }), 'AHR pool bay1')
  })

  it('cr5.rt: the retention line says what the schedule keeps of what it takes, and warns when that is only the newest', () => {
    // A daily schedule keeps its dailies; the 4 weekly keep none of them, so they are not listed.
    assert.equal(retentionKeepsLine(makeSchedule({ cadence: 'daily', retention: { daily: 7, weekly: 4 } })), 'the 7 newest daily snapshots')
    // The finding's shape: a weekly schedule on the old "36h / 30d / 12m".
    const line = retentionKeepsLine(makeSchedule({ cadence: 'weekly', retention: { hourly: 36, daily: 30, monthly: 12 } }))
    assert.equal(line, 'ANAS keeps only the newest snapshot this schedule takes: its retention keeps 0 weekly snapshots. '
    + 'Edit the schedule and set "keep weekly" to how many to keep, or pick a retention preset.')
    assert.match(line, ASCII_ONLY)
    // Fold 1: a Hybrid RAID schedule stored with another bucket says what that count prunes.
    const ahr = retentionKeepsLine(makeSchedule({ target: { kind: 'ahr', pool: 'vault' }, retention: { daily: 30, hourly: 36 } }))
    assert.equal(ahr, 'the 30 newest daily snapshots on this Hybrid RAID pool, across all schedules. ANAS prunes every hourly snapshot on this Hybrid RAID pool to this schedule\'s "keep hourly" count (36). '
    + 'Edit the schedule and pick a retention preset, or set only its "keep daily" and clear every other count.')
    assert.match(ahr, ASCII_ONLY)
  })

  it('cr5.rt wording: a count of 1 reads in the singular, on ZFS and on a Hybrid RAID pool', () => {
    assert.equal(retentionKeepsLine(makeSchedule({ cadence: 'hourly', retention: { hourly: 1 } })), 'the newest hourly snapshot')
    assert.equal(
      retentionKeepsLine(makeSchedule({ target: { kind: 'ahr', pool: 'vault' }, cadence: 'hourly', retention: { hourly: 1 } })),
      'the newest hourly snapshot on this Hybrid RAID pool, across all schedules',
    )
    // Two keeps the plural with the number.
    assert.equal(retentionKeepsLine(makeSchedule({ cadence: 'hourly', retention: { hourly: 2 } })), 'the 2 newest hourly snapshots')
  })

  it('fold 2: a Hybrid RAID schedule\'s line is pool-wide and carries the row\'s sibling notice', () => {
    const vault = { target: { kind: 'ahr' as const, pool: 'vault' } }
    const h = makeSchedule({ ...vault, id: 'h', name: 'Hourly 48', cadence: 'hourly', retention: { hourly: 48 }, notify: 'always' })
    const h2 = makeSchedule({ ...vault, id: 'h2', name: 'Hourly 2', cadence: 'hourly', retention: { hourly: 2 } })
    const siblings = { schedules: [h, h2], complete: true }
    const line = retentionKeepsLine(h, siblings)
    assert.ok(line.startsWith('the 48 newest hourly snapshots on this Hybrid RAID pool, across all schedules. Schedule \'Hourly 2\' also takes hourly snapshots'), line)
    assert.match(line, /so each run of 'Hourly 2' leaves at most 2\./)
    assert.match(line, ASCII_ONLY)
  })

  it('the prune summary counts what happened, and names held snapshots as kept', () => {
    assert.equal(pruneSummaryLine(CLEAN_RUN), '1 destroyed')
    assert.equal(pruneSummaryLine(HELD_RUN), '1 destroyed, 1 held (kept despite policy)')
  })
})

describe('snapshot schedule notifications — the body (9.4)', () => {
  it('a failure body carries the schedule, the target, the cadence and the error verbatim', () => {
    const body = buildSnapshotNotifyBody({
      schedule: makeSchedule(),
      error: 'cannot create snapshot \'testpool/media@anas-daily\': out of space',
      elapsedMs: 95_000,
    })
    assert.match(body, /Schedule:\s+Nightly media \(nightly-media\)/)
    assert.match(body, /Target:\s+ZFS dataset testpool\/media/)
    assert.match(body, /Result:\s+FAILED/)
    assert.match(body, /Duration:\s+1m 35s \(job elapsed\)/)
    assert.match(body, /Cadence:\s+daily/)
    assert.match(body, /Retention:\s+the 7 newest daily snapshots/)
    assert.ok(body.includes('cannot create snapshot \'testpool/media@anas-daily\': out of space'))
  })

  it('an AHR schedule\'s body names the pool, and a disabled/recursive schedule says so', () => {
    const body = buildSnapshotNotifyBody({
      schedule: makeSchedule({ target: { kind: 'ahr', pool: 'bay1' }, recursive: true, enabled: false }),
      error: 'btrfs subvolume snapshot failed: Read-only file system',
    })
    assert.match(body, /Target:\s+AHR pool bay1/)
    assert.match(body, /Cadence:\s+daily, recursive \(schedule disabled\)/)
    assert.ok(body.includes('Read-only file system'))
  })

  it('a recursive prune reports per dataset (snapprune.1)', () => {
    const body = buildSnapshotNotifyBody({
      schedule: makeSchedule({ recursive: true, exclude: ['testpool/media/scratch'] }),
      result: {
        ...CLEAN_RUN,
        pruned: ['anas-daily-2026-08-12T020000Z', 'testpool/media/a@anas-daily-2026-08-12T020000Z'],
        datasets: [
          { dataset: 'testpool/media', scope: 'target', pruned: 1, held: 0 },
          { dataset: 'testpool/media/a', scope: 'sweep', pruned: 1, held: 1 },
          { dataset: 'testpool/media/b', scope: 'sweep', pruned: 0, held: 0 },
          { dataset: 'testpool/media/scratch', scope: 'excluded', pruned: 0, held: 0, note: '2 left: not taken by this schedule' },
        ],
      },
      elapsedMs: 1000,
    })
    assert.match(body, /Per dataset:\n {2}testpool\/media \(target\): 1 destroyed\n {2}testpool\/media\/a \(sweep\): 1 destroyed, 1 held\n {2}testpool\/media\/scratch \(excluded\): 0 destroyed, 2 left: not taken by this schedule/)
    assert.doesNotMatch(body, /testpool\/media\/b/)
    assert.match(body, ASCII_ONLY)
  })

  it('a LEAF recursive schedule (only the target in datasets) has no Per dataset section', () => {
    const body = buildSnapshotNotifyBody({
      schedule: makeSchedule({ recursive: true }),
      result: { ...CLEAN_RUN, datasets: [{ dataset: 'testpool/media', scope: 'target', pruned: 1, held: 0 }] },
    })
    assert.doesNotMatch(body, /Per dataset:/)
    assert.match(body, /Pruned:\s+1 destroyed/)
  })

  it('a first run that destroyed thousands names at most 20, counts the rest, and per dataset', () => {
    const names = Array.from({ length: 100 }, (_, i) => `testpool/media/a@anas-hourly-x${i}`)
    const body = buildSnapshotNotifyBody({
      schedule: makeSchedule({ recursive: true }),
      result: {
        ...CLEAN_RUN,
        pruned: names,
        prunedCount: 4321,
        datasets: [
          { dataset: 'testpool/media', scope: 'target', pruned: 21, held: 0 },
          { dataset: 'testpool/media/a', scope: 'sweep', pruned: 4300, held: 0 },
        ],
      },
    })
    assert.match(body, /Pruned:\s+4321 destroyed/)
    assert.match(body, /Per dataset:\n {2}testpool\/media \(target\): 21 destroyed\n {2}testpool\/media\/a \(sweep\): 4300 destroyed/)
    const destroyed = body.slice(body.indexOf('Destroyed:'))
    assert.equal((destroyed.match(/anas-hourly-x/g) ?? []).length, 20)
    assert.ok(destroyed.includes('  ... and 4301 more'))
    assert.match(body, ASCII_ONLY)
  })

  it('held names are capped at 20 in the body, the rest counted from heldCount', () => {
    const held = Array.from({ length: 50 }, (_, i) => `testpool/media/a@anas-hourly-h${i}`)
    const ctx = {
      schedule: makeSchedule({ recursive: true }),
      result: { ...CLEAN_RUN, skippedHeld: held, heldCount: 75 },
    }
    assert.equal(snapshotNotifyOutcome(ctx), 'warning')
    const body = buildSnapshotNotifyBody(ctx)
    assert.match(body, /Pruned:\s+1 destroyed, 75 held \(kept despite policy\)/)
    const section = body.slice(body.indexOf('Held (retained, never pruned):'))
    assert.equal((section.match(/anas-hourly-h/g) ?? []).length, 20)
    assert.ok(section.includes('  ... and 55 more'))
    assert.match(body, ASCII_ONLY)
  })

  it('a destroy refused on a swept or excluded dataset makes the run a warning (snapprune.1)', () => {
    const result = {
      ...CLEAN_RUN,
      datasets: [
        { dataset: 'testpool/media', scope: 'target' as const, pruned: 1, held: 0 },
        { dataset: 'testpool/media/a', scope: 'sweep' as const, pruned: 0, held: 0, refused: 1, note: '1 left: destroy refused: cannot destroy' },
      ],
    }
    assert.equal(snapshotNotifyOutcome({ schedule: makeSchedule({ recursive: true }), result }), 'warning')
    const body = buildSnapshotNotifyBody({ schedule: makeSchedule({ recursive: true }), result })
    assert.match(body, /Result:\s+completed with warnings/)
    assert.match(body, /testpool\/media\/a \(sweep\): 0 destroyed, 1 left: destroy refused/)
  })

  it('a recursive schedule with excludes counts and names them (snapx.1)', () => {
    const body = buildSnapshotNotifyBody({
      schedule: makeSchedule({ recursive: true, exclude: ['testpool/media/scratch', 'testpool/media/vm-100-disk-0'] }),
      result: CLEAN_RUN,
      elapsedMs: 1000,
    })
    assert.match(body, /Cadence:\s+daily, recursive, 2 excluded/)
    assert.match(body, /Excluded:\s+testpool\/media\/scratch, testpool\/media\/vm-100-disk-0/)
    assert.match(body, ASCII_ONLY)
  })

  it('a SUCCESS body is a full receipt: snapshot taken, what prune did, duration', () => {
    const body = buildSnapshotNotifyBody({
      schedule: makeSchedule(),
      result: CLEAN_RUN,
      elapsedMs: 4_000,
    })
    assert.match(body, /Result:\s+success/)
    assert.match(body, /Snapshot:\s+anas-daily-2026-08-19T020000Z/)
    assert.match(body, /Duration:\s+4s \(job elapsed\)/)
    assert.match(body, /Pruned:\s+1 destroyed/)
    assert.ok(body.includes('anas-daily-2026-08-12T020000Z'), 'the destroyed snapshot is named')
    assert.ok(!body.includes('Error:'), 'a success body names no error')
    assert.ok(!body.includes('Held'), 'nothing was held, so nothing is said about holds')
  })

  it('a WARNING body says so and lists the held snapshots retention could not prune', () => {
    const body = buildSnapshotNotifyBody({ schedule: makeSchedule(), result: HELD_RUN })
    assert.match(body, /Result:\s+completed with warnings/)
    assert.match(body, /Pruned:\s+1 destroyed, 1 held \(kept despite policy\)/)
    assert.ok(body.includes('Held (retained, never pruned):'))
    assert.ok(body.includes('anas-daily-2026-08-11T020000Z'))
  })

  it('the body ends on the facts — no closing pointer to the UI', () => {
    const body = buildSnapshotNotifyBody({ schedule: makeSchedule(), result: CLEAN_RUN })
    assert.ok(!body.includes('Snapshots view'), 'no editorial closing line')
    assert.match(body.trimEnd(), /Retention:\s+the 7 newest daily snapshots$/)
  })

  it('every body is pure ASCII — the delivery pipeline mangles anything else', () => {
    for (const ctx of [
      { schedule: makeSchedule(), result: CLEAN_RUN, elapsedMs: 1_000 },
      { schedule: makeSchedule(), result: HELD_RUN },
      { schedule: makeSchedule({ target: { kind: 'ahr' as const, pool: 'bay1' }, enabled: false }), error: 'boom' },
    ]) {
      assert.match(buildSnapshotNotifyBody(ctx), ASCII_ONLY)
      assert.match(snapshotNotifyTitle(ctx.schedule, snapshotNotifyOutcome(ctx)), ASCII_ONLY)
    }
  })
})

describe('snapshot schedule notifications — emission (9.4)', () => {
  function mockPerl(exitCode = 0): MockExecutor {
    const executor = new MockExecutor()
    executor.addFixture({ command: PERL, result: { stdout: '', stderr: exitCode ? 'no target' : '', exitCode } })
    return executor
  }

  it('a failed run emits `error` through the anas-snapshot template, in BOTH modes', async () => {
    for (const notify of ['on-failure', 'always'] as const) {
      const executor = mockPerl()
      await notifyScheduleRun(executor, { schedule: makeSchedule({ notify }), error: 'out of space' })
      assert.equal(executor.calls.length, 1)
      const call = executor.calls[0]
      assert.equal(call.command, PERL)
      assert.ok(call.args[1].includes(ANAS_SNAPSHOT_NOTIFY_TEMPLATE))
      assert.equal(call.args[2], 'error')
      assert.equal(call.args[3], 'snapshot schedule \'Nightly media\' FAILED')
      assert.ok(call.args[4].includes('out of space'))
    }
  })

  it('an `always` schedule mails a good fire as `info`', async () => {
    const executor = mockPerl()
    await notifyScheduleRun(executor, { schedule: makeSchedule({ notify: 'always' }), result: CLEAN_RUN })
    assert.equal(executor.calls.length, 1)
    assert.equal(executor.calls[0].args[2], 'info')
    assert.equal(executor.calls[0].args[3], 'snapshot schedule \'Nightly media\' succeeded')
  })

  it('an `on-failure` schedule costs a good fire nothing at all — no exec', async () => {
    const executor = mockPerl()
    await notifyScheduleRun(executor, { schedule: makeSchedule({ notify: 'on-failure' }), result: CLEAN_RUN })
    assert.deepEqual(executor.calls, [])
  })

  it('a held-and-unprunable fire mails `warning` even on `on-failure`', async () => {
    const executor = mockPerl()
    await notifyScheduleRun(executor, { schedule: makeSchedule({ notify: 'on-failure' }), result: HELD_RUN })
    assert.equal(executor.calls.length, 1)
    assert.equal(executor.calls[0].args[2], 'warning')
    assert.equal(executor.calls[0].args[3], 'snapshot schedule \'Nightly media\' completed with warnings')
  })

  it('fold 2: a Hybrid RAID mail carries the sibling notice; the schedule list is read only when a mail goes out', async () => {
    const vault = { target: { kind: 'ahr' as const, pool: 'vault' } }
    const h = makeSchedule({ ...vault, id: 'h', name: 'Hourly 48', cadence: 'hourly', retention: { hourly: 48 }, notify: 'always' })
    const h2 = makeSchedule({ ...vault, id: 'h2', name: 'Hourly 2', cadence: 'hourly', retention: { hourly: 2 } })
    let reads = 0
    const readSiblings = async () => {
      reads++
      return { schedules: [h, h2], complete: true }
    }
    await notifyScheduleRun(mockPerl(), { schedule: { ...h, notify: 'on-failure' }, result: CLEAN_RUN, readSiblings })
    assert.equal(reads, 0, 'a fire that mails nothing reads nothing')
    const executor = mockPerl()
    await notifyScheduleRun(executor, { schedule: h, result: CLEAN_RUN, readSiblings })
    assert.equal(reads, 1)
    assert.ok(executor.calls[0].args[4].includes('so each run of \'Hourly 2\' leaves at most 2.'), executor.calls[0].args[4])
  })

  it('a delivery failure is swallowed — best-effort by contract', async () => {
    const executor = mockPerl(255)
    await assert.doesNotReject(notifyScheduleRun(executor, { schedule: makeSchedule(), error: 'boom' }))
  })
})

describe('snapshot schedule notifications — 0.4.2 test-review fixes', () => {
  // C4: the "schedule list unreadable" fail-safe left swept children unpruned
  // that run; a quiet success would hide it until they piled up.
  it('the schedule-list fail-safe engaged makes the run a warning — mailed even on `on-failure`', async () => {
    const result = {
      ...CLEAN_RUN,
      datasets: [
        { dataset: 'testpool/media', scope: 'target' as const, pruned: 1, held: 0 },
        { dataset: 'testpool/media/a', scope: 'sweep' as const, pruned: 0, held: 0, note: '3 left: schedule list unreadable' },
      ],
    }
    const schedule = makeSchedule({ recursive: true, notify: 'on-failure' })
    assert.equal(snapshotNotifyOutcome({ schedule, result }), 'warning')
    assert.match(buildSnapshotNotifyBody({ schedule, result }), /Result:\s+completed with warnings/)
    const executor = new MockExecutor()
    executor.addFixture({ command: PERL, result: { stdout: '', stderr: '', exitCode: 0 } })
    await notifyScheduleRun(executor, { schedule, result })
    assert.equal(executor.calls.length, 1)
    assert.equal(executor.calls[0].args[2], 'warning')
    // An excluded dataset carrying the note is the same fail-safe.
    const excluded = { ...CLEAN_RUN, datasets: [{ dataset: 'testpool/media/b', scope: 'excluded' as const, pruned: 0, held: 0, note: '2 left: schedule list unreadable' }] }
    assert.equal(snapshotNotifyOutcome({ schedule, result: excluded }), 'warning')
    // Other notes (left to a covering schedule, not taken by this one) stay quiet.
    const covered = { ...CLEAN_RUN, datasets: [{ dataset: 'testpool/media/b', scope: 'excluded' as const, pruned: 0, held: 0, note: '2 left to schedule \'daily-b\'' }] }
    assert.equal(snapshotNotifyOutcome({ schedule, result: covered }), 'success')
  })

  // C2: the "Per dataset:" section is capped too.
  it('a 2000-dataset run: at most 100 per-dataset lines plus a count, body under 100 KiB', () => {
    const datasets = Array.from({ length: 2000 }, (_, i) => ({
      dataset: `testpool/media/child-dataset-with-a-long-name-${String(i).padStart(4, '0')}`,
      scope: (i === 0 ? 'target' : 'sweep') as 'target' | 'sweep',
      pruned: 99,
      held: 0,
    }))
    const result = { ...CLEAN_RUN, pruned: CLEAN_RUN.pruned, prunedCount: 2000 * 99, datasets }
    const body = buildSnapshotNotifyBody({ schedule: makeSchedule({ recursive: true }), result })
    const section = body.split('Per dataset:\n')[1].split('\n\n')[0].split('\n')
    assert.equal(section.length, 101)
    assert.equal(section.at(-1), '  ... and 1900 more datasets')
    assert.ok(Buffer.byteLength(body) < 100 * 1024, `${Buffer.byteLength(body)} bytes`)
  })
})
