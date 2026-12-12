import type { ReplicationTask } from '@anas/shared'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { MockExecutor } from '../../executor/mock.js'
import { zfsSnapshotDetailArgs } from '../../parsers/zfs-list.js'
import { parseRunnerArgs } from '../../replicate-task.js'
import {
  buildReplicationWarnings,
  parseServiceUnit,
  renderServiceUnit,
  renderTimerUnit,
  REPLICATION_UNIT_KIND,
  replicationTasks,
  runnerArgs,
  serviceUnitName,
  timerUnitName,
} from '../replication-units.js'
import { taskStampPath } from '../task-units.js'
import { replicaGuid } from './snapshot-identity.js'
import { withStampDir } from './stamp-dir.js'

const SYSTEMCTL = '/usr/bin/systemctl'
const ZFS = '/usr/sbin/zfs'
/** A unit directory that does not exist: status reads stay unbounded, as the fixtures expect. */
const NO_DIR = join(tmpdir(), 'anas-repl-test-no-units')

/** Minimal `zfs list -t snapshot -j`; higher txg = newer (parser sorts by it). */
function snapshotListJson(dataset: string, snaps: { name: string, txg: number, creation?: string }[]): string {
  const datasets: Record<string, unknown> = {}
  for (const s of snaps) {
    const full = `${dataset}@${s.name}`
    datasets[full] = {
      name: full,
      type: 'SNAPSHOT',
      pool: dataset.split('/')[0],
      dataset,
      snapshot_name: s.name,
      createtxg: String(s.txg),
      properties: { ...(s.creation ? { creation: { value: s.creation } } : {}), guid: { value: replicaGuid(s.name) } },
    }
  }
  return JSON.stringify({ datasets })
}

function makeTask(over: Partial<ReplicationTask> = {}): ReplicationTask {
  return {
    name: 'nightly-media',
    source: { pool: 'testpool', dataset: 'media' },
    target: { pool: 'backup', dataset: 'media' },
    schedule: 'daily',
    snapshotFirst: true,
    enabled: true,
    notify: 'on-failure',
    ...over,
  }
}

/**
 * The exact unit text the PRE-rrep.2 renderer produced for `makeTask()` — a
 * frozen capture, not retyped by hand (rrep.2 R0: adding the recursion fields
 * must leave a task without `recursive` rendering byte-identically). If this
 * ever changes, a stored task's unit would be rewritten by an edit that names
 * no field.
 */
const PRE_RREP2_UNIT = '[Unit]\nDescription=ANAS replication task nightly-media\n# X-ANAS-Task={"name":"nightly-media","source":{"pool":"testpool","dataset":"media"},"target":{"pool":"backup","dataset":"media"},"schedule":"daily","snapshotFirst":true,"enabled":true,"notify":"on-failure"}\n\n[Service]\nType=oneshot\nExecStart=/usr/bin/node /opt/anas/packages/daemon/dist/replicate-task.js --pool testpool --dataset media --target-pool backup --target-dataset media --snapshot-first\n'

