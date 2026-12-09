import type { BackupTask } from '@anas/shared'
import type { CommandExecutor, ExecResult, ExecStreamResult, PipelineResult } from '../../executor/types.js'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { BACKUP_SKIP_EXIT_CODE, BackupTaskRequest } from '@anas/shared'
import { MockExecutor } from '../../executor/mock.js'
import {
  BACKUP_UNIT_KIND,
  backupTasks,
  DISABLED_HISTORY_NOTE,
  parseHelperResult,
  parseServiceUnit,
  parseSystemdTimestamp,
  renderServiceUnit,
  renderTimerUnit,
  runFailed,
  validateSchedule,
} from '../backup-units.js'
import {
  classifyTrigger,
  deriveTaskRunResult as deriveRunResult,
  deriveTriggerSource,
  effectiveSchedule,
  failureDetailFromJournal,
  readLastSuccessAt,
  timerUnitName,
} from '../task-units.js'
import { isRunActive, messageFromJournalLine } from '../unit-run-status.js'
import { withStampDir } from './stamp-dir.js'

const SYSTEMCTL = '/usr/bin/systemctl'
const SYSTEMD_ANALYZE = '/usr/bin/systemd-analyze'
const JOURNALCTL = '/usr/bin/journalctl'

/** The store for the stateless cases: no unit exists at this dir, so a journal read is unbounded (as before). */
const store = backupTasks('/nonexistent/anas-backup-units')

function makeTask(over: Partial<BackupTask> = {}): BackupTask {
  return {
    name: 'nightly-etc',
    repository: 'pbs-main',
    backupId: 'anas-pve',
    archives: [{ name: 'etc', path: '/etc', excludes: [] }],
    changeDetectionMode: 'default',
    notify: 'always',
    schedule: '*-*-* 02:00:00',
    enabled: true,
    limitNofile: 1024,
    ...over,
  }
}

describe('backup units — the systemd units ARE the store (Epic 16.3, NOTES §7)', () => {
  it('task ⇄ service unit round-trips through the X-ANAS-Task JSON', () => {
    for (const task of [
      makeTask(),
      makeTask({ name: 'metadata-run', namespace: 'anastest', changeDetectionMode: 'metadata', limitNofile: 4096, enabled: false }),
      makeTask({ archives: [
        { name: 'documents', path: '/root/anas-src/documents', excludes: ['*.tmp'] },
        { name: 'pictures', path: '/root/anas-src/pictures', excludes: [] },
      ] }),
      // Retention (16.11) rides the same X-ANAS-Task JSON — units ARE the store.
      makeTask({ name: 'kept', retention: { keepLast: 3, keepDaily: 7, keepWeekly: 4, keepMonthly: 6, keepYearly: 1 } }),
      makeTask({ name: 'kept-one', retention: { keepDaily: 14 } }),
      // Notification mode (16.12) rides the same JSON — units ARE the store.
      makeTask({ name: 'quiet', notify: 'on-failure' }),
      // Nested filesystems (backup2.2) ride the same JSON, in both set forms.
      makeTask({ name: 'nested-all', archives: [{ name: 'etc', path: '/etc', excludes: [], includeNested: 'all' }] }),
      makeTask({ name: 'nested-list', archives: [
        { name: 'etc', path: '/etc', excludes: [], includeNested: ['/etc/pve'] },
        { name: 'srv', path: '/srv', excludes: [] },
      ] }),
      // Block images (backup2.4) ride the same JSON, with and without the LUN
      // record, and mixed with a file archive in one task.
      makeTask({ name: 'img-zvol', archives: [
        { name: 'lun0', path: '/dev/zvol/tank/vol1', excludes: [], kind: 'img' },
      ] }),
      makeTask({ name: 'img-lun', archives: [
        { name: 'lun0', path: '/tank/images/lun.raw', excludes: [], kind: 'img', lun: { targetIqn: 'iqn.2026-08.anas:vmstore', index: 0 } },
      ] }),
      makeTask({ name: 'mixed', archives: [
        { name: 'etc', path: '/etc', excludes: ['*.tmp'] },
        { name: 'lun0', path: '/dev/zvol/tank/vol1', excludes: [], kind: 'img' },
      ] }),
      // Task kind (backup2.9): a block task stores `kind` + the fixed archive
      // name + the serial-derived id; a files task stores nothing at all
      // (absent derives as `files`).
      makeTask({ name: 'block-one', kind: 'block', backupId: 'lun-9bc6e907-6015-4267-be4f-5a0617cb3d71', archives: [
        { name: 'disk', path: '/dev/zvol/tank/vol1', excludes: [], kind: 'img', lun: { targetIqn: 'iqn.2026-08.anas:vmstore', index: 0 } },
      ] }),
      makeTask({ name: 'files-explicit', kind: 'files' }),
    ]) {
      assert.deepEqual(parseServiceUnit(renderServiceUnit(task)), task)
    }
  })

  it('a task-level kind round-trips additively, and ABSENT stays absent (backup2.9)', () => {
    // The untouched-edit rule, one more time: a unit written before this story
    // has no task `kind`, and an untouched edit must not invent one.
    const files = makeTask()
    const filesBack = parseServiceUnit(renderServiceUnit(files))
    assert.ok(filesBack)
    assert.equal(filesBack.kind, undefined)
    const block = makeTask({
      name: 'block-roundtrip',
      kind: 'block',
      backupId: 'lun-9bc6e907-6015-4267-be4f-5a0617cb3d71',
      archives: [
        { name: 'disk', path: '/dev/zvol/tank/vol1', excludes: [], kind: 'img', lun: { targetIqn: 'iqn.2026-08.anas:vmstore', index: 0 } },
      ],
    })
    const blockBack = parseServiceUnit(renderServiceUnit(block))
    assert.ok(blockBack)
    assert.equal(blockBack.kind, 'block')
    assert.match(renderServiceUnit(block), /"kind":"block"/)
  })

  it('an untouched edit of a pre-backup2.9 unit (no task kind) rewrites it BYTE-IDENTICALLY', () => {
    // The legacy shape includes a single-image task — a block task by today's
    // derivation, written before the field existed. No unit is rewritten until
    // it is edited, and an untouched edit never rewrites anything.
    const legacy = renderServiceUnit(makeTask({
      name: 'legacy-block',
      archives: [
        { name: 'lun0', path: '/dev/zvol/tank/vol1', excludes: [], kind: 'img', lun: { targetIqn: 'iqn.2026-08.anas:vmstore', index: 0 } },
      ],
    }))
    assert.ok(!legacy.includes('"kind":"block"'))
    const parsed = parseServiceUnit(legacy)
    assert.ok(parsed)
    assert.equal(parsed.kind, undefined)
    const resaved = BackupTaskRequest.parse(JSON.parse(JSON.stringify(parsed)))
    assert.equal(renderServiceUnit(resaved), legacy)
  })

  it('a BLOCK unit round-trips byte-identically, stored archive name verbatim', () => {
    // On an edit the stored archive names are KEPT, never re-derived: the
    // name is the change-detection key, and a re-derivation would silently
    // turn the next run into a full re-read of the whole image. The stored
    // shape is what the WRITE path produced — normalized through the request
    // schema, so `kind` sits in schema key order (after `archives`), not in
    // whatever order a test object happens to be written in.
    const stored = renderServiceUnit(BackupTaskRequest.parse(JSON.parse(JSON.stringify(makeTask({
      name: 'block-untouched',
      kind: 'block',
      backupId: 'lun-9bc6e907-6015-4267-be4f-5a0617cb3d71',
      archives: [
        { name: 'disk', path: '/dev/zvol/tank/vol1', excludes: [], kind: 'img', lun: { targetIqn: 'iqn.2026-08.anas:vmstore', index: 0 } },
      ],
    })))))
    const parsed = parseServiceUnit(stored)
    assert.ok(parsed)
    assert.equal(parsed.kind, 'block')
    const resaved = BackupTaskRequest.parse(JSON.parse(JSON.stringify(parsed)))
    assert.equal(renderServiceUnit(resaved), stored)
    assert.equal(resaved.archives[0].name, 'disk')
  })

  it('a null task kind normalizes to absent; an explicit `files` is kept (backup2.9)', () => {
    // `null` is a clear (absent = derived); `files` is KEPT — unlike `pxar` it
    // is not redundant with absent (a stored `files` on a mixed task is what
    // keeps it from reading as the legacy shape).
    const nulled = BackupTaskRequest.parse({ ...makeTask(), kind: null })
    assert.equal(nulled.kind, undefined)
    assert.ok(!renderServiceUnit(nulled).includes('"kind"'))
    const files = BackupTaskRequest.parse({ ...makeTask(), kind: 'files' })
    assert.equal(files.kind, 'files')
    assert.match(renderServiceUnit(files), /"kind":"files"/)
  })

  it('an archive with NO includeNested round-trips with no such key (backup2.2)', () => {
    // The untouched-edit rule: a task written before backup2.2 must rewrite
    // byte-for-byte. ABSENT means `none`, and absent is what stays on disk.
    const unit = renderServiceUnit(makeTask())
    assert.ok(!unit.includes('includeNested'), unit)
    assert.equal(parseServiceUnit(unit)!.archives[0].includeNested, undefined)
  })

  it('an untouched edit of a pre-backup2.2 unit rewrites it BYTE-IDENTICALLY', () => {
    // A verbatim pre-backup2.2 service unit: no `includeNested` anywhere.
    const legacy = renderServiceUnit(makeTask({
      name: 'legacy',
      archives: [
        { name: 'etc', path: '/etc', excludes: [] },
        { name: 'srv', path: '/srv', excludes: ['*.tmp'] },
      ],
    }))
    const parsed = parseServiceUnit(legacy)
    assert.ok(parsed)
    // Parse → (the dialog opens, nothing is touched) → the request normalizer →
    // render. Not one byte moves.
    const resaved = BackupTaskRequest.parse(JSON.parse(JSON.stringify(parsed)))
    assert.equal(renderServiceUnit(resaved), legacy)
  })

  it('an explicit `none` / null / [] normalizes to ABSENT on the way in', () => {
    // "No nested filesystems" has exactly ONE spelling on disk, so a wizard that
    // sends the default cannot make an untouched save churn the unit.
    for (const value of ['none', null, []] as unknown[]) {
      const task = BackupTaskRequest.parse({
        ...makeTask(),
        archives: [{ name: 'etc', path: '/etc', excludes: [], includeNested: value }],
      })
      assert.equal(task.archives[0].includeNested, undefined, JSON.stringify(value))
      assert.ok(!renderServiceUnit(task).includes('includeNested'))
    }
    // A real choice survives the same normalizer untouched.
    const kept = BackupTaskRequest.parse({
      ...makeTask(),
      archives: [{ name: 'etc', path: '/etc', excludes: [], includeNested: ['/etc/pve'] }],
    })
    assert.deepEqual(kept.archives[0].includeNested, ['/etc/pve'])
  })

  it('an archive with NO kind round-trips with no such key (backup2.4)', () => {
    // The untouched-edit rule again: a task written before backup2.4 must
    // rewrite byte-for-byte. ABSENT means `pxar`, and absent is what stays.
    const unit = renderServiceUnit(makeTask())
    assert.ok(!unit.includes('"kind"'), unit)
    assert.ok(!unit.includes('"lun"'), unit)
    assert.equal(parseServiceUnit(unit)!.archives[0].kind, undefined)
  })

  it('an untouched edit of a pre-backup2.4 unit rewrites it BYTE-IDENTICALLY', () => {
    const legacy = renderServiceUnit(makeTask({
      name: 'legacy-kindless',
      archives: [
        { name: 'etc', path: '/etc', excludes: [] },
        { name: 'srv', path: '/srv', excludes: ['*.tmp'], includeNested: 'all' },
      ],
    }))
    const parsed = parseServiceUnit(legacy)
    assert.ok(parsed)
    const resaved = BackupTaskRequest.parse(JSON.parse(JSON.stringify(parsed)))
    assert.equal(renderServiceUnit(resaved), legacy)
  })

  it('an untouched edit of an IMG unit is byte-identical too, LUN record and all', () => {
    const stored = renderServiceUnit(makeTask({
      name: 'img-untouched',
      archives: [
        { name: 'lun0', path: '/dev/zvol/tank/vol1', excludes: [], kind: 'img', lun: { targetIqn: 'iqn.2026-08.anas:vmstore', index: 0 } },
      ],
    }))
    const parsed = parseServiceUnit(stored)
    assert.ok(parsed)
    const resaved = BackupTaskRequest.parse(JSON.parse(JSON.stringify(parsed)))
    assert.equal(renderServiceUnit(resaved), stored)
  })

  it('an explicit `pxar` / null kind normalizes to ABSENT, and drops a stray lun', () => {
    for (const value of ['pxar', null] as unknown[]) {
      const task = BackupTaskRequest.parse({
        ...makeTask(),
        archives: [{ name: 'etc', path: '/etc', excludes: [], kind: value }],
      })
      assert.equal(task.archives[0].kind, undefined, JSON.stringify(value))
      assert.ok(!renderServiceUnit(task).includes('"kind"'))
    }
    // A LUN record on a FILE archive is meaningless — it never reaches the unit.
    const dropped = BackupTaskRequest.parse({
      ...makeTask(),
      archives: [{ name: 'etc', path: '/etc', excludes: [], lun: { targetIqn: 'iqn.2026-08.anas:vmstore', index: 0 } }],
    })
    assert.equal(dropped.archives[0].lun, undefined)
    // A real choice survives the same normalizer untouched.
    const kept = BackupTaskRequest.parse({
      ...makeTask(),
      archives: [{ name: 'lun0', path: '/dev/zvol/tank/vol1', excludes: [], kind: 'img' }],
    })
    assert.equal(kept.archives[0].kind, 'img')
  })

  it('excludes and includeNested are REFUSED on an img archive (backup2.4)', () => {
    const withExcludes = BackupTaskRequest.safeParse({
      ...makeTask(),
      archives: [{ name: 'lun0', path: '/dev/zvol/tank/vol1', excludes: ['*.tmp'], kind: 'img' }],
    })
    assert.equal(withExcludes.success, false)
    assert.match(withExcludes.error!.issues[0]!.message, /exclude patterns do not apply to an image/)

    for (const choice of ['all', ['/dev/zvol/tank/vol1/x']] as unknown[]) {
      const withNested = BackupTaskRequest.safeParse({
        ...makeTask(),
        archives: [{ name: 'lun0', path: '/dev/zvol/tank/vol1', excludes: [], kind: 'img', includeNested: choice }],
      })
      assert.equal(withNested.success, false, JSON.stringify(choice))
      assert.match(
        withNested.error!.issues.map(i => i.message).join(' | '),
        /has no nested filesystems/,
      )
    }

    // An explicit `none` is NOT a refusal — it means exactly what absent means,
    // so the normalizer drops it and the archive is valid.
    const none = BackupTaskRequest.safeParse({
      ...makeTask(),
      archives: [{ name: 'lun0', path: '/dev/zvol/tank/vol1', excludes: [], kind: 'img', includeNested: 'none' }],
    })
    assert.equal(none.success, true)
  })

  it('an includeNested path OUTSIDE its archive is refused (--include-dev would be a lie)', () => {
    const bad = BackupTaskRequest.safeParse({
      ...makeTask(),
      archives: [{ name: 'etc', path: '/etc', excludes: [], includeNested: ['/srv/elsewhere'] }],
    })
    assert.equal(bad.success, false)
    assert.match(bad.error!.issues[0]!.message, /not under the archive path/)
  })

  it('a unit written before 16.12 (no `notify` key) reads back as `always`', () => {
    // A verbatim pre-16.12 service unit — the notify field simply is not there.
    const legacy = [
      '[Unit]',
      'Description=ANAS backup task nightly-etc',
      '# X-ANAS-Task={"name":"nightly-etc","repository":"pbs-main","backupId":"anas-pve",'
      + '"archives":[{"name":"etc","path":"/etc","excludes":[]}],"changeDetectionMode":"default",'
      + '"schedule":"*-*-* 02:00:00","enabled":true,"limitNofile":1024}',
      '',
    ].join('\n')
    const parsed = parseServiceUnit(legacy)
    assert.ok(parsed, 'a pre-16.12 unit still parses')
    assert.equal(parsed.notify, 'always')
    // And rewriting it stores the default explicitly (no second config source).
    assert.match(renderServiceUnit(parsed), /"notify":"always"/)
  })

  it('a task with NO retention round-trips with no retention key at all', () => {
    const unit = renderServiceUnit(makeTask())
    assert.ok(!unit.includes('retention'))
    assert.equal(parseServiceUnit(unit)!.retention, undefined)
  })

  it('service is a oneshot carrying LimitNOFILE + the backup-task ExecStart', () => {
    const unit = renderServiceUnit(makeTask({ limitNofile: 2048 }))
    assert.match(unit, /Type=oneshot/)
    assert.match(unit, /LimitNOFILE=2048/)
    // A deliberate skip must not read as a failed unit (16.10).
    assert.match(unit, new RegExp(`SuccessExitStatus=${BACKUP_SKIP_EXIT_CODE}`))
    assert.match(unit, /ExecStart=\/usr\/bin\/node \/opt\/anas\/packages\/daemon\/dist\/backup-task\.js --name nightly-etc/)
    assert.match(unit, /Description=ANAS backup task nightly-etc/)
  })

  it('timer renders OnCalendar + Persistent + timers.target', () => {
    const unit = renderTimerUnit(makeTask({ schedule: '*-*-* 02:00:00' }))
    assert.match(unit, /OnCalendar=\*-\*-\* 02:00:00/)
    assert.match(unit, /Persistent=true/)
    assert.match(unit, /WantedBy=timers\.target/)
  })

  it('parseServiceUnit returns null for a missing marker or invalid JSON', () => {
    assert.equal(parseServiceUnit('[Unit]\nDescription=x\n'), null)
    assert.equal(parseServiceUnit('# X-ANAS-Task={"name":"BAD NAME"}\n'), null)
  })

  it('a task with a CADENCE round-trips it too, and the timer gets the generated expression', () => {
    const biweekly = makeTask({
      name: 'pictures',
      schedule: 'Tue 02:00',
      cadence: { kind: 'biweekly', days: ['Tue'], time: '02:00', parity: 'odd' },
    })
    assert.deepEqual(parseServiceUnit(renderServiceUnit(biweekly)), biweekly)
    // The timer is WEEKLY on purpose — the parity gate skips the off weeks.
    assert.match(renderTimerUnit(biweekly), /OnCalendar=Tue 02:00/)
    assert.equal(effectiveSchedule(biweekly), 'Tue 02:00')

    const weekly = makeTask({ schedule: 'stale', cadence: { kind: 'weekly', days: ['Tue', 'Thu'], time: '02:00' } })
    // The cadence is authoritative: a hand-edited unit cannot make the timer lie.
    assert.equal(effectiveSchedule(weekly), 'Tue,Thu 02:00')
    assert.match(renderTimerUnit(weekly), /OnCalendar=Tue,Thu 02:00/)
  })

  it('a task with NO cadence keeps its raw expression verbatim (pre-16.10 tasks)', () => {
    const raw = makeTask({ schedule: '*-*-* 02:00:00' })
    assert.equal(effectiveSchedule(raw), '*-*-* 02:00:00')
    assert.match(renderTimerUnit(raw), /OnCalendar=\*-\*-\* 02:00:00/)
    assert.equal(parseServiceUnit(renderServiceUnit(raw))?.cadence, undefined)
  })

  it('validateSchedule → ok on exit 0, surfaces systemd stderr on failure', async () => {
    const ok = new MockExecutor()
    ok.addFixture({ command: SYSTEMD_ANALYZE, args: ['calendar', 'daily'], result: { stdout: 'Normalized form: *-*-* 00:00:00\n', stderr: '', exitCode: 0 } })
    assert.deepEqual(await validateSchedule(ok, 'daily'), { ok: true })

    const bad = new MockExecutor()
    bad.addFixture({ command: SYSTEMD_ANALYZE, args: ['calendar', 'nope'], result: { stdout: '', stderr: 'Failed to parse calendar specification', exitCode: 1 } })
    const r = await validateSchedule(bad, 'nope')
    assert.equal(r.ok, false)
    assert.match((r as { error: string }).error, /Failed to parse calendar/)
  })
})