describe('replication units (Epic 5.5.3 — units are the store)', () => {
  // --- round-trip: generate → parse → deep-equal ---------------------------
  it('task ⇄ service unit round-trips through the X-ANAS-Task JSON', () => {
    for (const task of [
      makeTask(),
      makeTask({ name: 'poolroot', source: { pool: 'testpool', dataset: '' }, target: { pool: 'backup' }, snapshotFirst: false, enabled: false }),
      makeTask({ schedule: 'Mon *-*-* 03:00:00', target: { pool: 'backup', dataset: 'archive/media' } }),
    ]) {
      const unit = renderServiceUnit(task)
      const parsed = parseServiceUnit(unit)
      assert.deepEqual(parsed, task)
    }
  })

  it('renders a oneshot service with an ExecStart into the dist runner', () => {
    const unit = renderServiceUnit(makeTask())
    assert.match(unit, /Type=oneshot/)
    assert.match(unit, /ExecStart=\/usr\/bin\/node \/opt\/anas\/packages\/daemon\/dist\/replicate-task\.js/)
    assert.match(unit, /--pool testpool --dataset media --target-pool backup --target-dataset media --snapshot-first/)
    assert.match(unit, /Description=ANAS replication task nightly-media/)
  })

  it('renders a timer with OnCalendar + Persistent + timers.target', () => {
    const unit = renderTimerUnit(makeTask({ schedule: '02:00' }))
    assert.match(unit, /OnCalendar=02:00/)
    assert.match(unit, /Persistent=true/)
    assert.match(unit, /WantedBy=timers\.target/)
  })

  it('stage-3: X-ANAS-Task round-trips a target.location and ExecStart emits it', () => {
    const remote = makeTask({ target: { pool: 'backup', dataset: 'media', location: { kind: 'remote', name: 'nas1' } } })
    assert.deepEqual(parseServiceUnit(renderServiceUnit(remote)), remote)
    assert.match(renderServiceUnit(remote), /--location-kind remote --location-name nas1/)

    const peer = makeTask({ target: { pool: 'backup', dataset: 'media', location: { kind: 'peer', name: 'node2' } } })
    assert.match(renderServiceUnit(peer), /--location-kind peer --location-name node2/)
  })

  it('stage-3: a local (default) target emits NO --location-* args', () => {
    const unit = renderServiceUnit(makeTask({ target: { pool: 'backup', dataset: 'media', location: { kind: 'local' } } }))
    assert.doesNotMatch(unit, /--location-kind/)
  })

  // --- 9.4: the notification mode rides the store, and the ExecStart ---------

  it('9.4: notify round-trips through X-ANAS-Task, and an ABSENT one reads as on-failure', () => {
    const loud = makeTask({ notify: 'always' })
    assert.deepEqual(parseServiceUnit(renderServiceUnit(loud)), loud)

    // A unit written before the field existed — the store must keep firing it,
    // with exactly the failure-only behaviour it had.
    const legacy = renderServiceUnit(makeTask()).replace(/,"notify":"on-failure"/, '')
    assert.doesNotMatch(legacy, /"notify"/)
    assert.equal(parseServiceUnit(legacy)?.notify, 'on-failure')
  })

  it('9.4: ExecStart carries --notify ONLY for the opt-in `always`', () => {
    assert.match(renderServiceUnit(makeTask({ notify: 'always' })), /--notify always/)
    // The endpoint already defaults to on-failure, so a quiet task's ExecStart
    // stays byte-identical to what a pre-9.4 daemon wrote.
    assert.doesNotMatch(renderServiceUnit(makeTask({ notify: 'on-failure' })), /--notify/)
  })

  it('pool-root source emits --dataset "" and no --target-dataset by default', () => {
    const unit = renderServiceUnit(makeTask({ source: { pool: 'testpool', dataset: '' }, target: { pool: 'backup' }, snapshotFirst: false }))
    assert.match(unit, /--pool testpool --dataset "" --target-pool backup(\n|$)/)
    assert.doesNotMatch(unit, /--target-dataset/)
    assert.doesNotMatch(unit, /--snapshot-first/)
  })

  // --- rrep.2 (#84, R10): the recursion fields ride the ExecStart -----------

  it('rrep.2 R0: a task without `recursive` renders the exact pre-rrep.2 unit text', () => {
    assert.equal(renderServiceUnit(makeTask()), PRE_RREP2_UNIT)
  })

  it('rrep.2: runnerArgs emits --recursive then one --exclude per entry, in stored order', () => {
    assert.deepEqual(
      runnerArgs(makeTask({ recursive: true, snapshotFirst: false, exclude: ['testpool/media/skipme', 'testpool/media/a/deep'] })),
      [
        '--pool',
        'testpool',
        '--dataset',
        'media',
        '--target-pool',
        'backup',
        '--target-dataset',
        'media',
        '--recursive',
        '--exclude',
        'testpool/media/skipme',
        '--exclude',
        'testpool/media/a/deep',
      ],
    )
    // A recursive task with no excludes: the flag alone, nothing after it.
    assert.equal(runnerArgs(makeTask({ recursive: true, snapshotFirst: false })).at(-1), '--recursive')
    // `recursive: false` is not `recursive`: R0's flag is only for true.
    assert.deepEqual(runnerArgs(makeTask({ recursive: false, exclude: [] })), runnerArgs(makeTask()))
  })

  it('rrep.2: a recursive task with two excludes round-trips — task JSON and ExecStart argv alike', () => {
    const task = makeTask({ recursive: true, snapshotFirst: false, exclude: ['testpool/media/skipme', 'testpool/media/a/deep'] })
    const unit = renderServiceUnit(task)

    // The X-ANAS-Task JSON is the store's source of truth.
    assert.deepEqual(parseServiceUnit(unit), task)

    // ExecStart is what systemd runs: strip `node <script>` and hand the rest
    // to the runner's own parser. A DatasetPath carries no space or systemd
    // metacharacter, so quoteExecArg leaves each exclude bare and the plain
    // word split is the argv systemd would pass.
    const execLine = unit.split('\n').find(line => line.startsWith('ExecStart='))
    assert.ok(execLine, 'the unit has no ExecStart')
    const words = execLine.slice('ExecStart='.length).split(' ')
    assert.equal(words[0], '/usr/bin/node')
    const opts = parseRunnerArgs(words.slice(2))
    assert.equal(opts.recursive, true)
    assert.deepEqual(opts.exclude, task.exclude)
    assert.equal(opts.snapshotFirst, false)
    assert.equal(opts.pool, 'testpool')
    assert.equal(opts.dataset, 'media')
    assert.equal(opts.targetPool, 'backup')
    assert.equal(opts.targetDataset, 'media')
  })

  it('parseServiceUnit returns null for a file without the marker', () => {
    assert.equal(parseServiceUnit('[Unit]\nDescription=something else\n'), null)
  })

  // --- belt-and-suspenders: the unit writer refuses newline-bearing argv ----
  // (the schema already forbids such datasets from reaching here — this proves
  // the ExecStart writer is a hard boundary in its own right).
  it('renderServiceUnit throws on a newline in a runner argument (unit injection)', () => {
    const evil = makeTask({ source: { pool: 'testpool', dataset: 'media\nExecStart=/bin/sh -c id' } })
    assert.throws(() => renderServiceUnit(evil), /control characters/)
    const evilCr = makeTask({ target: { pool: 'backup', dataset: 'media\rfoo' } })
    assert.throws(() => renderServiceUnit(evilCr), /control characters/)
    // cr.51: the lifted guard covers NUL too (it truncates a unit line in C-land).
    const evilNul = makeTask({ target: { pool: 'backup', dataset: 'media\0foo' } })
    assert.throws(() => renderServiceUnit(evilNul), /control characters/)
  })

  // cr.64b2-ii step 6: the NAME interpolated into `Description=` rides the SAME
  // cr.51 helper (refuseControlChars, lifted to systemd-unit-store.ts — not a
  // copy): a newline in the name is refused before any unit text is rendered,
  // and the writer (which renders both units before writing either) leaves the
  // directory untouched.
  it('a newline in the task NAME is refused before any unit text is rendered', async () => {
    const evil = makeTask({ name: 'nightly\nExecStart=/bin/sh -c id' })
    assert.throws(() => renderServiceUnit(evil), /control characters/)
    assert.throws(() => renderTimerUnit(evil), /control characters/)
    const evilDir = await mkdtemp(join(tmpdir(), 'anas-repl-units-evil-'))
    try {
      await assert.rejects(() => replicationTasks(evilDir).put(new MockExecutor(), evil), /control characters/)
      assert.deepEqual(await readdir(evilDir), [], 'nothing was written')
    }
    finally {
      await rm(evilDir, { recursive: true, force: true })
    }
  })

  it('parseServiceUnit returns null for invalid task JSON', () => {
    assert.equal(parseServiceUnit('# X-ANAS-Task={"name":"BAD NAME","schedule":""}\n'), null)
  })

  // --- strict-on-write, LENIENT-ON-READ: a stored task whose dataset no longer
  // passes the narrowed regex must STAY VISIBLE (flagged), never silently vanish
  // while its timer keeps firing.
  it('parseServiceUnit keeps a stored task with a now-invalid dataset VISIBLE, flagged invalid', () => {
    const stored = makeTask({ source: { pool: 'testpool', dataset: 'media/movies/' } })
    const unit = `# X-ANAS-Task=${JSON.stringify(stored)}\n`
    const parsed = parseServiceUnit(unit)
    assert.ok(parsed, 'task must not vanish')
    assert.equal(parsed!.name, 'nightly-media')
    assert.equal(parsed!.source.dataset, 'media/movies/') // preserved verbatim
    assert.equal(parsed!.invalid, true)
    assert.ok(parsed!.invalidReason && parsed!.invalidReason.length > 0)
  })

  it('parseServiceUnit does NOT flag a fully-valid stored task', () => {
    const parsed = parseServiceUnit(renderServiceUnit(makeTask()))
    assert.ok(parsed)
    assert.equal(parsed!.invalid, undefined)
  })

  it('the list carries a lenient-flagged task alongside valid ones', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anas-repl-lenient-'))
    try {
      await writeFile(join(dir, serviceUnitName('good')), renderServiceUnit(makeTask({ name: 'good' })))
      const bad = makeTask({ name: 'flagged', source: { pool: 'testpool', dataset: 'media/movies/' } })
      await writeFile(join(dir, serviceUnitName('flagged')), `# X-ANAS-Task=${JSON.stringify(bad)}\n`)
      const listed = await replicationTasks(dir).list()
      const tasks = listed.code === 'ok' ? listed.items : []
      const byName = new Map(tasks.map(t => [t.name, t]))
      assert.equal(byName.get('good')!.invalid, undefined)
      assert.equal(byName.get('flagged')!.invalid, true)
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  // --- schedule validation lives once, at the store (task-units.test.ts) ---

  // --- CRUD file lifecycle against a temp SYSTEMD dir ----------------------
  describe('CRUD lifecycle (temp dir + mocked systemctl)', () => {
    let dir: string
    let mock: MockExecutor

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'anas-units-'))
      mock = new MockExecutor()
      // systemctl daemon-reload / enable / disable all succeed (command-only).
      mock.addFixture({ command: SYSTEMCTL, result: { stdout: '', stderr: '', exitCode: 0 } })
    })
    afterEach(async () => {
      await rm(dir, { recursive: true, force: true })
    })

    it('writeTaskUnits writes both files, reloads, and enables the timer', async () => {
      const task = makeTask({ enabled: true })
      await replicationTasks(dir).put(mock, task)

      const files = (await readdir(dir)).sort()
      assert.deepEqual(files, [serviceUnitName(task.name), timerUnitName(task.name)].sort())
      // Round-trips from what we wrote.
      const parsed = parseServiceUnit(await readFile(join(dir, serviceUnitName(task.name)), 'utf-8'))
      assert.deepEqual(parsed, task)

      const cmds = mock.calls.map(c => c.args.join(' '))
      assert.ok(cmds.includes('daemon-reload'))
      assert.ok(cmds.includes(`enable --now ${timerUnitName(task.name)}`))
    })

    it('writeTaskUnits with enabled=false disables the timer', async () => {
      const task = makeTask({ enabled: false })
      await replicationTasks(dir).put(mock, task)
      const cmds = mock.calls.map(c => c.args.join(' '))
      assert.ok(cmds.includes(`disable --now ${timerUnitName(task.name)}`))
      assert.ok(!cmds.some(c => c.startsWith('enable ')))
    })

    it('removeTaskUnits deletes both files, the stamp, resets failed; leaves nothing else', async () => {
      // SCHEDULES-GT-17 (review D2): the store renders `Persistent=true`, so a
      // leftover stamp makes the task's re-creation fire at once — the stamp
      // and the failed-state ghost go down with the units, exactly like the
      // task stores' removal.
      await withStampDir(async (stampDir) => {
        const task = makeTask()
        await replicationTasks(dir).put(mock, task)
        await writeFile(join(stampDir, `stamp-${timerUnitName(task.name)}`), '')
        // Another task's stamp — one removal must not reach past its own name.
        await writeFile(join(stampDir, 'stamp-anas-repl-other.timer'), '')
        // A stray unrelated file must survive removal.
        await writeFile(join(dir, 'keep.txt'), 'x')
        await replicationTasks(dir).remove(mock, task.name)

        assert.deepEqual(await readdir(dir), ['keep.txt'])
        assert.deepEqual(await readdir(stampDir), ['stamp-anas-repl-other.timer'])
        assert.equal(taskStampPath(REPLICATION_UNIT_KIND, task.name), `${stampDir}/stamp-${timerUnitName(task.name)}`)
        const cmds = mock.calls.map(c => c.args.join(' '))
        assert.ok(cmds.includes(`disable --now ${timerUnitName(task.name)}`))
        // ONE unit per reset-failed call (review R2) — service, then timer.
        assert.ok(cmds.includes(`reset-failed ${serviceUnitName(task.name)}`))
        assert.ok(cmds.includes(`reset-failed ${timerUnitName(task.name)}`))
        assert.ok(cmds.includes('daemon-reload'))
      })
    })

    it('the list parses valid units and leaves invalid ones out of items', async () => {
      await replicationTasks(dir).put(mock, makeTask({ name: 'one' }))
      await replicationTasks(dir).put(mock, makeTask({ name: 'two' }))
      // An anas-repl service file with no marker → skipped, not fatal.
      await writeFile(join(dir, serviceUnitName('broken')), '[Unit]\nDescription=broken\n')
      const listed = await replicationTasks(dir).list()
      assert.deepEqual(listed.code === 'ok' ? listed.items.map(t => t.name).sort() : [], ['one', 'two'])
      assert.deepEqual((await replicationTasks(dir).readAllTasks()).map(t => t.name).sort(), ['one', 'two'])
    })

    it('readAllTasks on a missing dir returns []', async () => {
      assert.deepEqual(await replicationTasks(join(dir, 'does-not-exist')).readAllTasks(), [])
    })

    // cr.51r (review possibles 1 + 3): the name in BOTH Description= lines and
    // the raw OnCalendar expression now carry the writer-side refusal cr.51
    // gave the other writers, and writeTaskUnits renders BOTH units before
    // writing either — a refusal leaves the unit dir exactly as it was.
    it('cr.51r: an injected name throws from both renderers and NOTHING is written', async () => {
      const evil = makeTask({ name: 'x\n[Service]\nExecStartPre=/bin/touch /root/pwned' })
      assert.throws(() => renderServiceUnit(evil), /control characters/)
      assert.throws(() => renderTimerUnit(evil), /control characters/)
      await assert.rejects(() => replicationTasks(dir).put(mock, evil), /control characters/)
      assert.deepEqual(await readdir(dir), [])
      // Not one systemctl call either — the refusal precedes every side effect.
      assert.deepEqual(mock.calls, [])
    })

    it('cr.51r: a schedule that fails the timer renderer leaves no service file', async () => {
      // The service renderer accepts this task (clean name, clean argv) — only
      // the raw OnCalendar expression is refused. Before cr.51r the service
      // was written BEFORE the timer was rendered, so this exact input left a
      // service file with no timer beside it.
      const evil = makeTask({ schedule: 'daily\n[Install]\nWantedBy=multi-user.target' })
      assert.doesNotThrow(() => renderServiceUnit(evil))
      assert.throws(() => renderTimerUnit(evil), /control characters/)
      await assert.rejects(() => replicationTasks(dir).put(mock, evil), /control characters/)
      assert.deepEqual(await readdir(dir), [])
      assert.deepEqual(mock.calls, [])
    })
  })

  // --- the store (own.13 1a) ------------------------------------------------
  describe('replication tasks are read through the store (own.13 1a)', () => {
    let dir: string

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'anas-repl-store-'))
    })
    afterEach(async () => {
      await rm(dir, { recursive: true, force: true })
    })

    /** The store's four unit states: a good task, a lenient `invalid` one, an unparseable one, a mismatched name. */
    async function fourUnits(): Promise<void> {
      await writeFile(join(dir, serviceUnitName('good')), renderServiceUnit(makeTask({ name: 'good' })), 'utf-8')
      // A dataset that no longer matches the strict regex: kept VISIBLE and flagged.
      const lenient = makeTask({ name: 'lenient', source: { pool: 'testpool', dataset: 'media/movies/' } })
      await writeFile(join(dir, serviceUnitName('lenient')), `# X-ANAS-Task=${JSON.stringify(lenient)}\n`, 'utf-8')
      await writeFile(join(dir, serviceUnitName('broken')), '[Unit]\nDescription=broken\n', 'utf-8')
      // Its stored name is not the name its file carries.
      await writeFile(join(dir, serviceUnitName('renamed')), renderServiceUnit(makeTask({ name: 'original' })), 'utf-8')
    }

    it('list answers a good unit and a lenient one as ITEMS, the unparseable one and the name mismatch as rows', async () => {
      await fourUnits()
      const list = await replicationTasks(dir).list()
      assert.ok(list.code === 'ok')
      const byName = new Map(list.items.map(t => [t.name, t]))
      assert.deepEqual([...byName.keys()], ['good', 'lenient'])
      assert.equal(byName.get('good')!.invalid, undefined)
      assert.equal(byName.get('lenient')!.invalid, true)
      assert.deepEqual(list.unreadable.map(u => [u.name, u.why]), [
        ['broken', 'parsed'],
        ['renamed', 'name-mismatch'],
      ])
    })

    it('the single read answers the same four, plus absent', async () => {
      await fourUnits()
      const store = replicationTasks(dir)
      const good = await store.get('good')
      assert.ok(good.state === 'task')
      assert.equal(good.task.name, 'good')
      const lenient = await store.get('lenient')
      assert.ok(lenient.state === 'task')
      assert.equal(lenient.task.invalid, true)
      const broken = await store.get('broken')
      assert.ok(broken.state === 'unreadable')
      assert.equal(broken.reason, 'no valid X-ANAS-Task JSON')
      const renamed = await store.get('renamed')
      assert.ok(renamed.state === 'unreadable')
      assert.equal(renamed.reason, 'its unit file anas-repl-renamed.service names the task \'original\', not \'renamed\'')
      assert.equal((await store.get('absent')).state, 'absent')
    })

    it('the journal bound is asked of the unit file in the STORE\'S directory', async () => {
      await writeFile(join(dir, serviceUnitName('nightly-media')), renderServiceUnit(makeTask()), 'utf-8')
      const st = await stat(join(dir, serviceUnitName('nightly-media')))
      const birth = st.birthtimeMs > 0 ? st.birthtimeMs : st.ctimeMs
      const mock = new MockExecutor()
      // The ONLY fixture is the birth-bounded argv: a read of any other
      // directory would stat nothing, ask unbounded and get ''.
      mock.addFixture({
        command: '/usr/bin/journalctl',
        args: ['-u', serviceUnitName('nightly-media'), '--since', `@${Math.floor(birth / 1000)}`, '-n', '200', '-o', 'short-iso', '--no-pager'],
        result: { stdout: 'a journal line', stderr: '', exitCode: 0 },
      })
      assert.equal(await replicationTasks(dir).readRecentJournal(mock, 'nightly-media'), 'a journal line')
    })
  })

  // --- own.13 2a fold (a): a task's history survives an edit ----------------
  describe('own.13 2a fold (a): the store records when a unit came into being', () => {
    let dir: string

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'anas-repl-created-'))
    })
    afterEach(async () => {
      await rm(dir, { recursive: true, force: true })
    })

    /** The STORE's own `createdAt` from a stored unit's marked JSON (never the task's schema). */
    function markedCreatedAt(text: string): string | undefined {
      const line = text.split('\n').find(l => l.includes('X-ANAS-Task='))
      const json = JSON.parse(line!.slice(line!.indexOf('X-ANAS-Task=') + 'X-ANAS-Task='.length))
      return typeof json.createdAt === 'string' ? json.createdAt : undefined
    }

    /** A mock whose journalctl answers ONLY the read bounded at `ms` — any other argv yields ''. */
    function boundedJournal(ms: number): MockExecutor {
      const mock = new MockExecutor()
      mock.addFixture({
        command: '/usr/bin/journalctl',
        args: ['-u', serviceUnitName('nightly-media'), '--since', `@${Math.floor(ms / 1000)}`, '-n', '200', '-o', 'short-iso', '--no-pager'],
        result: { stdout: 'the task history', stderr: '', exitCode: 0 },
      })
      return mock
    }

    it('a create stores the instant; an edit keeps it and the journal bound with it', async () => {
      const store = replicationTasks(dir)
      const systemctl = new MockExecutor()
      systemctl.addFixture({ command: SYSTEMCTL, result: { stdout: '', stderr: '', exitCode: 0 } })

      await store.put(systemctl, makeTask())
      const first = markedCreatedAt(await readFile(join(dir, serviceUnitName('nightly-media')), 'utf-8'))
      assert.ok(first, 'the create stores when the unit came into being')
      const firstMs = Date.parse(first)
      assert.equal(await store.readRecentJournal(boundedJournal(firstMs), 'nightly-media'), 'the task history')

      // The edit rewrites the files with an atomic rename (a NEW file birth) —
      // the task's own history must not restart with it.
      await new Promise(r => setTimeout(r, 10))
      await store.put(systemctl, makeTask({ schedule: '*-*-* 04:00:00' }))
      assert.equal(markedCreatedAt(await readFile(join(dir, serviceUnitName('nightly-media')), 'utf-8')), first)
      assert.equal(await store.readRecentJournal(boundedJournal(firstMs), 'nightly-media'), 'the task history')
    })
  })

  // --- status derivation ---------------------------------------------------
  describe('deriveTaskStatus (ZFS lag + systemd result mocked)', () => {
    function statusMock(opts: {
      source?: { name: string, txg: number, creation?: string }[]
      target?: { name: string, txg: number }[]
      active?: string
      result?: string
      nextUsec?: string
      /** Empty = systemd retains no run history for this unit (the F9 shape). */
      exitStamp?: string
      journal?: string
      lastTrigger?: string
    }): MockExecutor {
      const mock = new MockExecutor()
      mock.addFixture({ command: ZFS, args: zfsSnapshotDetailArgs('testpool/media'), result: { stdout: opts.source ? snapshotListJson('testpool/media', opts.source) : '', stderr: '', exitCode: 0 } })
      mock.addFixture({ command: ZFS, args: zfsSnapshotDetailArgs('backup/media'), result: { stdout: opts.target ? snapshotListJson('backup/media', opts.target) : '', stderr: '', exitCode: 0 } })
      // The timestamps are part of the argv since backup2.8: they are what
      // separates "systemd still holds this unit's history" from "systemd
      // unloaded it and is answering from defaults" (live-proof F9).
      const exitStamp = opts.exitStamp ?? 'Wed 2026-07-15 03:00:12 UTC'
      mock.addFixture({ command: SYSTEMCTL, args: ['show', serviceUnitName('nightly-media'), '-p', 'ActiveState,Result,ExecMainStatus,ExecMainExitTimestamp,InactiveEnterTimestamp'], result: { stdout: `ActiveState=${opts.active ?? 'inactive'}\nResult=${opts.result ?? 'success'}\nExecMainStatus=0\nExecMainExitTimestamp=${exitStamp}\nInactiveEnterTimestamp=${exitStamp}\n`, stderr: '', exitCode: 0 } })
      mock.addFixture({ command: SYSTEMCTL, args: ['show', timerUnitName('nightly-media'), '-p', 'NextElapseUSecRealtime,LastTriggerUSec'], result: { stdout: `NextElapseUSecRealtime=${opts.nextUsec ?? '0'}\nLastTriggerUSec=${opts.lastTrigger ?? ''}\n`, stderr: '', exitCode: 0 } })
      if (opts.journal !== undefined)
        mock.addFixture({ command: '/usr/bin/journalctl', args: ['-u', serviceUnitName('nightly-media'), '-n', '200', '-o', 'short-iso', '--no-pager'], result: { stdout: opts.journal, stderr: '', exitCode: 0 } })
      return mock
    }

    // taskstatus.1 wiring — the precedence is proven in unit-run-status.test.ts.
    it('after a reboot the runner\'s journal line answers the verdict', async () => {
      const journal = '2026-10-05T03:00:12+0000 pve anas-repl-nightly-media[910]: {"task":"testpool/media","result":{"sent":["s2"]}}'
      const st = await replicationTasks(NO_DIR).deriveStatus(statusMock({ exitStamp: '', journal }), makeTask())
      assert.equal(st.lastRunResult, 'success')
      assert.equal(st.lastRunNote, undefined)
    })

    it('after a reboot with only the timer stamp left → unknown with the note', async () => {
      const st = await replicationTasks(NO_DIR).deriveStatus(statusMock({ exitStamp: '', journal: '', lastTrigger: 'Mon 2026-10-05 03:00:00 UTC' }), makeTask())
      assert.equal(st.lastRunResult, 'unknown')
      assert.equal(st.lastRunNote, 'ran at 2026-10-05 03:00 UTC; result not retained across the reboot')
    })

    it('current: newest source snapshot is on the target → 0 behind', async () => {
      const mock = statusMock({
        source: [{ name: 's2', txg: 200, creation: 'Wed Jul 15 3:00 2026' }, { name: 's1', txg: 100, creation: 'Tue Jul 14 3:00 2026' }],
        target: [{ name: 's2', txg: 200 }, { name: 's1', txg: 100 }],
        result: 'success',
      })
      const st = await replicationTasks(NO_DIR).deriveStatus(mock, makeTask())
      assert.equal(st.lastReplicatedSnapshot, 's2')
      assert.equal(st.snapshotsBehind, 0)
      assert.equal(st.lastRunResult, 'success')
      assert.notEqual(st.lastReplicatedAt, null)
    })

    it('a DISABLED task whose history systemd collected reads `disabled` (F9)', async () => {
      // Same hole, same shared map: an inactive unit nothing references is
      // unloaded, and `systemctl show` answers from defaults (`Result=success`,
      // empty timestamps) — a success that never happened.
      const mock = statusMock({ result: 'success', exitStamp: '' })
      const st = await replicationTasks(NO_DIR).deriveStatus(mock, makeTask({ enabled: false }))
      assert.equal(st.lastRunResult, 'disabled')
      // The ENABLED twin of the same shape: the timer keeps the unit loaded,
      // so empty timestamps mean it has never fired — the default-valued
      // `Result=success` is a run that never happened. (ZFS is still the
      // authority for what actually replicated — untouched by either.)
      const enabled = await replicationTasks(NO_DIR).deriveStatus(statusMock({ result: 'success', exitStamp: '' }), makeTask())
      assert.equal(enabled.lastRunResult, 'never-run')
    })

    it('an ENABLED task that HAS run keeps its real result — its history is retained', async () => {
      const mock = statusMock({
        source: [{ name: 's1', txg: 100 }],
        target: [{ name: 's1', txg: 100 }],
        result: 'success',
      })
      const st = await replicationTasks(NO_DIR).deriveStatus(mock, makeTask())
      assert.equal(st.lastRunResult, 'success')
      assert.equal(st.snapshotsBehind, 0)
    })

    it('behind: target has the older snapshot only → 1 behind', async () => {
      const mock = statusMock({
        source: [{ name: 's2', txg: 200 }, { name: 's1', txg: 100 }],
        target: [{ name: 's1', txg: 100 }],
      })
      const st = await replicationTasks(NO_DIR).deriveStatus(mock, makeTask())
      assert.equal(st.lastReplicatedSnapshot, 's1')
      assert.equal(st.snapshotsBehind, 1)
    })

    it('⚠ an in-flight anas-backup-* transient does NOT make a current task look behind', async () => {
      // backup2.3: a snapshot-consistent backup takes a transient on the SOURCE
      // and destroys it in a `finally`. It is never replicated by design, so
      // counting it would report a healthy task as "1 behind" for the duration
      // of every backup run — and the count would then silently fix itself.
      const mock = statusMock({
        source: [
          { name: 'anas-backup-nightly-media-1756000000', txg: 300 },
          { name: 's2', txg: 200, creation: 'Wed Jul 15 3:00 2026' },
          { name: 's1', txg: 100 },
        ],
        target: [{ name: 's2', txg: 200 }, { name: 's1', txg: 100 }],
      })
      const st = await replicationTasks(NO_DIR).deriveStatus(mock, makeTask())
      assert.equal(st.lastReplicatedSnapshot, 's2')
      assert.equal(st.snapshotsBehind, 0)
    })

    it('never replicated: no common snapshot → all source snaps behind, null last', async () => {
      const mock = statusMock({
        source: [{ name: 's2', txg: 200 }, { name: 's1', txg: 100 }],
        target: [],
      })
      const st = await replicationTasks(NO_DIR).deriveStatus(mock, makeTask())
      assert.equal(st.lastReplicatedSnapshot, null)
      assert.equal(st.lastReplicatedAt, null)
      assert.equal(st.snapshotsBehind, 2)
    })

    it('source gone / no snapshots → nulls', async () => {
      const mock = statusMock({ source: undefined })
      const st = await replicationTasks(NO_DIR).deriveStatus(mock, makeTask())
      assert.equal(st.lastReplicatedSnapshot, null)
      assert.equal(st.snapshotsBehind, null)
    })

    it('systemd failure result → lastRunResult failure; running while active', async () => {
      const failed = await replicationTasks(NO_DIR).deriveStatus(statusMock({ source: [{ name: 's1', txg: 1 }], target: [], active: 'failed', result: 'exit-code' }), makeTask())
      assert.equal(failed.lastRunResult, 'failure')
      const running = await replicationTasks(NO_DIR).deriveStatus(statusMock({ source: [{ name: 's1', txg: 1 }], target: [], active: 'activating', result: '' }), makeTask())
      assert.equal(running.lastRunResult, 'running')
    })

    it('nextRunAt derived from NextElapseUSecRealtime (µs since epoch)', async () => {
      const usec = String(Date.UTC(2026, 6, 20, 2, 0, 0) * 1000)
      const st = await replicationTasks(NO_DIR).deriveStatus(statusMock({ source: [{ name: 's1', txg: 1 }], target: [{ name: 's1', txg: 1 }], nextUsec: usec }), makeTask())
      assert.equal(st.nextRunAt, '2026-07-20T02:00:00.000Z')
    })

    it('nextRunAt parses the HUMAN date string systemctl actually prints', async () => {
      // Verified live on PVE 9 / systemd 257: `systemctl show -p
      // NextElapseUSecRealtime` prints "Fri 2026-07-17 00:00:00 UTC", not µs.
      const st = await replicationTasks(NO_DIR).deriveStatus(statusMock({ source: [{ name: 's1', txg: 1 }], target: [{ name: 's1', txg: 1 }], nextUsec: 'Fri 2026-07-17 00:00:00 UTC' }), makeTask())
      assert.equal(st.nextRunAt, '2026-07-17T00:00:00.000Z')
    })

    it('nextRunAt null on n/a and infinity sentinels', async () => {
      for (const v of ['n/a', 'infinity', '0']) {
        const st = await replicationTasks(NO_DIR).deriveStatus(statusMock({ source: [{ name: 's1', txg: 1 }], target: [{ name: 's1', txg: 1 }], nextUsec: v }), makeTask())
        assert.equal(st.nextRunAt, null, `sentinel ${v}`)
      }
    })
  })

  // --- warnings ------------------------------------------------------------
  it('buildReplicationWarnings emits one replication warning per failed task', () => {
    const warnings = buildReplicationWarnings([
      { task: makeTask({ name: 'good' }), lastReplicatedSnapshot: 's', lastReplicatedAt: null, snapshotsBehind: 0, lastRunResult: 'success', nextRunAt: null },
      { task: makeTask({ name: 'bad' }), lastReplicatedSnapshot: null, lastReplicatedAt: null, snapshotsBehind: 3, lastRunResult: 'failure', nextRunAt: null },
    ])
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0].category, 'replication')
    assert.equal(warnings[0].level, 'warning')
    assert.equal(warnings[0].ref, 'bad')
    assert.match(warnings[0].message, /Replication task 'bad' last run failed/)
  })

  it('collectTaskStatuses reads the store and derives each task', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anas-units-'))
    try {
      const mock = new MockExecutor()
      mock.addFixture({ command: SYSTEMCTL, result: { stdout: '', stderr: '', exitCode: 0 } })
      mock.addFixture({ command: ZFS, result: { stdout: '', stderr: '', exitCode: 0 } })
      const store = replicationTasks(dir)
      await store.put(mock, makeTask({ name: 'a' }))
      await store.put(mock, makeTask({ name: 'b' }))
      // own.13 fold: the list door reads the store once and passes its items.
      const list = await store.list()
      assert.equal(list.code, 'ok')
      const statuses = await store.collectStatuses(mock, list.code === 'ok' ? list.items : [])
      assert.deepEqual(statuses.map(s => s.task.name).sort(), ['a', 'b'])
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