describe('backup units — CRUD lifecycle (temp dir + mocked systemctl)', () => {
  let dir: string
  let mock: MockExecutor
  let units: ReturnType<typeof backupTasks>

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-backup-units-'))
    units = backupTasks(dir)
    mock = new MockExecutor()
    mock.addFixture({ command: SYSTEMCTL, result: { stdout: '', stderr: '', exitCode: 0 } })
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('writeTaskUnits writes both files, reloads, enables the timer', async () => {
    const task = makeTask({ enabled: true })
    await units.writeTaskUnits(mock, task)
    const files = (await readdir(dir)).sort()
    assert.deepEqual(files, [store.serviceUnitName(task.name), timerUnitName(BACKUP_UNIT_KIND, task.name)].sort())
    assert.deepEqual(parseServiceUnit(await readFile(join(dir, store.serviceUnitName(task.name)), 'utf-8')), task)
    const cmds = mock.calls.map(c => c.args.join(' '))
    assert.ok(cmds.includes('daemon-reload'))
    assert.ok(cmds.includes(`enable --now ${timerUnitName(BACKUP_UNIT_KIND, task.name)}`))
  })

  it('writeTaskUnits with enabled=false disables the timer', async () => {
    await units.writeTaskUnits(mock, makeTask({ enabled: false }))
    const cmds = mock.calls.map(c => c.args.join(' '))
    assert.ok(cmds.includes(`disable --now ${timerUnitName(BACKUP_UNIT_KIND, 'nightly-etc')}`))
    assert.ok(!cmds.some(c => c.startsWith('enable ')))
  })

  it('removeTaskUnits deletes both files, the stamp, disables the timer, resets failed, leaves others', async () => {
    // SCHEDULES-GT-17/18: the stamp and the failed-state ghost go with the
    // units, so a re-created task cannot inherit a stale last-trigger.
    await withStampDir(async (stampDir) => {
      await units.writeTaskUnits(mock, makeTask())
      await writeFile(join(stampDir, `stamp-${timerUnitName(BACKUP_UNIT_KIND, 'nightly-etc')}`), '')
      await writeFile(join(stampDir, 'stamp-anas-backup-untouched.timer'), '')
      await writeFile(join(dir, 'keep.txt'), 'x')
      await units.removeTaskUnits(mock, 'nightly-etc')
      assert.deepEqual(await readdir(dir), ['keep.txt'])
      assert.deepEqual(await readdir(stampDir), ['stamp-anas-backup-untouched.timer'])
      const cmds = mock.calls.map(c => c.args.join(' '))
      // ONE unit per reset-failed call (review R2) — service, then timer.
      assert.ok(cmds.includes(`reset-failed ${store.serviceUnitName('nightly-etc')}`))
      assert.ok(cmds.includes(`reset-failed ${timerUnitName(BACKUP_UNIT_KIND, 'nightly-etc')}`))
      assert.ok(cmds.includes(`disable --now ${timerUnitName(BACKUP_UNIT_KIND, 'nightly-etc')}`))
      assert.ok(cmds.includes('daemon-reload'))
    })
  })

  it('readAllTasks parses valid units and skips invalid ones (fail-open)', async () => {
    await units.writeTaskUnits(mock, makeTask({ name: 'one' }))
    await units.writeTaskUnits(mock, makeTask({ name: 'two' }))
    await writeFile(join(dir, store.serviceUnitName('broken')), '[Unit]\nDescription=broken\n')
    const names = (await units.readAllTasks()).map(t => t.name).sort()
    assert.deepEqual(names, ['one', 'two'])
  })

  // cr.51r (review possible 1): backup had NO writer-side refusal — the cr.51
  // review's probe called these renderers directly with a newline name and got
  // forged lines. The schemas fence the fields at the route; the unit file is a
  // boundary in its own right, so the writer asks again and writes NOTHING.
  it('cr.51r: an injected name throws from both renderers and NOTHING is written', async () => {
    const evil = makeTask({ name: 'x\n[Service]\nExecStartPre=/bin/touch /root/pwned' })
    assert.throws(() => renderServiceUnit(evil), /control characters/)
    assert.throws(() => renderTimerUnit(evil), /control characters/)
    await assert.rejects(() => units.writeTaskUnits(mock, evil), /control characters/)
    assert.deepEqual(await readdir(dir), [])
    // Not one systemctl call either — the refusal precedes every side effect.
    assert.deepEqual(mock.calls, [])
  })

  it('cr.51r: a raw schedule that fails the timer renderer leaves no service file', async () => {
    // The service renderer accepts this task (clean name, clean argv) — only
    // the raw OnCalendar expression is refused. Both units render before the
    // first write, so the pair is never half-written.
    const evil = makeTask({ schedule: 'daily\n[Install]\nWantedBy=multi-user.target' })
    assert.doesNotThrow(() => renderServiceUnit(evil))
    assert.throws(() => renderTimerUnit(evil), /control characters/)
    await assert.rejects(() => units.writeTaskUnits(mock, evil), /control characters/)
    assert.deepEqual(await readdir(dir), [])
    assert.deepEqual(mock.calls, [])
  })

  it('cr.51r: the --name ExecStart token is quoted (was unquoted before cr.51r)', () => {
    // A name with whitespace or a command separator survives as ONE argv
    // token; systemd's own syntax is doubled — and the slug names every real
    // task carries stay byte-identical (goldens above).
    assert.match(renderServiceUnit(makeTask({ name: 'nightly etc' })), /ExecStart=\/usr\/bin\/node \S+ --name "nightly etc"/)
    assert.match(renderServiceUnit(makeTask({ name: 'a;b' })), /--name "a;b"/)
    assert.match(renderServiceUnit(makeTask({ name: '100%' })), /--name 100%%/)
  })
})

describe('backup units — LOCAL-ONLY status derivation', () => {
  function statusMock(opts: { active?: string, result?: string, exitTs?: string, nextTs?: string }): MockExecutor {
    const mock = new MockExecutor()
    mock.addFixture({
      command: SYSTEMCTL,
      args: ['show', store.serviceUnitName('nightly-etc'), '-p', 'ActiveState,Result,ExecMainStatus,ExecMainExitTimestamp,InactiveEnterTimestamp'],
      result: { stdout: `ActiveState=${opts.active ?? 'inactive'}\nResult=${opts.result ?? 'success'}\nExecMainStatus=0\nExecMainExitTimestamp=${opts.exitTs ?? ''}\nInactiveEnterTimestamp=\n`, stderr: '', exitCode: 0 },
    })
    mock.addFixture({
      command: SYSTEMCTL,
      args: ['show', timerUnitName(BACKUP_UNIT_KIND, 'nightly-etc'), '-p', 'NextElapseUSecRealtime,LastTriggerUSec'],
      result: { stdout: `NextElapseUSecRealtime=${opts.nextTs ?? '0'}\n`, stderr: '', exitCode: 0 },
    })
    return mock
  }

  it('deriveRunResult maps systemd state to a result', () => {
    assert.equal(deriveRunResult({ ActiveState: 'activating', Result: '' }), 'running')
    assert.equal(deriveRunResult({ ActiveState: 'failed', Result: 'exit-code' }), 'failure')
    assert.equal(deriveRunResult({ ActiveState: 'inactive', Result: 'success' }), 'success')
    assert.equal(deriveRunResult({ ActiveState: 'inactive', Result: 'exit-code' }), 'failure')
    assert.equal(deriveRunResult({}), 'unknown')
  })

  it('parseSystemdTimestamp handles the HUMAN date string systemctl prints', () => {
    assert.equal(parseSystemdTimestamp('Sun 2026-07-19 02:00:00 UTC'), '2026-07-19T02:00:00.000Z')
    assert.equal(parseSystemdTimestamp(String(Date.UTC(2026, 6, 20, 2, 0, 0) * 1000)), '2026-07-20T02:00:00.000Z')
    for (const v of ['n/a', 'infinity', '0', ''])
      assert.equal(parseSystemdTimestamp(v), null, `sentinel ${v}`)
  })

  // NextElapseUSecRealtime as microseconds-since-epoch (parseSystemdTimestamp
  // also accepts the numeric form; used here to avoid locale/date-format churn).
  const futureUsec = String((Date.now() + 3_600_000) * 1000)
  const pastUsec = String((Date.now() - 3_600_000) * 1000)

  it('status: success result, future next run → not overdue', async () => {
    // A real successful run retains its exit timestamp — an enabled unit with
    // EMPTY ones has never fired and reads `never-run` (the F9 twin below).
    const st = await store.deriveTaskStatus(statusMock({ result: 'success', exitTs: 'Sun 2026-07-19 02:00:12 UTC', nextTs: futureUsec }), makeTask())
    assert.equal(st.lastRunResult, 'success')
    assert.equal(st.overdue, false)
    assert.notEqual(st.nextRunAt, null)
  })

  it('status: enabled + next-elapse in the PAST → overdue', async () => {
    const st = await store.deriveTaskStatus(statusMock({ result: 'success', nextTs: pastUsec }), makeTask({ enabled: true }))
    assert.equal(st.overdue, true)
  })

  it('status: a DISABLED task with a past next-elapse is NOT overdue', async () => {
    const st = await store.deriveTaskStatus(statusMock({ nextTs: pastUsec }), makeTask({ enabled: false }))
    assert.equal(st.overdue, false)
  })

  it('lastRunAt derives from ExecMainExitTimestamp', async () => {
    const st = await store.deriveTaskStatus(statusMock({ exitTs: 'Sun 2026-07-19 02:00:12 UTC' }), makeTask())
    assert.equal(st.lastRunAt, '2026-07-19T02:00:12.000Z')
  })
})

// ---------------------------------------------------------------------------
//  The DISABLED hole (live-proof F9). systemd unloads an inactive unit nothing
//  references, and a disabled task has no timer to reference its service — so
//  its run history is garbage-collected and `systemctl show` answers from
//  property DEFAULTS. Measured on the node, after a real, journal-attested,
//  SUCCESSFUL run of a task saved with `enabled: false`:
//
//    $ systemctl show anas-backup-lp-ahr.service \
//        -p Result -p ExecMainExitTimestamp -p InactiveEnterTimestamp
//    Result=success
//    ExecMainExitTimestamp=
//    InactiveEnterTimestamp=
//
//  Composed with "no result reads as success", that reported success/never
//  regardless of what happened — including after a failure.
// ---------------------------------------------------------------------------
describe('backup units — a DISABLED task has no run history to report (F9)', () => {
  /** The exact `systemctl show` shape of a garbage-collected unit. */
  const COLLECTED = {
    ActiveState: 'inactive',
    Result: 'success',
    ExecMainStatus: '0',
    ExecMainExitTimestamp: '',
    InactiveEnterTimestamp: '',
  }

  it('the collected shape reads `disabled`, never a fabricated success', () => {
    assert.equal(deriveRunResult(COLLECTED, { enabled: false }), 'disabled')
    // `Result=success` is a DEFAULT here, not an outcome: the same shape after a
    // FAILED run is identical, which is exactly why it cannot be trusted.
    assert.equal(deriveRunResult({ ...COLLECTED, Result: '' }, { enabled: false }), 'disabled')
  })

  it('an ENABLED task with no retained history reads `never-run`, never a fabricated success (the F9 twin)', () => {
    // The unit IS referenced by its timer, so systemd keeps it loaded: its
    // timestamps are not garbage-collected, and EMPTY ones can only mean it
    // has never fired — the default-valued `Result=success` is a successful
    // run that never happened.
    assert.equal(deriveRunResult(COLLECTED, { enabled: true }), 'never-run')
    // …and so does the same shape with an empty Result.
    assert.equal(deriveRunResult({ ...COLLECTED, Result: '' }, { enabled: true }), 'never-run')
    // A caller that does not say (an old call site) stays fail-open — the
    // `ActiveState` gate keeps an UNVERIFIED absence out of the answer.
    assert.equal(deriveRunResult(COLLECTED), 'success')
  })

  it('an ENABLED task that HAS run keeps its real result — its history is retained', () => {
    const loaded = { ...COLLECTED, ExecMainExitTimestamp: 'Sun 2026-07-19 02:00:12 UTC' }
    assert.equal(deriveRunResult(loaded, { enabled: true }), 'success')
    assert.equal(
      deriveRunResult({ ...loaded, ActiveState: 'failed', Result: 'exit-code' }, { enabled: true }),
      'failure',
    )
  })

  it('a disabled task that is RUNNING right now says so — Run Now goes through the unit', () => {
    assert.equal(
      deriveRunResult({ ...COLLECTED, ActiveState: 'activating' }, { enabled: false }),
      'running',
    )
  })

  it('a disabled task whose unit is still LOADED keeps its real result, skip code included', () => {
    const loaded = { ...COLLECTED, ExecMainExitTimestamp: 'Sun 2026-07-19 02:00:12 UTC' }
    assert.equal(deriveRunResult(loaded, { enabled: false }), 'success')
    assert.equal(
      deriveRunResult({ ...loaded, ExecMainStatus: String(BACKUP_SKIP_EXIT_CODE) }, { enabled: false }),
      'skipped',
    )
    assert.equal(
      deriveRunResult({ ...loaded, ActiveState: 'failed', Result: 'exit-code' }, { enabled: false }),
      'failure',
    )
  })

  it('deriveTaskStatus reports disabled / never, not success / never', async () => {
    const mock = new MockExecutor()
    mock.addFixture({
      command: SYSTEMCTL,
      args: ['show', store.serviceUnitName('nightly-etc'), '-p', 'ActiveState,Result,ExecMainStatus,ExecMainExitTimestamp,InactiveEnterTimestamp'],
      result: { stdout: 'ActiveState=inactive\nResult=success\nExecMainStatus=0\nExecMainExitTimestamp=\nInactiveEnterTimestamp=\n', stderr: '', exitCode: 0 },
    })
    mock.addFixture({
      command: SYSTEMCTL,
      args: ['show', timerUnitName(BACKUP_UNIT_KIND, 'nightly-etc'), '-p', 'NextElapseUSecRealtime,LastTriggerUSec'],
      result: { stdout: 'NextElapseUSecRealtime=n/a\n', stderr: '', exitCode: 0 },
    })
    const st = await store.deriveTaskStatus(mock, makeTask({ enabled: false }))
    assert.equal(st.lastRunResult, 'disabled')
    assert.equal(st.lastRunAt, null)
    assert.equal(st.nextRunAt, null)
    assert.equal(st.overdue, false)
  })

  it('the caveat is one sentence, stated once, shared by all three stores', () => {
    assert.equal(DISABLED_HISTORY_NOTE, 'run history is not retained while a task is disabled')
  })
})

// ---------------------------------------------------------------------------
//  Cadence at run time (16.10): the skip status, who triggered a run, the
//  last-success lookup the heal needs, and cadence-aware overdue.
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000
const BIWEEKLY = { kind: 'biweekly' as const, days: ['Tue' as const], time: '02:00', parity: 'even' as const }

/** A journal blob whose newest helper result is a real success at `at`. */
function successJournal(at: string, after: string[] = []): string {
  return [
    `${at} anas-pve anas-backup-nightly-etc[900]: {"task":"nightly-etc","result":{"status":"success","archives":["etc.pxar: had to backup 82 KiB"]}}`,
    ...after,
  ].join('\n')
}

/** A mock whose journalctl returns `journal` for the task's unit. */
function journalMock(journal: string): MockExecutor {
  const mock = new MockExecutor()
  mock.addFixture({
    command: JOURNALCTL,
    args: ['-u', store.serviceUnitName('nightly-etc'), '-n', '200', '-o', 'short-iso', '--no-pager'],
    result: { stdout: journal, stderr: '', exitCode: 0 },
  })
  return mock
}

describe('backup cadence at run time — skip status, trigger, last success', () => {
  it('deriveRunResult reads the deliberate-skip exit code as its own state', () => {
    const skipped = { ActiveState: 'inactive', Result: 'success', ExecMainStatus: String(BACKUP_SKIP_EXIT_CODE) }
    assert.equal(deriveRunResult(skipped), 'skipped')
    // …and it is neither a success nor a failure anywhere else.
    assert.equal(deriveRunResult({ ActiveState: 'inactive', Result: 'success', ExecMainStatus: '0' }), 'success')
    assert.equal(runFailed(skipped), false)
  })

  it('classifyTrigger: the TIMER fired it iff its last trigger is not older than this run', () => {
    // The `direct` flag cannot answer this — a Run-Now goes through the unit too.
    const started = 'Tue 2026-08-18 02:00:00 UTC'
    assert.equal(classifyTrigger({ LastTriggerUSec: started }, { InactiveExitTimestamp: started }), 'scheduled')
    assert.equal(
      classifyTrigger({ LastTriggerUSec: 'Tue 2026-08-18 02:00:00 UTC' }, { InactiveExitTimestamp: 'Tue 2026-08-18 10:31:07 UTC' }),
      'manual',
    )
    // Unknowable → manual, which leaves the gate open (never a missed backup).
    assert.equal(classifyTrigger({ LastTriggerUSec: 'n/a' }, { InactiveExitTimestamp: started }), 'manual')
    assert.equal(classifyTrigger({}, {}), 'manual')
  })

  it('deriveTriggerSource reads the timer + service props (fail-open to manual)', async () => {
    const mock = new MockExecutor()
    const stamp = 'Tue 2026-08-18 02:00:00 UTC'
    mock.addFixture({ command: SYSTEMCTL, args: ['show', timerUnitName(BACKUP_UNIT_KIND, 'nightly-etc'), '-p', 'LastTriggerUSec'], result: { stdout: `LastTriggerUSec=${stamp}\n`, stderr: '', exitCode: 0 } })
    mock.addFixture({ command: SYSTEMCTL, args: ['show', store.serviceUnitName('nightly-etc'), '-p', 'InactiveExitTimestamp'], result: { stdout: `InactiveExitTimestamp=${stamp}\n`, stderr: '', exitCode: 0 } })
    assert.equal(await deriveTriggerSource(BACKUP_UNIT_KIND, mock, 'nightly-etc'), 'scheduled')
    assert.equal(await deriveTriggerSource(BACKUP_UNIT_KIND, new MockExecutor(), 'nightly-etc'), 'manual')
  })

  it('readLastSuccessAt finds the newest REAL success, past skips and failures', async () => {
    const journal = successJournal('2026-08-04T02:00:07+0000', [
      '2026-08-11T02:00:01+0000 anas-pve anas-backup-nightly-etc[930]: {"task":"nightly-etc","result":{"status":"skipped-off-week","reason":"ISO week 33 is odd…"}}',
      '2026-08-18T02:00:03+0000 anas-pve anas-backup-nightly-etc[940]: Error: permission check failed.',
    ])
    assert.equal(await readLastSuccessAt(BACKUP_UNIT_KIND, '/nonexistent/anas-backup-units', journalMock(journal), 'nightly-etc'), '2026-08-04T02:00:07.000Z')
    // No record (rotated journal / never run) is null, never a guess.
    assert.equal(await readLastSuccessAt(BACKUP_UNIT_KIND, '/nonexistent/anas-backup-units', journalMock(''), 'nightly-etc'), null)
    assert.equal(await readLastSuccessAt(BACKUP_UNIT_KIND, '/nonexistent/anas-backup-units', new MockExecutor(), 'nightly-etc'), null)
  })

  it('gateRun: an on-week scheduled fire runs WITHOUT paying for a journal read', async () => {
    const mock = journalMock(successJournal('2026-08-04T02:00:07+0000'))
    const stamp = 'Tue 2026-08-18 02:00:00 UTC'
    mock.addFixture({ command: SYSTEMCTL, args: ['show', timerUnitName(BACKUP_UNIT_KIND, 'nightly-etc'), '-p', 'LastTriggerUSec'], result: { stdout: `LastTriggerUSec=${stamp}\n`, stderr: '', exitCode: 0 } })
    mock.addFixture({ command: SYSTEMCTL, args: ['show', store.serviceUnitName('nightly-etc'), '-p', 'InactiveExitTimestamp'], result: { stdout: `InactiveExitTimestamp=${stamp}\n`, stderr: '', exitCode: 0 } })
    const task = makeTask({ schedule: 'Tue 02:00', cadence: BIWEEKLY })
    const d = await store.gateRun(mock, task, new Date(2026, 7, 18, 2, 0)) // ISO week 34 (even)
    assert.equal(d.run, true)
    assert.equal(d.reason, 'on-week')
    assert.equal(mock.calls.some(c => c.command === JOURNALCTL), false)
  })

  it('gateRun: an off-week scheduled fire skips, reading the journal for the heal check', async () => {
    const mock = journalMock(successJournal('2026-08-18T02:00:07+0000'))
    const stamp = 'Tue 2026-08-25 02:00:00 UTC'
    mock.addFixture({ command: SYSTEMCTL, args: ['show', timerUnitName(BACKUP_UNIT_KIND, 'nightly-etc'), '-p', 'LastTriggerUSec'], result: { stdout: `LastTriggerUSec=${stamp}\n`, stderr: '', exitCode: 0 } })
    mock.addFixture({ command: SYSTEMCTL, args: ['show', store.serviceUnitName('nightly-etc'), '-p', 'InactiveExitTimestamp'], result: { stdout: `InactiveExitTimestamp=${stamp}\n`, stderr: '', exitCode: 0 } })
    const task = makeTask({ schedule: 'Tue 02:00', cadence: BIWEEKLY })
    const d = await store.gateRun(mock, task, new Date(2026, 7, 25, 2, 0)) // ISO week 35 (odd)
    assert.equal(d.run, false)
    assert.equal(d.reason, 'off-week')
    assert.ok(mock.calls.some(c => c.command === JOURNALCTL))
  })

  it('gateRun: a task with no cadence is never gated and reads nothing at all', async () => {
    const mock = new MockExecutor()
    const d = await store.gateRun(mock, makeTask(), new Date(2026, 7, 25))
    assert.equal(d.run, true)
    assert.equal(d.reason, 'ungated')
    assert.equal(mock.calls.length, 0)
  })
})

describe('backup cadence — overdue measured against the cadence, not the timer', () => {
  /** systemctl show fixtures + a journal, for a task whose last run was a skip. */
  function skippedTaskMock(journal: string, nextTs: string): MockExecutor {
    const mock = journalMock(journal)
    mock.addFixture({
      command: SYSTEMCTL,
      args: ['show', store.serviceUnitName('nightly-etc'), '-p', 'ActiveState,Result,ExecMainStatus,ExecMainExitTimestamp,InactiveEnterTimestamp'],
      result: { stdout: `ActiveState=inactive\nResult=success\nExecMainStatus=${BACKUP_SKIP_EXIT_CODE}\nExecMainExitTimestamp=Sun 2026-07-19 02:00:12 UTC\nInactiveEnterTimestamp=\n`, stderr: '', exitCode: 0 },
    })
    mock.addFixture({
      command: SYSTEMCTL,
      args: ['show', timerUnitName(BACKUP_UNIT_KIND, 'nightly-etc'), '-p', 'NextElapseUSecRealtime,LastTriggerUSec'],
      result: { stdout: `NextElapseUSecRealtime=${nextTs}\n`, stderr: '', exitCode: 0 },
    })
    return mock
  }

  const now = Date.UTC(2026, 7, 25, 2, 0, 0)
  const futureUsec = String((now + DAY_MS) * 1000)
  const task = () => makeTask({ schedule: 'Tue 02:00', cadence: BIWEEKLY })

  it('8 days after the last success (an off-week skip in between) is NOT overdue', async () => {
    const journal = successJournal(new Date(now - 8 * DAY_MS).toISOString().replace('.000Z', '+0000'))
    const st = await store.deriveTaskStatus(skippedTaskMock(journal, futureUsec), task(), now)
    assert.equal(st.lastRunResult, 'skipped')
    assert.equal(st.overdue, false)
    assert.equal(st.lastSuccessAt, new Date(now - 8 * DAY_MS).toISOString())
  })

  it('15 days after the last success IS overdue (a whole period went by)', async () => {
    const journal = successJournal(new Date(now - 15 * DAY_MS).toISOString().replace('.000Z', '+0000'))
    const st = await store.deriveTaskStatus(skippedTaskMock(journal, futureUsec), task(), now)
    assert.equal(st.overdue, true)
  })

  it('a raw-schedule task never pays for the journal read (no period to measure)', async () => {
    const mock = skippedTaskMock('', futureUsec)
    const st = await store.deriveTaskStatus(mock, makeTask(), now)
    assert.equal(st.overdue, false)
    assert.equal(st.lastSuccessAt, null)
    assert.equal(mock.calls.some(c => c.command === JOURNALCTL), false)
  })
})

describe('backup units — journald + dashboard warnings', () => {
  it('readRecentJournal returns the journalctl blob, fail-open to ""', async () => {
    const mock = new MockExecutor()
    mock.addFixture({
      command: JOURNALCTL,
      args: ['-u', store.serviceUnitName('nightly-etc'), '-n', '200', '-o', 'short-iso', '--no-pager'],
      result: { stdout: '2026-07-19T02:00:00 anas-pve backup-task[1]: {"task":"nightly-etc"}\n', stderr: '', exitCode: 0 },
    })
    assert.match(await store.readRecentJournal(mock, 'nightly-etc'), /nightly-etc/)

    const broken = new MockExecutor() // no fixture → mock returns 127
    assert.equal(await store.readRecentJournal(broken, 'nope'), '')
  })

  it('buildBackupWarnings: failures + silently-overdue only; disabled never warns', () => {
    const warnings = store.buildWarnings([
      { name: 'ok', enabled: true, lastRunResult: 'success', overdue: false },
      { name: 'failing', enabled: true, lastRunResult: 'failure', overdue: false },
      { name: 'overdue', enabled: true, lastRunResult: 'success', overdue: true },
      { name: 'disabled-failing', enabled: false, lastRunResult: 'failure', overdue: true },
    ])
    const refs = warnings.map(w => w.ref).sort()
    assert.deepEqual(refs, ['failing', 'overdue'])
    for (const w of warnings)
      assert.equal(w.category, 'backup')
  })

  it('collectBackupWarnings reads the store and derives warnings (fail-open)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anas-backup-units-'))
    try {
      const mock = new MockExecutor()
      mock.addFixture({ command: SYSTEMCTL, result: { stdout: '', stderr: '', exitCode: 0 } })
      await backupTasks(dir).writeTaskUnits(mock, makeTask({ name: 'a' }))
      // Default systemctl show fixture returns empty → unknown result, no next
      // elapse → no warnings. Just prove it reads the store without throwing.
      const warnings = await backupTasks(dir).collectWarnings(mock)
      assert.ok(Array.isArray(warnings))
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

// ---------------------------------------------------------------------------
//  Run-Now supervision (Fix 1: manual runs land in systemd + the unit journal)
// ---------------------------------------------------------------------------

/** A `systemctl show` blob from key=value pairs. */
function showBlob(props: Record<string, string>): string {
  return `${Object.entries(props).map(([k, v]) => `${k}=${v}`).join('\n')}\n`
}

/**
 * A scripted executor: `systemctl show` returns the NEXT queued snapshot each
 * call (last one repeats), `systemctl start` records + returns `startResult`,
 * `journalctl` returns `journal`. Everything else is a benign success.
 */
class ScriptedExecutor implements CommandExecutor {
  readonly calls: { command: string, args: string[] }[] = []
  private showQueue: string[]
  constructor(
    private opts: { shows: Record<string, string>[], journal?: string, startExit?: number, startStderr?: string },
  ) {
    this.showQueue = opts.shows.map(showBlob)
  }

  async exec(command: string, args: string[]): Promise<ExecResult> {
    this.calls.push({ command, args })
    if (command === '/usr/bin/systemctl' && args[0] === 'show') {
      const next = this.showQueue.length > 1 ? this.showQueue.shift()! : (this.showQueue[0] ?? '')
      return { stdout: next, stderr: '', exitCode: 0 }
    }
    if (command === '/usr/bin/systemctl' && args[0] === 'start') {
      return { stdout: '', stderr: this.opts.startStderr ?? '', exitCode: this.opts.startExit ?? 0 }
    }
    if (command === '/usr/bin/journalctl')
      return { stdout: this.opts.journal ?? '', stderr: '', exitCode: 0 }
    return { stdout: '', stderr: '', exitCode: 0 }
  }

  async pipeline(): Promise<PipelineResult> {
    return { leftExitCode: 0, rightExitCode: 0, leftStderr: '', rightStderr: '', stdout: '' }
  }

  /** Interface parity only — nothing in the units path streams to a device. */
  async execToStream(command: string, args: string[]): Promise<ExecStreamResult> {
    this.calls.push({ command, args })
    return { stderr: '', exitCode: 0, bytesWritten: 0 }
  }
}

async function noopSleep(): Promise<void> {}
const FAST = { pollIntervalMs: 0, timeoutMs: 60000, sleep: noopSleep }

const OK_JOURNAL = [
  '2026-07-19T01:07:07+0000 anas-pve systemd[1]: Starting ANAS backup task nightly-etc...',
  '2026-07-19T01:07:07+0000 anas-pve anas-backup-nightly-etc[999]: {"task":"nightly-etc","result":{"status":"success","archives":["etc.pxar: had to backup 82.957 KiB of 82.957 KiB (compressed 81.043 KiB) in 0.01 s"],"target":"Starting backup: [anastest]:host/anas-pve/2026-07-19T01:07:07Z"}}',
  '2026-07-19T01:07:07+0000 anas-pve systemd[1]: anas-backup-nightly-etc.service: Deactivated successfully.',
].join('\n')

const TOO_SOON_JOURNAL = [
  '2026-07-19T01:07:08+0000 anas-pve anas-backup-nightly-etc[1001]: {"task":"nightly-etc","result":{"status":"skipped","archives":[],"reason":"snapshot timestamp collision (1-second resolution) — nothing new to back up yet"}}',
  '2026-07-19T01:07:08+0000 anas-pve systemd[1]: anas-backup-nightly-etc.service: Deactivated successfully.',
].join('\n')

const FAILED_JOURNAL = [
  '2026-07-19T01:08:00+0000 anas-pve anas-backup-nightly-etc[1010]: Error: permission check failed.',
  '2026-07-19T01:08:00+0000 anas-pve systemd[1]: anas-backup-nightly-etc.service: Main process exited, code=exited, status=1/FAILURE',
  '2026-07-19T01:08:00+0000 anas-pve systemd[1]: anas-backup-nightly-etc.service: Failed with result \'exit-code\'.',
].join('\n')

describe('backup Run-Now supervision (Fix 1 — through the unit)', () => {
  it('isRunActive / runFailed classify systemd snapshots', () => {
    assert.equal(isRunActive({ ActiveState: 'activating' }), true)
    assert.equal(isRunActive({ ActiveState: 'active' }), true)
    assert.equal(isRunActive({ ActiveState: 'inactive' }), false)
    assert.equal(runFailed({ ActiveState: 'inactive', Result: 'success', ExecMainStatus: '0' }), false)
    assert.equal(runFailed({ ActiveState: 'failed', Result: 'exit-code' }), true)
    assert.equal(runFailed({ ActiveState: 'inactive', Result: 'success', ExecMainStatus: '1' }), true)
  })

  it('messageFromJournalLine strips the syslog prefix', () => {
    assert.equal(
      messageFromJournalLine('2026-07-19T01:07:07+0000 anas-pve anas-backup-x[999]: Error: nope'),
      'Error: nope',
    )
  })

  it('parseHelperResult recovers the helper result JSON from the journal', () => {
    const r = parseHelperResult(OK_JOURNAL)
    assert.ok(r)
    assert.equal(r!.status, 'success')
    assert.ok(r!.archives!.some(l => l.startsWith('etc.pxar:')))
    assert.equal(parseHelperResult(FAILED_JOURNAL), null) // a failure logs no result JSON
  })

  it('retention counts + a prune warning survive the helper journal (16.11)', async () => {
    const journal = [
      '2026-08-17T21:06:32+0000 anas-pve anas-backup-nightly-etc[999]: {"task":"nightly-etc","result":{"status":"success","archives":[],"prune":{"group":"host/anas-pve","namespace":"anastest","dryRun":false,"kept":2,"removed":5,"protectedCount":0,"snapshots":[]},"warnings":["Backup succeeded, but the retention prune did not run: nope"]}}',
      '2026-08-17T21:06:32+0000 anas-pve systemd[1]: anas-backup-nightly-etc.service: Deactivated successfully.',
    ].join('\n')
    const exec = new ScriptedExecutor({
      shows: [
        { ActiveState: 'inactive', Result: 'success', InvocationID: 'OLD' },
        { ActiveState: 'inactive', Result: 'success', ExecMainStatus: '0', InvocationID: 'NEW' },
      ],
      journal,
    })
    const res = await store.superviseRun(exec, 'nightly-etc', FAST)
    assert.equal(res.status, 'success')
    assert.equal(res.prune!.kept, 2)
    assert.equal(res.prune!.removed, 5)
    assert.match(res.warnings![0], /retention prune did not run/)
  })

  it('includedNested survives the supervised Run-Now (backup2.2, live-proof wave 1)', async () => {
    const journal = [
      '2026-08-25T21:19:14+0000 anas-pve anas-backup-nightly-etc[999]: {"task":"nightly-etc","result":{"status":"success","archives":[],"includedNested":{"gtbackup":["/gtbackup/cdm","/gtbackup/lp"]}}}',
      '2026-08-25T21:19:14+0000 anas-pve systemd[1]: anas-backup-nightly-etc.service: Deactivated successfully.',
    ].join('\n')
    const exec = new ScriptedExecutor({
      shows: [
        { ActiveState: 'inactive', Result: 'success', InvocationID: 'OLD' },
        { ActiveState: 'inactive', Result: 'success', ExecMainStatus: '0', InvocationID: 'NEW' },
      ],
      journal,
    })
    const res = await store.superviseRun(exec, 'nightly-etc', FAST)
    assert.equal(res.status, 'success')
    assert.deepEqual(res.includedNested, { gtbackup: ['/gtbackup/cdm', '/gtbackup/lp'] })
    // An absent field stays absent — never an empty object on a run that
    // crossed nothing (the `none` default must read as absent everywhere).
    const plain = new ScriptedExecutor({
      shows: [
        { ActiveState: 'inactive', Result: 'success', InvocationID: 'OLD' },
        { ActiveState: 'inactive', Result: 'success', ExecMainStatus: '0', InvocationID: 'NEW' },
      ],
      journal: OK_JOURNAL,
    })
    assert.equal((await store.superviseRun(plain, 'nightly-etc', FAST)).includedNested, undefined)
  })

  it('consistency, snapshots and expansion survive the supervised Run-Now (backup2.3, live-proof wave 2)', async () => {
    // DESIGN.md: "The run result carries consistency[], snapshots[],
    // expansion[]". The direct unit path emitted all three; the supervised
    // Run-Now dropped them, so a UI Run-Now on the stunt node's AHR task could
    // not tell a snapshot run from a live one, nor name the transients it took.
    const result = {
      status: 'success',
      archives: [],
      consistency: [{ consistency: 'snapshot', reason: 'on AHR pool', backend: 'ahr', target: 'lpahr', mountpoint: '/mnt/anas-ahr/lpahr', relativePath: '' }],
      snapshots: [{ backend: 'ahr', name: 'anas-backup-lp-ahr-1', target: 'lpahr', full: 'lpahr:@snapshots/anas-backup-lp-ahr-1' }],
      expansion: [{ name: 'ahrdata__photos', from: 'ahrdata', root: '/run/anas-ahr/lpahr.toplevel/@snapshots/anas-backup-lp-ahr-1__photos', relativePath: 'photos', excludes: [] }],
    }
    const journal = [
      `2026-08-26T14:50:15+0000 anas-pve anas-backup-lp-ahr[999]: ${JSON.stringify({ task: 'lp-ahr', result })}`,
      '2026-08-26T14:50:15+0000 anas-pve systemd[1]: anas-backup-lp-ahr.service: Deactivated successfully.',
    ].join('\n')
    const exec = new ScriptedExecutor({
      shows: [
        { ActiveState: 'inactive', Result: 'success', InvocationID: 'OLD' },
        { ActiveState: 'inactive', Result: 'success', ExecMainStatus: '0', InvocationID: 'NEW' },
      ],
      journal,
    })
    const res = await store.superviseRun(exec, 'lp-ahr', FAST)
    assert.equal(res.status, 'success')
    assert.deepEqual(res.consistency, result.consistency)
    assert.deepEqual(res.snapshots, result.snapshots)
    assert.deepEqual(res.expansion, result.expansion)
    // A live run takes no snapshot and expands nothing: those fields stay ABSENT.
    const plain = new ScriptedExecutor({
      shows: [
        { ActiveState: 'inactive', Result: 'success', InvocationID: 'OLD' },
        { ActiveState: 'inactive', Result: 'success', ExecMainStatus: '0', InvocationID: 'NEW' },
      ],
      journal: OK_JOURNAL,
    })
    const bare = await store.superviseRun(plain, 'lp-ahr', FAST)
    assert.equal(bare.consistency, undefined)
    assert.equal(bare.snapshots, undefined)
    assert.equal(bare.expansion, undefined)
  })

  it('failureDetailFromJournal returns pbc\'s verbatim Error line', () => {
    assert.equal(failureDetailFromJournal(BACKUP_UNIT_KIND, FAILED_JOURNAL), 'Error: permission check failed.')
  })

  // cr.48f rule 2 — the supervisor/journal door. The backup unit's journal is
  // written ONLY by the backup-task runner's own stdout/stderr: the `{task,
  // result}` JSON on success/skipped, the error line on failure. The unit
  // carries NO PBS secret in its environment (`renderServiceUnit` has no
  // Environment line — the daemon resolves the credential at exec time), so
  // the doctrine's "a pbc line echoing the credential it was handed" cannot be
  // triggered AT this door, and the MASKED result (cr.48f rule 1) is exactly
  // what the runner prints. The readers (parseHelperResult, superviseRun,
  // failureDetailFromJournal, readRecentJournal) take the journal VERBATIM —
  // they hold no secret at read time (it is read at run time, readRepoSecret),
  // so they are not, and cannot be, a masking boundary. The residual is
  // exactly that, and this test pins BOTH halves: the masked form round-trips
  // to a [secret]-carrying supervised result, and a raw echo that ever reached
  // the journal would surface unmasked (why the runner being the sole writer
  // is the load-bearing fact).
  it('cr.48f: a masked result round-trips the supervised Run-Now with no value, and the readers are verbatim, not a mask door', async () => {
    const journal = [
      '2026-10-16T01:00:00+0000 anas-pve anas-backup-nightly-etc[999]: {"task":"nightly-etc","result":{"status":"success","archives":["etc.pxar: had to backup 1.5 MiB (echoed [secret]) in 0.01 s"],"nofileWarning":"resource limit for open file handles low: 1024 ([secret])"}}',
      '2026-10-16T01:00:00+0000 anas-pve systemd[1]: anas-backup-nightly-etc.service: Deactivated successfully.',
    ].join('\n')
    const exec = new ScriptedExecutor({
      shows: [
        { ActiveState: 'inactive', Result: 'success', InvocationID: 'OLD' },
        { ActiveState: 'inactive', Result: 'success', ExecMainStatus: '0', InvocationID: 'NEW' },
      ],
      journal,
    })
    const res = await store.superviseRun(exec, 'nightly-etc', FAST)
    assert.equal(res.status, 'success')
    assert.ok(res.archives?.[0].includes('[secret]'))
    assert.equal(res.archives?.[0].includes('run-side-secret'), false)
    assert.ok(res.nofileWarning?.includes('[secret]'))
    assert.equal(res.nofileWarning?.includes('run-side-secret'), false)
    assert.equal(JSON.stringify(res).includes('run-side-secret'), false)

    // The other half, pinned as the residual: the journal is returned AS-IS —
    // a raw echo that ever reached it would surface unmasked, because the
    // reader holds no secret to mask against.
    assert.equal(
      failureDetailFromJournal(BACKUP_UNIT_KIND, '2026-10-16T01:00:00+0000 anas-pve anas-backup-nightly-etc[999]: Error: authentication failed - echoed run-side-secret'),
      'Error: authentication failed - echoed run-side-secret',
    )
    assert.equal(
      parseHelperResult('2026-10-16T01:00:00+0000 anas-pve anas-backup-nightly-etc[999]: {"task":"nightly-etc","result":{"status":"success","archives":["docs.pxar: had to backup run-side-secret in 0.01 s"]}}')?.archives?.[0],
      'docs.pxar: had to backup run-side-secret in 0.01 s',
    )
  })

  it('running → success: starts the unit, polls to completion, recovers stats', async () => {
    const exec = new ScriptedExecutor({
      shows: [
        { ActiveState: 'inactive', Result: 'success', InvocationID: 'OLD' }, // pre-check
        { ActiveState: 'activating', Result: 'success', InvocationID: 'NEW' }, // running
        { ActiveState: 'inactive', Result: 'success', ExecMainStatus: '0', InvocationID: 'NEW' }, // done
      ],
      journal: OK_JOURNAL,
    })
    const res = await store.superviseRun(exec, 'nightly-etc', FAST)
    assert.equal(res.status, 'success')
    assert.equal(res.alreadyRunning, false)
    assert.ok(res.archives!.some(l => l.startsWith('etc.pxar:')))
    // It went through systemctl start (Fix 1: the run lands in the unit history).
    assert.ok(exec.calls.some(c => c.command === '/usr/bin/systemctl' && c.args[0] === 'start'))
  })

  it('running → failed: throws the journal\'s error line (so the job fails)', async () => {
    const exec = new ScriptedExecutor({
      shows: [
        { ActiveState: 'inactive', Result: 'success', InvocationID: 'OLD' },
        { ActiveState: 'activating', InvocationID: 'NEW' },
        { ActiveState: 'failed', Result: 'exit-code', ExecMainStatus: '1', InvocationID: 'NEW' },
      ],
      journal: FAILED_JOURNAL,
    })
    await assert.rejects(store.superviseRun(exec, 'nightly-etc', FAST), /permission check failed/)
  })

  it('benign too-soon: helper JSON status skipped → success run reported as skipped', async () => {
    const exec = new ScriptedExecutor({
      shows: [
        { ActiveState: 'inactive', Result: 'success', InvocationID: 'OLD' },
        // Fast finish: never observed active, but the invocation changed + exit 0.
        { ActiveState: 'inactive', Result: 'success', ExecMainStatus: '0', InvocationID: 'NEW' },
      ],
      journal: TOO_SOON_JOURNAL,
    })
    const res = await store.superviseRun(exec, 'nightly-etc', FAST)
    assert.equal(res.status, 'skipped')
    assert.match(res.reason ?? '', /timestamp collision/)
  })

  it('already running: does NOT start a second run, supervises the in-flight one', async () => {
    const exec = new ScriptedExecutor({
      shows: [
        { ActiveState: 'active', InvocationID: 'CUR' }, // pre-check: already running
        { ActiveState: 'active', InvocationID: 'CUR' },
        { ActiveState: 'inactive', Result: 'success', ExecMainStatus: '0', InvocationID: 'CUR' },
      ],
      journal: OK_JOURNAL,
    })
    const res = await store.superviseRun(exec, 'nightly-etc', FAST)
    assert.equal(res.alreadyRunning, true)
    assert.equal(res.status, 'success')
    assert.equal(exec.calls.some(c => c.command === '/usr/bin/systemctl' && c.args[0] === 'start'), false)
  })

  it('ceiling: a still-running backup is reported truthfully (status running), not failed', async () => {
    const exec = new ScriptedExecutor({
      shows: [
        { ActiveState: 'inactive', Result: 'success', InvocationID: 'OLD' },
        { ActiveState: 'activating', InvocationID: 'NEW' }, // never leaves running
      ],
      journal: '',
    })
    let clock = 0
    const res = await store.superviseRun(exec, 'nightly-etc', {
      pollIntervalMs: 0,
      timeoutMs: 10,
      sleep: noopSleep,
      now: () => (clock += 4), // advances past the 10ms ceiling within a few polls
    })
    assert.equal(res.status, 'running')
    assert.match(res.reason ?? '', /still running/)
  })

  it('a failed systemctl start throws (nothing to supervise)', async () => {
    const exec = new ScriptedExecutor({
      shows: [{ ActiveState: 'inactive', Result: 'success', InvocationID: 'OLD' }],
      startExit: 1,
      startStderr: 'Failed to start anas-backup-nightly-etc.service: Unit not found.',
    })
    await assert.rejects(store.superviseRun(exec, 'nightly-etc', FAST), /Unit not found/)
  })
})
