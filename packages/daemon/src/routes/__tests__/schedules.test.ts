import type { Job, SnapshotScheduleStatus } from '@anas/shared'
import type { MockExecutor } from '../../executor/mock.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { RetentionBucket, SNAPSHOT_RETENTION_PRESETS, SnapshotSchedule } from '@anas/shared'
import { mockFixtures } from '../../fixtures/loader.js'
import { btrfsUsageArgs } from '../../parsers/btrfs-usage.js'
import { LVS_ARGS, VGS_ARGS } from '../../parsers/lvm-report.js'
import { mdadmDetailExportArgs } from '../../parsers/mdadm-detail.js'
import { MDSTAT_CAT_ARGS } from '../../parsers/mdstat.js'
import { createServer } from '../../server.js'
import { AHR_FINDMNT_ARGS, AHR_LSBLK_ARGS } from '../../services/ahr-topology.js'
import { parseServiceUnit, renderServiceUnit, renderTimerUnit } from '../../services/snapshot-schedule-units.js'
import { settleJobs } from './settle-jobs.js'

const CAT = '/usr/bin/cat'
const ZPOOL = '/usr/sbin/zpool'
const ZFS = '/usr/sbin/zfs'
const SYSTEMCTL = '/usr/bin/systemctl'
const JOURNALCTL = '/usr/bin/journalctl'
/** A readable-empty mdstat — a node with no md arrays, so no AHR pools (D12: an unreadable one is not "no pools"). */
const EMPTY_MDSTAT = { stdout: 'Personalities : [raid1]\nunused devices: <none>\n', stderr: '', exitCode: 0 }

const IDENTITY = {
  'x-anas-user': 'root@pam',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': randomUUID(),
}
const JSON_HEADERS = { ...IDENTITY, 'content-type': 'application/json' }

function zpoolListJson(names: string[]): string {
  const pools: Record<string, unknown> = {}
  for (const name of names)
    pools[name] = { name, state: 'ONLINE', properties: {} }
  return JSON.stringify({ pools })
}

function mockOf(server: ReturnType<typeof createServer>): MockExecutor {
  return (server as unknown as { executor: MockExecutor }).executor
}

async function waitForJob(server: ReturnType<typeof createServer>, id: string): Promise<Job> {
  for (let i = 0; i < 50; i++) {
    const res = await server.inject({ method: 'GET', url: `/v1/jobs/${id}`, headers: IDENTITY })
    const { job } = res.json() as { job: Job }
    if (job.status === 'completed' || job.status === 'failed')
      return job
    await new Promise(r => setTimeout(r, 10))
  }
  throw new Error(`Job ${id} did not finish`)
}

const SCHEDULE = {
  id: 'nightly-media',
  name: 'Nightly media',
  target: { kind: 'zfs' as const, dataset: 'testpool/media' },
  cadence: 'daily' as const,
  retention: { daily: 7 },
  recursive: false,
  enabled: true,
}

/**
 * ident.1 follow-up: every ZFS prune also reads the stamp WITH its source
 * (`zfs get -Hp -t snapshot … -o name,value,source anas:schedule`). Answer it
 * from the same rows: the 5th column is the stamp (`-` = unset), source local.
 */
function stampSources(mock: MockExecutor, dataset: string, recursive: boolean, listStdout: string): void {
  const stdout = listStdout.split('\n').filter(l => l.trim()).map((l) => {
    const c = l.split('\t')
    const v = (c[4] ?? '-').trim()
    return v === '-' ? `${c[0]}\t-\t-` : `${c[0]}\t${v}\tlocal`
  }).join('\n')
  mock.addFixture({
    command: ZFS,
    args: ['get', '-Hp', '-t', 'snapshot', ...(recursive ? ['-r'] : ['-d', '1']), '-o', 'name,value,source', 'anas:schedule', '--', dataset],
    result: { stdout, stderr: '', exitCode: 0 },
  })
}

describe('snapshot schedule routes (Epic 17.3/17.4)', () => {
  let server: ReturnType<typeof createServer>
  let dir: string
  let prevEnv: string | undefined

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-schedules-'))
    prevEnv = process.env.ANAS_SYSTEMD_DIR
    process.env.ANAS_SYSTEMD_DIR = dir
    server = createServer({ mock: true, logger: false })
    const mock = mockOf(server)
    mock.clearFixtures()
    mock.addFixture({ command: ZPOOL, args: ['list', '-j'], result: { stdout: zpoolListJson(['testpool']), stderr: '', exitCode: 0 } })
    // The boot probe (pvepool.1) is readable on the node this file models —
    // testpool has no bootfs, so the system rule stays inactive.
    mock.addFixture({ command: ZPOOL, args: ['get', '-H', '-o', 'name,value', 'bootfs'], result: { stdout: 'testpool\t-\n', stderr: '', exitCode: 0 } })
    // systemctl (daemon-reload/enable/disable/show) + zfs (list/snapshot/destroy):
    // command-only success. zfs list -t snapshot returns empty → prune no-ops.
    mock.addFixture({ command: SYSTEMCTL, result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: ZFS, result: { stdout: '', stderr: '', exitCode: 0 } })
    // journalctl backs the schedule DETAIL (last-run log) — command-only default.
    mock.addFixture({ command: JOURNALCTL, result: { stdout: 'recent snap output', stderr: '', exitCode: 0 } })
  })

  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(server)
    await server.close()
    await rm(dir, { recursive: true, force: true })
    if (prevEnv === undefined)
      delete process.env.ANAS_SYSTEMD_DIR
    else
      process.env.ANAS_SYSTEMD_DIR = prevEnv
  })

  async function create(payload: unknown = SCHEDULE) {
    return server.inject({ method: 'POST', url: '/v1/schedules', headers: JSON_HEADERS, payload: JSON.stringify(payload) })
  }

  it('POST creates a schedule → 202, writes the unit files with the embedded JSON', async () => {
    const res = await create()
    assert.equal(res.statusCode, 202)
    const done = await waitForJob(server, (res.json() as { job: { id: string } }).job.id)
    assert.equal(done.status, 'completed', JSON.stringify(done.error))

    const files = await readdir(dir)
    assert.ok(files.includes('anas-snap-nightly-media.service'))
    assert.ok(files.includes('anas-snap-nightly-media.timer'))
    // A body that omits `notify` (9.4) is STORED with the schema's default, so
    // the unit always spells the mode out rather than leaving it implicit.
    assert.deepEqual(
      parseServiceUnit(await readFile(join(dir, 'anas-snap-nightly-media.service'), 'utf-8')),
      { ...SCHEDULE, notify: 'on-failure' },
    )
    // The timer carries the cadence→OnCalendar translation.
    assert.match(await readFile(join(dir, 'anas-snap-nightly-media.timer'), 'utf-8'), /OnCalendar=daily/)
  })

  it('POST a duplicate id → 409', async () => {
    await waitForJob(server, (await create()).json().job.id)
    const res = await create()
    assert.equal(res.statusCode, 409)
    assert.match(res.json().error.message, /already exists/)
  })

  it('POST with an invalid body → 400', async () => {
    const res = await create({ ...SCHEDULE, cadence: 'fortnightly' })
    assert.equal(res.statusCode, 400)
    assert.match(res.json().error.message, /Invalid snapshot schedule/)
  })

  // cr.51 / review C1: the reviewer's end-to-end proof — a newline in the name
  // reached the unit's Description= and forged an ExecStartPre= directive run
  // as root. The schema (SingleLine) now answers 400 with its sentence, and no
  // unit file is ever written.
  it('POST a name with a newline → 400, no unit written', async () => {
    const res = await create({ ...SCHEDULE, name: 'x\n[Service]\nExecStartPre=/bin/touch /root/pwned' })
    assert.equal(res.statusCode, 400)
    assert.match(res.json().error.message, /Control characters are not allowed/)
    assert.deepEqual(await readdir(dir), [])
  })

  it('POST onto a non-existent pool → 400', async () => {
    const res = await create({ ...SCHEDULE, target: { kind: 'zfs', dataset: 'ghost/media' } })
    assert.equal(res.statusCode, 400)
    assert.match(res.json().error.message, /does not exist/)
  })

  it('POST without identity → 401', async () => {
    const res = await server.inject({ method: 'POST', url: '/v1/schedules', headers: { 'content-type': 'application/json' }, payload: JSON.stringify(SCHEDULE) })
    assert.equal(res.statusCode, 401)
  })

  it('GET lists derived statuses; GET :id returns the schedule; 404 for unknown', async () => {
    await waitForJob(server, (await create()).json().job.id)
    const list = await server.inject({ method: 'GET', url: '/v1/schedules' })
    assert.equal(list.statusCode, 200)
    const statuses = (list.json() as { data: SnapshotScheduleStatus[] }).data
    assert.equal(statuses.length, 1)
    assert.equal(statuses[0].schedule.id, 'nightly-media')

    const one = await server.inject({ method: 'GET', url: '/v1/schedules/nightly-media' })
    assert.equal(one.statusCode, 200)
    // GET :id is now the DETAIL shape (schedule nested, mirrors backup detail).
    assert.equal(one.json().data.schedule.name, 'Nightly media')

    const missing = await server.inject({ method: 'GET', url: '/v1/schedules/nope' })
    assert.equal(missing.statusCode, 404)
  })

  it('own.13 fold: a unit directory that cannot be listed answers 503, not an empty grid', async () => {
    // A FILE where the unit directory should be: the store cannot list it.
    await rm(dir, { recursive: true, force: true })
    await writeFile(dir, 'not a directory', 'utf-8')
    const res = await server.inject({ method: 'GET', url: '/v1/schedules' })
    assert.equal(res.statusCode, 503, res.body)
    assert.equal((res.json() as { error: { code: string } }).error.code, 'UNAVAILABLE')
    assert.match((res.json() as { error: { message: string } }).error.message, /could not be listed/)
  })

  it('own.13 change 5: GET names the schedule units it could not read, and omits the field when it could read them all', async () => {
    await waitForJob(server, (await create()).json().job.id)
    const clean = await server.inject({ method: 'GET', url: '/v1/schedules' })
    assert.equal((clean.json() as { unreadableSchedules?: unknown }).unreadableSchedules, undefined)

    await writeFile(join(dir, 'anas-snap-broken.service'), '[Unit]\nDescription=broken\n')
    const res = await server.inject({ method: 'GET', url: '/v1/schedules' })
    const body = res.json() as { data: SnapshotScheduleStatus[], unreadableSchedules?: { name: string, reason: string }[] }
    assert.equal(body.data.length, 1, 'the readable schedule still lists')
    // The name is the id the file name carries; the reason is the sentence the
    // schedule's kind gives its dashboard cards (one derivation).
    assert.deepEqual(body.unreadableSchedules, [{ name: 'broken', reason: 'no X-ANAS-Schedule marker' }])
  })

  /**
   * own.13 2b (C1/C4): the three states of a PRESENT `anas-snap-nightly-media`
   * unit that is not this schedule — unparseable, unreadable (a directory where
   * the file should be), and a stored id the file name contradicts.
   */
  async function plantUnusableUnit(state: 'no-marker' | 'unparseable' | 'unreadable' | 'name-mismatch'): Promise<string> {
    const path = join(dir, 'anas-snap-nightly-media.service')
    if (state === 'unreadable')
      await mkdir(path)
    else if (state === 'name-mismatch')
      await writeFile(path, renderServiceUnit(SnapshotSchedule.parse({ ...SCHEDULE, id: 'original', name: 'Original' })))
    else if (state === 'no-marker')
      await writeFile(path, '[Unit]\nDescription=broken\n')
    else
      await writeFile(path, '# X-ANAS-Schedule={not json\n')
    return path
  }

  it('own.13 2b C1: a create over a present unit ANAS cannot use refuses 409 naming the file, never overwrites', async () => {
    for (const [state, reason] of [
      ['no-marker', /no X-ANAS-Schedule marker/],
      ['unparseable', /its X-ANAS-Schedule JSON does not parse or validate/],
      ['unreadable', /\(EISDIR/],
      ['name-mismatch', /its X-ANAS-Schedule id 'original' does not match the file name/],
    ] as const) {
      const path = await plantUnusableUnit(state)
      const res = await create()
      assert.equal(res.statusCode, 409, `${state}: ${res.body}`)
      assert.equal(res.json().error.code, 'CONFLICT', state)
      const message = res.json().error.message as string
      assert.match(message, new RegExp(`A unit file for snapshot schedule 'nightly-media' already exists at ${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), state)
      assert.match(message, reason, state)
      assert.match(message, /ANAS will not overwrite it\. Fix or remove that file, then try again\./, state)
      // Nothing was written over it: the planted unit is still what is there,
      // and no timer was written beside it.
      assert.ok(!(await readdir(dir)).includes('anas-snap-nightly-media.timer'), `${state}: no timer was written`)
      await rm(path, { recursive: true, force: true })
    }
  })

  it('own.13 2b C4: a detail, edit and run of a present unit ANAS cannot use answer 503 naming the file', async () => {
    for (const [state, reason] of [
      ['no-marker', /no X-ANAS-Schedule marker/],
      ['unparseable', /its X-ANAS-Schedule JSON does not parse or validate/],
      ['unreadable', /\(EISDIR/],
      ['name-mismatch', /its X-ANAS-Schedule id 'original' does not match the file name/],
    ] as const) {
      const path = await plantUnusableUnit(state)
      const expected = new RegExp(`A unit file for snapshot schedule 'nightly-media' already exists at ${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)
      for (const [what, res] of [
        ['detail', await server.inject({ method: 'GET', url: '/v1/schedules/nightly-media' })],
        ['edit', await server.inject({ method: 'PUT', url: '/v1/schedules/nightly-media', headers: JSON_HEADERS, payload: JSON.stringify(SCHEDULE) })],
        ['run', await server.inject({ method: 'POST', url: '/v1/schedules/nightly-media/run', headers: IDENTITY })],
      ] as const) {
        assert.equal(res.statusCode, 503, `${state}/${what}: ${res.body}`)
        assert.equal(res.json().error.code, 'UNAVAILABLE', `${state}/${what}`)
        const message = res.json().error.message as string
        assert.match(message, expected, `${state}/${what}`)
        assert.match(message, reason, `${state}/${what}`)
        assert.match(message, /Fix or remove that file, then try again\./, `${state}/${what}`)
      }
      await rm(path, { recursive: true, force: true })
    }
  })

  it('own.13 2b: DELETE still removes a present unit ANAS cannot parse (the raw-text entry)', async () => {
    await plantUnusableUnit('unparseable')
    const res = await server.inject({ method: 'DELETE', url: '/v1/schedules/nightly-media', headers: IDENTITY })
    assert.equal(res.statusCode, 202, res.body)
    const done = await waitForJob(server, res.json().job.id)
    assert.equal(done.status, 'completed', JSON.stringify(done.error))
    assert.deepEqual(await readdir(dir), [])
  })

  it('GET :id detail surfaces the unit/timer text + recent journald + exit code', async () => {
    await waitForJob(server, (await create()).json().job.id)
    // Assert the EXACT journalctl args (mirrors backup.test.ts). The bound is
    // the store's created instant, written into the unit's marked JSON
    // (own.13 2b): the file birth would move on every atomic save, so the
    // store keeps the instant the schedule was created instead.
    const text = await readFile(join(dir, 'anas-snap-nightly-media.service'), 'utf-8')
    const line = text.split('\n').find(l => l.includes('X-ANAS-Schedule=')) ?? ''
    const createdAt = (JSON.parse(line.slice(line.indexOf('X-ANAS-Schedule=') + 'X-ANAS-Schedule='.length)) as { createdAt: string }).createdAt
    const since = `@${Math.floor(Date.parse(createdAt) / 1000)}`
    mockOf(server).addFixture({
      command: JOURNALCTL,
      args: ['-u', 'anas-snap-nightly-media.service', '--since', since, '-n', '200', '-o', 'short-iso', '--no-pager'],
      result: { stdout: 'snap run log line 1\nsnap run log line 2', stderr: '', exitCode: 0 },
    })

    const res = await server.inject({ method: 'GET', url: '/v1/schedules/nightly-media' })
    assert.equal(res.statusCode, 200)
    const d = res.json().data as {
      schedule: { id: string }
      lastRunResult: string
      lastRunExitCode: number | null
      unit: string
      timer: string
      journal?: string
    }
    assert.equal(d.schedule.id, 'nightly-media')
    // The units, verbatim: the service carries the embedded schedule JSON; the
    // timer carries the cadence→OnCalendar translation.
    assert.match(d.unit, /X-ANAS-Schedule=/)
    assert.match(d.timer, /OnCalendar=daily/)
    // The recent journald blob flows straight through from journalctl.
    assert.equal(d.journal, 'snap run log line 1\nsnap run log line 2')
    // Never run in this test (empty `systemctl show`) → exit code is null, not 0.
    assert.equal(d.lastRunResult, 'unknown')
    assert.equal(d.lastRunExitCode, null)
  })

  it('PUT toggles enabled (rewrites units); id mismatch → 400; unknown → 404', async () => {
    await waitForJob(server, (await create()).json().job.id)
    const put = await server.inject({ method: 'PUT', url: '/v1/schedules/nightly-media', headers: JSON_HEADERS, payload: JSON.stringify({ ...SCHEDULE, enabled: false }) })
    assert.equal(put.statusCode, 202)
    const done = await waitForJob(server, put.json().job.id)
    assert.equal(done.status, 'completed', JSON.stringify(done.error))
    assert.equal(parseServiceUnit(await readFile(join(dir, 'anas-snap-nightly-media.service'), 'utf-8'))?.enabled, false)

    const mismatch = await server.inject({ method: 'PUT', url: '/v1/schedules/nightly-media', headers: JSON_HEADERS, payload: JSON.stringify({ ...SCHEDULE, id: 'other' }) })
    assert.equal(mismatch.statusCode, 400)

    const unknown = await server.inject({ method: 'PUT', url: '/v1/schedules/ghost', headers: JSON_HEADERS, payload: JSON.stringify({ ...SCHEDULE, id: 'ghost' }) })
    assert.equal(unknown.statusCode, 404)
  })

  // ==========================================================================
  //  Target immutability (#40) — an edit changes POLICY, never the filesystem
  // ==========================================================================
  // Both target inventories the dialog reads are fail-open: a failed /pools or
  // /ahr answers []. An edit dialog that then fell back to "the first thing that
  // did answer" would repoint the schedule at a different filesystem. What a
  // schedule snapshots is part of its identity, exactly like its id — so the
  // daemon refuses to move it at all, however the request was built.

  it('PUT that moves the target dataset → 400, units untouched', async () => {
    await waitForJob(server, (await create()).json().job.id)
    const res = await server.inject({
      method: 'PUT',
      url: '/v1/schedules/nightly-media',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ ...SCHEDULE, target: { kind: 'zfs', dataset: 'testpool/other' } }),
    })
    assert.equal(res.statusCode, 400)
    assert.match(res.json().error.message, /targets zfs:testpool\/media/)
    assert.match(res.json().error.message, /cannot move it to zfs:testpool\/other/)
    assert.deepEqual(
      parseServiceUnit(await readFile(join(dir, 'anas-snap-nightly-media.service'), 'utf-8'))?.target,
      { kind: 'zfs', dataset: 'testpool/media' },
    )
  })

  it('PUT that flips the filesystem KIND → 400 (the #40 substitution, refused at the API)', async () => {
    await waitForJob(server, (await create()).json().job.id)
    const res = await server.inject({
      method: 'PUT',
      url: '/v1/schedules/nightly-media',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ ...SCHEDULE, target: { kind: 'ahr', pool: 'vault' } }),
    })
    assert.equal(res.statusCode, 400)
    assert.match(res.json().error.message, /cannot move it to ahr:vault/)
  })

  it('PUT keeping the same target still edits policy → 202', async () => {
    await waitForJob(server, (await create()).json().job.id)
    const res = await server.inject({
      method: 'PUT',
      url: '/v1/schedules/nightly-media',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ ...SCHEDULE, cadence: 'hourly', retention: { hourly: 24 } }),
    })
    assert.equal(res.statusCode, 202)
    await waitForJob(server, res.json().job.id)
    assert.equal(
      parseServiceUnit(await readFile(join(dir, 'anas-snap-nightly-media.service'), 'utf-8'))?.cadence,
      'hourly',
    )
  })

  // ==========================================================================
  //  cr5.rt — a schedule keeps what its retention says, on every cadence
  // ==========================================================================
  describe('the schedule\'s own retention bucket (cr5.rt)', () => {
    const weeklyRefusal = 'ANAS would keep only the newest snapshot this schedule takes: its retention keeps 0 weekly snapshots. '
      + 'Set "keep weekly" to how many to keep, or pick a retention preset.'

    it('a create with no count for its own bucket → 400 with the way out, nothing written', async () => {
      // The finding's shape: a weekly schedule on the old "36h / 30d / 12m".
      const res = await create({ ...SCHEDULE, cadence: 'weekly', retention: { hourly: 36, daily: 30, monthly: 12 } })
      assert.equal(res.statusCode, 400)
      assert.deepEqual(res.json().error, { code: 'VALIDATION_ERROR', message: weeklyRefusal })
      assert.deepEqual(await readdir(dir), [])
    })

    it('a create whose own bucket is 0 → 400; an own bucket of 1 is a choice → 202', async () => {
      const zero = await create({ ...SCHEDULE, cadence: 'weekly', retention: { weekly: 0, daily: 30 } })
      assert.equal(zero.statusCode, 400)
      assert.equal(zero.json().error.message, weeklyRefusal)
      const one = await create({ ...SCHEDULE, cadence: 'weekly', retention: { weekly: 1 } })
      assert.equal(one.statusCode, 202)
      assert.equal((await waitForJob(server, one.json().job.id)).status, 'completed')
    })

    it('every preset the dialog offers is accepted on its own cadence', async () => {
      for (const cadence of RetentionBucket.options) {
        for (const tier of ['minimal', 'balanced', 'aggressive'] as const) {
          const id = `p-${cadence}-${tier}`
          const res = await create({ ...SCHEDULE, id, cadence, retention: { [cadence]: SNAPSHOT_RETENTION_PRESETS[cadence][tier] } })
          assert.equal(res.statusCode, 202, `${id}: ${res.body}`)
          assert.equal((await waitForJob(server, res.json().job.id)).status, 'completed', id)
        }
      }
    })

    it('an update to a cadence its retention has no count for → 400, the unit untouched', async () => {
      await waitForJob(server, (await create()).json().job.id)
      const before = await readFile(join(dir, 'anas-snap-nightly-media.service'), 'utf-8')
      const res = await server.inject({ method: 'PUT', url: '/v1/schedules/nightly-media', headers: JSON_HEADERS, payload: JSON.stringify({ ...SCHEDULE, cadence: 'weekly' }) })
      assert.equal(res.statusCode, 400)
      assert.equal(res.json().error.message, weeklyRefusal)
      const zero = await server.inject({ method: 'PUT', url: '/v1/schedules/nightly-media', headers: JSON_HEADERS, payload: JSON.stringify({ ...SCHEDULE, retention: { daily: 0 } }) })
      assert.equal(zero.statusCode, 400)
      assert.match(zero.json().error.message, /keeps 0 daily snapshots/)
      assert.equal(await readFile(join(dir, 'anas-snap-nightly-media.service'), 'utf-8'), before)
    })

    it('a schedule ALREADY stored in that shape is listed with what it really keeps and the warning; nothing rewrites it', async () => {
      // Written as an older ANAS left it: the units are the store.
      const stored = SnapshotSchedule.parse({ ...SCHEDULE, id: 'old-weekly', cadence: 'weekly', retention: { hourly: 36, daily: 30, monthly: 12 } })
      await writeFile(join(dir, 'anas-snap-old-weekly.service'), renderServiceUnit(stored))
      await writeFile(join(dir, 'anas-snap-old-weekly.timer'), renderTimerUnit(stored))
      await waitForJob(server, (await create()).json().job.id)

      const list = await server.inject({ method: 'GET', url: '/v1/schedules' })
      const rows = (list.json() as { data: SnapshotScheduleStatus[] }).data
      const old = rows.find(r => r.schedule.id === 'old-weekly')
      assert.deepEqual(old?.schedule.retention, { hourly: 36, daily: 30, monthly: 12 }, 'shown as stored, never rewritten')
      assert.deepEqual(old?.keeps, {
        bucket: 'weekly',
        count: 1,
        ownBucket: 'unset',
        scope: 'schedule',
        warning: 'ANAS keeps only the newest snapshot this schedule takes: its retention keeps 0 weekly snapshots. '
          + 'Edit the schedule and set "keep weekly" to how many to keep, or pick a retention preset.',
      })
      const good = rows.find(r => r.schedule.id === 'nightly-media')
      assert.deepEqual(good?.keeps, { bucket: 'daily', count: 7, ownBucket: 'counted', scope: 'schedule' })

      // The detail says the same.
      const one = await server.inject({ method: 'GET', url: '/v1/schedules/old-weekly' })
      assert.equal(one.json().data.keeps.ownBucket, 'unset')
    })

    // Fold 1 (operator ruling 2026-12-05): on a Hybrid RAID pool (no stamp) a
    // count for another bucket prunes the pool's snapshots of that period,
    // other schedules' included. The review's case.
    const VAULT = { kind: 'ahr' as const, pool: 'vault' }
    const AHR_DAILY = { ...SCHEDULE, id: 'daily-vault', name: 'Daily vault', target: VAULT, retention: { daily: 30, hourly: 36 } }
    const AHR_HOURLY = { ...SCHEDULE, id: 'hourly-vault', name: 'Hourly vault', target: VAULT, cadence: 'hourly' as const, retention: { hourly: 48 } }
    const ahrRefusal = 'This daily schedule can set only "keep daily" on a Hybrid RAID pool. Remove "keep hourly". '
      + 'To keep hourly snapshots, create an hourly schedule on this pool. A Hybrid RAID pool does not record which schedule took a snapshot, so that count would prune other schedules\' snapshots.'

    async function storeUnits(raw: unknown): Promise<void> {
      const s = SnapshotSchedule.parse(raw)
      await writeFile(join(dir, `anas-snap-${s.id}.service`), renderServiceUnit(s))
      await writeFile(join(dir, `anas-snap-${s.id}.timer`), renderTimerUnit(s))
    }

    it('a Hybrid RAID create with a count for another bucket → 400 naming it, nothing written', async () => {
      const res = await create(AHR_DAILY)
      assert.equal(res.statusCode, 400)
      assert.deepEqual(res.json().error, { code: 'VALIDATION_ERROR', message: ahrRefusal })
      const zero = await create({ ...AHR_DAILY, retention: { daily: 30, hourly: 0 } })
      assert.equal(zero.statusCode, 400, 'a present 0 prunes the pool\'s whole bucket: refused too')
      assert.equal(zero.json().error.message, ahrRefusal)
      assert.deepEqual(await readdir(dir), [])
    })

    it('a Hybrid RAID update that adds another bucket → 400, both unit files byte-identical', async () => {
      await storeUnits({ ...AHR_DAILY, retention: { daily: 30 } })
      const service = await readFile(join(dir, 'anas-snap-daily-vault.service'), 'utf-8')
      const timer = await readFile(join(dir, 'anas-snap-daily-vault.timer'), 'utf-8')
      const res = await server.inject({ method: 'PUT', url: '/v1/schedules/daily-vault', headers: JSON_HEADERS, payload: JSON.stringify(AHR_DAILY) })
      assert.equal(res.statusCode, 400)
      assert.equal(res.json().error.message, ahrRefusal)
      assert.equal(await readFile(join(dir, 'anas-snap-daily-vault.service'), 'utf-8'), service)
      assert.equal(await readFile(join(dir, 'anas-snap-daily-vault.timer'), 'utf-8'), timer)
    })

    it('every preset passes the retention door on a Hybrid RAID target (the next check, the pool read, answers)', async () => {
      // A readable node with no md arrays: the target check's own 400 proves
      // the retention gate let the body through.
      mockOf(server).addFixture({ command: CAT, args: [...MDSTAT_CAT_ARGS], result: EMPTY_MDSTAT })
      for (const cadence of RetentionBucket.options) {
        for (const tier of ['minimal', 'balanced', 'aggressive'] as const) {
          const res = await create({ ...AHR_DAILY, id: `a-${cadence}-${tier}`, cadence, retention: { [cadence]: SNAPSHOT_RETENTION_PRESETS[cadence][tier] } })
          assert.equal(res.statusCode, 400, `${cadence}/${tier}`)
          assert.match(res.json().error.message, /AHR pool 'vault' not found/, `${cadence}/${tier}`)
        }
      }
    })

    it('a ZFS create with counts for other buckets is accepted (they keep none of what it takes)', async () => {
      const res = await create({ ...SCHEDULE, retention: { daily: 30, hourly: 36, monthly: 12 } })
      assert.equal(res.statusCode, 202, res.body)
      assert.equal((await waitForJob(server, res.json().job.id)).status, 'completed')
    })

    it('a Hybrid RAID schedule ALREADY stored in that shape is listed as stored, its row and its sibling\'s say what it does', async () => {
      await storeUnits(AHR_DAILY)
      await storeUnits(AHR_HOURLY)
      const rows = ((await server.inject({ method: 'GET', url: '/v1/schedules' })).json() as { data: SnapshotScheduleStatus[] }).data
      const d = rows.find(r => r.schedule.id === 'daily-vault')
      const h = rows.find(r => r.schedule.id === 'hourly-vault')
      assert.deepEqual(d?.schedule.retention, { daily: 30, hourly: 36 }, 'never rewritten')
      assert.deepEqual(d?.keeps?.notices?.map(n => n.code), ['prunes-other-schedules'])
      assert.deepEqual(h?.keeps?.notices?.map(n => n.code), ['pruned-by-other-schedule'])
      assert.equal(h?.keeps?.scope, 'pool', 'a Hybrid RAID count is the pool\'s')
      assert.match(h?.keeps?.notices?.[0].warning ?? '', /^Schedule 'Daily vault' also prunes this pool's hourly snapshots: .* so each run of 'Daily vault' leaves at most 36\./)
      // The detail reads the list too, and says the same.
      const one = await server.inject({ method: 'GET', url: '/v1/schedules/hourly-vault' })
      assert.deepEqual(one.json().data.keeps.notices.map((n: { code: string }) => n.code), ['pruned-by-other-schedule'])
    })

    // ------------------------------------------------------------------
    //  Fold 4 (operator ruling 2026-12-06): Disable is never refused for a
    //  retention the operator did not change. The panel's Enable/Disable PUTs
    //  the stored schedule whole with only `enabled` flipped, so a schedule
    //  stored before this rule with a refused retention must still switch off.
    // ------------------------------------------------------------------
    const OLD_WEEKLY = { ...SCHEDULE, id: 'old-weekly', cadence: 'weekly' as const, retention: { hourly: 36, daily: 30, monthly: 12 } }
    const AHR0 = { kind: 'ahr' as const, pool: 'ahr0' }
    const AHR0_DAILY = { ...SCHEDULE, id: 'daily-ahr0', name: 'Daily ahr0', target: AHR0, retention: { daily: 30, hourly: 36 } }

    async function putSchedule(id: string, payload: unknown) {
      return server.inject({ method: 'PUT', url: `/v1/schedules/${id}`, headers: JSON_HEADERS, payload: JSON.stringify(payload) })
    }

    /**
     * Re-arm the live Hybrid RAID topology on the cleared mock (the stage-0
     * `ahr0` pool, the same bytes the mock server replays), with the §12
     * subvolume-layout mount — the stored findmnt fixture mounts `subvol=/`
     * (flat), which the target check refuses for snapshots.
     */
    function armAhr0(): void {
      const mock = mockOf(server)
      mock.addFixture({ command: CAT, args: [...MDSTAT_CAT_ARGS], result: mockFixtures.ahrMdstat() })
      mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md127'), result: mockFixtures.ahrMdadmExportR1() })
      mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md126'), result: mockFixtures.ahrMdadmExportR2() })
      mock.addFixture({ command: '/usr/bin/lsblk', args: [...AHR_LSBLK_ARGS], result: mockFixtures.ahrLsblk() })
      mock.addFixture({ command: '/usr/bin/ls', args: ['-la', '/dev/disk/by-id/'], result: mockFixtures.diskByIdListing() })
      mock.addFixture({ command: '/usr/sbin/vgs', args: [...VGS_ARGS], result: mockFixtures.ahrVgs() })
      mock.addFixture({ command: '/usr/sbin/pvs', result: { stdout: JSON.stringify({ report: [{ pv: [] }] }), stderr: '', exitCode: 0 } })
      mock.addFixture({ command: '/usr/sbin/lvs', args: [...LVS_ARGS], result: mockFixtures.ahrLvs() })
      const layoutMount = { filesystems: [
        { target: '/', source: '/dev/sda1', fstype: 'ext4', options: 'rw,relatime,errors=remount-ro' },
        { target: '/mnt/anas-ahr/ahr0', source: '/dev/mapper/ahr0-ahr0--vol', fstype: 'btrfs', options: 'rw,relatime,space_cache=v2,subvolid=256,subvol=/@data' },
      ] }
      mock.addFixture({ command: '/usr/bin/findmnt', args: [...AHR_FINDMNT_ARGS], result: { stdout: JSON.stringify(layoutMount), stderr: '', exitCode: 0 } })
      mock.addFixture({ command: '/usr/bin/btrfs', args: btrfsUsageArgs('/mnt/anas-ahr/ahr0'), result: mockFixtures.ahrBtrfsUsage() })
    }

    it('fold 4: disabling a stored ZFS schedule whose own bucket has no count → 202, the retention stored as it was', async () => {
      await storeUnits(OLD_WEEKLY)
      const res = await putSchedule('old-weekly', { ...OLD_WEEKLY, enabled: false })
      assert.equal(res.statusCode, 202, res.body)
      assert.equal((await waitForJob(server, res.json().job.id)).status, 'completed')
      const unit = parseServiceUnit(await readFile(join(dir, 'anas-snap-old-weekly.service'), 'utf-8'))
      assert.equal(unit?.enabled, false)
      assert.deepEqual(unit?.retention, { hourly: 36, daily: 30, monthly: 12 }, 'never rewritten')
    })

    it('fold 4: disabling a stored Hybrid RAID schedule with a count for another bucket → 202', async () => {
      armAhr0()
      await storeUnits(AHR0_DAILY)
      const res = await putSchedule('daily-ahr0', { ...AHR0_DAILY, enabled: false })
      assert.equal(res.statusCode, 202, res.body)
      assert.equal((await waitForJob(server, res.json().job.id)).status, 'completed')
      const unit = parseServiceUnit(await readFile(join(dir, 'anas-snap-daily-ahr0.service'), 'utf-8'))
      assert.equal(unit?.enabled, false)
      assert.deepEqual(unit?.retention, { daily: 30, hourly: 36 }, 'never rewritten')
    })

    it('fold 4: enabling a stored bad schedule answers the same 400 as today — the exemption is only for a disable', async () => {
      await storeUnits({ ...OLD_WEEKLY, enabled: false })
      const zfs = await putSchedule('old-weekly', OLD_WEEKLY)
      assert.equal(zfs.statusCode, 400)
      assert.equal(zfs.json().error.message, weeklyRefusal)

      await storeUnits({ ...AHR0_DAILY, enabled: false })
      const ahr = await putSchedule('daily-ahr0', AHR0_DAILY)
      assert.equal(ahr.statusCode, 400)
      assert.equal(ahr.json().error.message, ahrRefusal)
    })

    it('fold 4: a PUT that disables AND changes the retention or cadence to a refused one → 400, the unit untouched', async () => {
      await storeUnits(OLD_WEEKLY)
      const before = await readFile(join(dir, 'anas-snap-old-weekly.service'), 'utf-8')
      const res = await putSchedule('old-weekly', { ...OLD_WEEKLY, enabled: false, retention: { daily: 30, monthly: 12 } })
      assert.equal(res.statusCode, 400)
      assert.equal(res.json().error.message, weeklyRefusal)
      assert.equal(await readFile(join(dir, 'anas-snap-old-weekly.service'), 'utf-8'), before)

      // The cadence half on the Hybrid RAID shape: the same retention under a
      // cadence that makes its daily count prune the pool's daily set.
      await storeUnits(AHR0_DAILY)
      const cad = await putSchedule('daily-ahr0', { ...AHR0_DAILY, enabled: false, cadence: 'hourly' })
      assert.equal(cad.statusCode, 400)
      assert.match(cad.json().error.message, /This hourly schedule can set only "keep hourly" on a Hybrid RAID pool\. Remove "keep daily"\./)
    })

    it('fold 4: an already-disabled bad schedule edited only in name and notify stays writable → 202', async () => {
      await storeUnits({ ...OLD_WEEKLY, enabled: false })
      const zfs = await putSchedule('old-weekly', { ...OLD_WEEKLY, enabled: false, name: 'Renamed weekly', notify: 'always' })
      assert.equal(zfs.statusCode, 202, zfs.body)
      assert.equal((await waitForJob(server, zfs.json().job.id)).status, 'completed')
      const unit = parseServiceUnit(await readFile(join(dir, 'anas-snap-old-weekly.service'), 'utf-8'))
      assert.equal(unit?.name, 'Renamed weekly')
      assert.equal(unit?.notify, 'always')
      assert.deepEqual(unit?.retention, { hourly: 36, daily: 30, monthly: 12 })

      armAhr0()
      await storeUnits({ ...AHR0_DAILY, enabled: false })
      const ahr = await putSchedule('daily-ahr0', { ...AHR0_DAILY, enabled: false, notify: 'always' })
      assert.equal(ahr.statusCode, 202, ahr.body)
      assert.equal((await waitForJob(server, ahr.json().job.id)).status, 'completed')
    })

    it('fold 4: a create is unchanged — a disabled bad body is still refused, nothing written', async () => {
      const zfs = await create({ ...OLD_WEEKLY, enabled: false })
      assert.equal(zfs.statusCode, 400)
      assert.equal(zfs.json().error.message, weeklyRefusal)
      const ahr = await create({ ...AHR0_DAILY, enabled: false })
      assert.equal(ahr.statusCode, 400)
      assert.equal(ahr.json().error.message, ahrRefusal)
      assert.deepEqual(await readdir(dir), [])
    })

    it('fold 4 order: a bad-retention PUT for a schedule that does not exist answers the guard 404', async () => {
      const res = await putSchedule('ghost', { ...OLD_WEEKLY, id: 'ghost' })
      assert.equal(res.statusCode, 404)
    })

    it('fold 4 order: the target-move 400 comes before the retention refusal', async () => {
      await waitForJob(server, (await create()).json().job.id)
      const res = await putSchedule('nightly-media', {
        ...SCHEDULE,
        enabled: false,
        target: { kind: 'zfs', dataset: 'testpool/other' },
        cadence: 'weekly',
        retention: {},
      })
      assert.equal(res.statusCode, 400)
      assert.match(res.json().error.message, /cannot move it to zfs:testpool\/other/)
    })
  })

  it('POST onto an AHR pool that live topology does not list → 400 (fail-open inventory never creates)', async () => {
    // A READABLE-empty AHR topology — the UI's fail-open loader shows exactly
    // this as an empty list. An UNREADABLE topology is not this (D12: it must
    // fail loud, never claim a pool the reader could not see is absent).
    mockOf(server).addFixture({ command: CAT, args: [...MDSTAT_CAT_ARGS], result: EMPTY_MDSTAT })
    const res = await create({ ...SCHEDULE, id: 'ahr-sched', target: { kind: 'ahr', pool: 'vault' } })
    assert.equal(res.statusCode, 400)
    assert.match(res.json().error.message, /AHR pool 'vault' not found/)
  })

  it('DELETE removes the units → 202; unknown → 404', async () => {
    await waitForJob(server, (await create()).json().job.id)
    const del = await server.inject({ method: 'DELETE', url: '/v1/schedules/nightly-media', headers: IDENTITY })
    assert.equal(del.statusCode, 202)
    await waitForJob(server, del.json().job.id)
    assert.deepEqual(await readdir(dir), [])

    const again = await server.inject({ method: 'DELETE', url: '/v1/schedules/nightly-media', headers: IDENTITY })
    assert.equal(again.statusCode, 404)
  })

  it('a delete that could not remove a unit file fails the job and names the file', async () => {
    await waitForJob(server, (await create()).json().job.id)
    // An artifact ANAS did not create: a directory where the service belongs.
    const servicePath = join(dir, 'anas-snap-nightly-media.service')
    await rm(servicePath)
    await mkdir(servicePath)
    const del = await server.inject({ method: 'DELETE', url: '/v1/schedules/nightly-media', headers: IDENTITY })
    assert.equal(del.statusCode, 202)
    const done = await waitForJob(server, del.json().job.id)
    assert.equal(done.status, 'failed')
    assert.match(String(done.error?.message), /ANAS could not remove .*anas-snap-nightly-media\.service \(EISDIR\)\. Remove it by hand to finish deleting the schedule\./)
    assert.equal((await stat(servicePath)).isDirectory(), true, 'the directory is still there')
  })

  it('POST :id/run fires take+prune → 202 job whose result is the take outcome', async () => {
    await waitForJob(server, (await create()).json().job.id)
    const run = await server.inject({ method: 'POST', url: '/v1/schedules/nightly-media/run', headers: JSON_HEADERS, payload: '{}' })
    assert.equal(run.statusCode, 202)
    const done = await waitForJob(server, run.json().job.id)
    assert.equal(done.status, 'completed', JSON.stringify(done.error))
    const result = done.result as { schedule: string, taken: string, pruned: string[], skippedHeld: string[] }
    assert.equal(result.schedule, 'nightly-media')
    assert.match(result.taken, /^anas-daily-\d{4}-\d{2}-\d{2}T\d{6}Z$/)
    assert.deepEqual(result.pruned, [])
    assert.equal((result as { prunedCount?: number }).prunedCount, 0)
    assert.equal((result as { heldCount?: number }).heldCount, 0)
    assert.deepEqual(result.skippedHeld, [])
    // The take issued a `zfs snapshot testpool/media@anas-daily-…`.
    const snapCall = mockOf(server).calls.find(c => c.args[0] === 'snapshot')
    assert.ok(snapCall && snapCall.args.some(a => a.startsWith('testpool/media@anas-daily-')))
  })

  it('POST :id/run on an unknown schedule → 404', async () => {
    const res = await server.inject({ method: 'POST', url: '/v1/schedules/ghost/run', headers: JSON_HEADERS, payload: '{}' })
    assert.equal(res.statusCode, 404)
  })

  // --- pvepool.1 review fixes: the RUN-TIME re-check -----------------------
  //
  // The create guard asks storage.cfg once, at create/update. Ownership is
  // LIVE — PVE can claim a dataset afterwards — and the timer's runner
  // (snapshot-task.js) POSTs /run, so the run job re-asks: a target PVE
  // claimed after the schedule was written FAILS the run with the reason
  // (the job error, and 9.4's notification error), never a silent skip.
  const CLAIM = 'zfspool: local-zfs\n\tpool testpool\n\tcontent images,rootdir\n\n'
  const CLAIM_NESTED = 'zfspool: local-zfs\n\tpool testpool/x/data\n\tcontent images,rootdir\n\n'

  /** Point ANAS_STORAGE_CFG at `text` (or an ABSENT path when null); restore thunk. */
  async function storageCfg(text: string | null): Promise<{ cfg: string, restore: () => Promise<void> }> {
    const dir = await mkdtemp(join(tmpdir(), 'anas-sched-pve-'))
    const prev = process.env.ANAS_STORAGE_CFG
    const cfg = join(dir, 'storage.cfg')
    process.env.ANAS_STORAGE_CFG = text === null ? join(dir, 'absent-storage.cfg') : cfg
    if (text !== null)
      await writeFile(cfg, text, 'utf8')
    return {
      cfg,
      restore: async () => {
        if (prev === undefined)
          delete process.env.ANAS_STORAGE_CFG
        else
          process.env.ANAS_STORAGE_CFG = prev
        await rm(dir, { recursive: true, force: true })
      },
    }
  }

  it('a run re-asks ownership: a target PVE claimed AFTER creation fails the run with the reason', async () => {
    const { cfg, restore } = await storageCfg(null)
    try {
      // Created while storage.cfg does not claim testpool (fail-open).
      const created = await create({
        ...SCHEDULE,
        id: 'nightly-vm',
        target: { kind: 'zfs', dataset: 'testpool/vm-100-disk-0' },
      })
      assert.equal(created.statusCode, 202)
      // The create is a JOB: its unit write must land before the run is posted
      // (a run posted first answered 404 under load — a test race, not a door).
      await waitForJob(server, (created.json() as { job: { id: string } }).job.id)

      // PVE claims testpool — the fixture storage.cfg is written AFTER the
      // schedule exists. The timer's next fire (or a Run Now) must refuse.
      await writeFile(cfg, CLAIM, 'utf8')
      process.env.ANAS_STORAGE_CFG = cfg
      const run = await server.inject({ method: 'POST', url: '/v1/schedules/nightly-vm/run', headers: JSON_HEADERS, payload: '{}' })
      assert.equal(run.statusCode, 202)
      const done = await waitForJob(server, run.json().job.id)
      assert.equal(done.status, 'failed')
      // The refusal names the storage AND the dataset — and it is a REFUSAL,
      // not a take that happened to fail: no snapshot command was issued.
      assert.match(done.error!.message, /local-zfs/)
      assert.match(done.error!.message, /testpool\/vm-100-disk-0/)
      assert.equal(mockOf(server).calls.some(c => c.args[0] === 'snapshot'), false)
    }
    finally {
      await restore()
    }
  })

  it('a RECURSIVE run re-asks descendants: a child claimed after creation fails the run', async () => {
    const { cfg, restore } = await storageCfg(null)
    try {
      // Recursive over testpool/x, created while nothing is claimed; the
      // create-side descendant read (`zfs list -r`) falls through to the
      // command-only zfs success → empty → nothing owned → allowed.
      const created = await create({
        ...SCHEDULE,
        id: 'nightly-x',
        target: { kind: 'zfs', dataset: 'testpool/x' },
        recursive: true,
      })
      assert.equal(created.statusCode, 202)
      // The create is a JOB: its unit write must land before the run is posted
      // (a run posted first answered 404 under load — a test race, not a door).
      await waitForJob(server, (created.json() as { job: { id: string } }).job.id)

      // A storage is registered on the NESTED path testpool/x/data — its
      // subtree is PVE's, the schedule's target above it is not.
      await writeFile(cfg, CLAIM_NESTED, 'utf8')
      process.env.ANAS_STORAGE_CFG = cfg
      const mock = mockOf(server)
      mock.addFixture({
        command: ZFS,
        args: ['list', '-H', '-o', 'name', '-r', '-t', 'filesystem,volume', '--', 'testpool/x'],
        result: { stdout: 'testpool/x\ntestpool/x/data\ntestpool/x/data/vm-100-disk-0\n', stderr: '', exitCode: 0 },
      })

      const run = await server.inject({ method: 'POST', url: '/v1/schedules/nightly-x/run', headers: JSON_HEADERS, payload: '{}' })
      assert.equal(run.statusCode, 202)
      const done = await waitForJob(server, run.json().job.id)
      assert.equal(done.status, 'failed')
      assert.match(done.error!.message, /local-zfs/)
      assert.match(done.error!.message, /testpool\/x\/data/)
      assert.equal(mock.calls.some(c => c.args[0] === 'snapshot'), false)
    }
    finally {
      await restore()
    }
  })

  // ==========================================================================
  //  Run notifications (story 9.4) — the per-schedule mode, one emission point
  // ==========================================================================
  // A timer fire and a UI Run Now both reach the daemon's run job, so that job
  // is where the notification is emitted — one site, both triggers. The mode is
  // the SCHEDULE's own (`notify`, riding the unit JSON): the default
  // `on-failure` keeps a healthy hourly schedule silent (17.7's policy), and the
  // opt-in `always` mails the take/prune receipt too.

  const PERL = '/usr/bin/perl'

  /** Every PVE notification the fire emitted (template, severity, title, body). */
  function notifications(mock: MockExecutor): { perl: string, severity: string, title: string, body: string }[] {
    return mock.calls
      .filter(c => c.command === PERL)
      .map(c => ({ perl: c.args[1], severity: c.args[2], title: c.args[3], body: c.args[4] }))
  }

  /** Re-arm the fixtures with perl allowed, and (optionally) a failing zfs. */
  function armNotify(opts: { zfs?: { stderr: string, exitCode: number }, perlExit?: number } = {}): MockExecutor {
    const mock = mockOf(server)
    mock.clearFixtures()
    mock.addFixture({ command: PERL, result: { stdout: '', stderr: '', exitCode: opts.perlExit ?? 0 } })
    mock.addFixture({ command: SYSTEMCTL, result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: JOURNALCTL, result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({
      command: ZFS,
      result: opts.zfs
        ? { stdout: '', stderr: opts.zfs.stderr, exitCode: opts.zfs.exitCode }
        : { stdout: '', stderr: '', exitCode: 0 },
    })
    return mock
  }

  it('a FAILED fire notifies `error` through the anas-snapshot template, error verbatim', async () => {
    await waitForJob(server, (await create()).json().job.id)
    const failure = 'cannot create snapshot \'testpool/media@anas-daily-x\': out of space'
    const mock = armNotify({ zfs: { stderr: failure, exitCode: 1 } })
    const run = await server.inject({ method: 'POST', url: '/v1/schedules/nightly-media/run', headers: JSON_HEADERS, payload: '{}' })
    const done = await waitForJob(server, run.json().job.id)
    assert.equal(done.status, 'failed')
    const sent = notifications(mock)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].severity, 'error')
    assert.match(sent[0].title, /snapshot schedule 'Nightly media' FAILED/)
    assert.match(sent[0].body, /Target:\s+ZFS dataset testpool\/media/)
    assert.match(sent[0].body, /Cadence:\s+daily/)
    assert.ok(sent[0].body.includes(failure))
    // Snapshot events carry their own template + matcher type.
    assert.ok(sent[0].perl.includes('anas-snapshot'))
  })

  it('a SUCCESSFUL fire is silent on the DEFAULT mode — healthy schedules never mail', async () => {
    // SCHEDULE carries no `notify`, so the schema's `on-failure` applies: the
    // behaviour 9.4 first shipped, unchanged by the arrival of the knob.
    await waitForJob(server, (await create()).json().job.id)
    const mock = armNotify()
    const run = await server.inject({ method: 'POST', url: '/v1/schedules/nightly-media/run', headers: JSON_HEADERS, payload: '{}' })
    assert.equal((await waitForJob(server, run.json().job.id)).status, 'completed')
    assert.deepEqual(notifications(mock), [])
  })

  it('an `always` schedule mails a SUCCESSFUL fire as `info`, with the take/prune receipt', async () => {
    await waitForJob(server, (await create({ ...SCHEDULE, notify: 'always' })).json().job.id)
    const mock = armNotify()
    const run = await server.inject({ method: 'POST', url: '/v1/schedules/nightly-media/run', headers: JSON_HEADERS, payload: '{}' })
    assert.equal((await waitForJob(server, run.json().job.id)).status, 'completed')
    const sent = notifications(mock)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].severity, 'info')
    assert.match(sent[0].title, /snapshot schedule 'Nightly media' succeeded/)
    assert.match(sent[0].body, /Result:\s+success/)
    assert.match(sent[0].body, /Snapshot:\s+anas-daily-/)
    assert.match(sent[0].body, /Pruned:\s+0 destroyed/)
    assert.ok(sent[0].perl.includes('anas-snapshot'))
  })

  it('an `always` schedule still mails a FAILED fire as `error`', async () => {
    await waitForJob(server, (await create({ ...SCHEDULE, notify: 'always' })).json().job.id)
    const mock = armNotify({ zfs: { stderr: 'out of space', exitCode: 1 } })
    const run = await server.inject({ method: 'POST', url: '/v1/schedules/nightly-media/run', headers: JSON_HEADERS, payload: '{}' })
    assert.equal((await waitForJob(server, run.json().job.id)).status, 'failed')
    const sent = notifications(mock)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].severity, 'error')
  })

  it('the mode round-trips through the unit store — an edit that sets it sticks', async () => {
    await waitForJob(server, (await create()).json().job.id)
    const put = await server.inject({
      method: 'PUT',
      url: '/v1/schedules/nightly-media',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ ...SCHEDULE, notify: 'always' }),
    })
    await waitForJob(server, put.json().job.id)
    const detail = await server.inject({ method: 'GET', url: '/v1/schedules/nightly-media' })
    assert.equal(detail.json().data.schedule.notify, 'always')
  })

  it('a notification that cannot be delivered leaves the failed job exactly as it was', async () => {
    await waitForJob(server, (await create()).json().job.id)
    const mock = armNotify({ zfs: { stderr: 'dataset is busy', exitCode: 1 }, perlExit: 255 })
    const run = await server.inject({ method: 'POST', url: '/v1/schedules/nightly-media/run', headers: JSON_HEADERS, payload: '{}' })
    const done = await waitForJob(server, run.json().job.id)
    assert.equal(done.status, 'failed')
    assert.match(done.error?.message ?? '', /dataset is busy/)
    assert.equal(notifications(mock).length, 1)
  })
  // --- PVE footprint ownership (story pvepool.1) ---------------------------
  describe('schedule targets and the PVE footprint (pvepool.1)', () => {
    it('a sibling dataset of a PVE pool IS schedulable — the pool itself is never the question', async () => {
      const cfgdir = await mkdtemp(join(tmpdir(), 'anas-sched-pve-'))
      const prevCfg = process.env.ANAS_STORAGE_CFG
      await writeFile(join(cfgdir, 'storage.cfg'), 'zfspool: local-zfs\n\tpool testpool\n\tcontent images,rootdir\n\n', 'utf8')
      process.env.ANAS_STORAGE_CFG = join(cfgdir, 'storage.cfg')
      try {
        const res = await create()
        assert.equal(res.statusCode, 202)
        const done = await waitForJob(server, (res.json() as { job: { id: string } }).job.id)
        assert.equal(done.status, 'completed', JSON.stringify(done.error))
      }
      finally {
        await rm(cfgdir, { recursive: true, force: true })
        if (prevCfg === undefined)
          delete process.env.ANAS_STORAGE_CFG
        else
          process.env.ANAS_STORAGE_CFG = prevCfg
      }
    })

    it('a schedule ON the storage root is refused — the recursive sweep would hit guest zvols', async () => {
      const cfgdir = await mkdtemp(join(tmpdir(), 'anas-sched-pve-'))
      const prevCfg = process.env.ANAS_STORAGE_CFG
      await writeFile(join(cfgdir, 'storage.cfg'), 'zfspool: local-zfs\n\tpool testpool\n\tcontent images,rootdir\n\n', 'utf8')
      process.env.ANAS_STORAGE_CFG = join(cfgdir, 'storage.cfg')
      try {
        // The sentence names the storage AND the dataset — never "this pool".
        const res = await create({ ...SCHEDULE, target: { kind: 'zfs', dataset: 'testpool' } })
        assert.equal(res.statusCode, 409)
        assert.equal(res.json().error.code, 'PVE_MANAGED')
        const msg = (res.json() as { error: { message: string } }).error.message
        assert.match(msg, /local-zfs/)
        assert.match(msg, /testpool as a storage root/)
      }
      finally {
        await rm(cfgdir, { recursive: true, force: true })
        if (prevCfg === undefined)
          delete process.env.ANAS_STORAGE_CFG
        else
          process.env.ANAS_STORAGE_CFG = prevCfg
      }
    })

    it('a schedule ON a guest volume is refused with the ownership reason', async () => {
      const cfgdir = await mkdtemp(join(tmpdir(), 'anas-sched-pve-'))
      const prevCfg = process.env.ANAS_STORAGE_CFG
      await writeFile(join(cfgdir, 'storage.cfg'), 'zfspool: local-zfs\n\tpool testpool\n\tcontent images,rootdir\n\n', 'utf8')
      process.env.ANAS_STORAGE_CFG = join(cfgdir, 'storage.cfg')
      try {
        const res = await create({ ...SCHEDULE, target: { kind: 'zfs', dataset: 'testpool/vm-100-disk-0' } })
        assert.equal(res.statusCode, 409)
        assert.equal(res.json().error.code, 'PVE_MANAGED')
        const msg = (res.json() as { error: { message: string } }).error.message
        assert.match(msg, /guest volume/)
        assert.match(msg, /testpool\/vm-100-disk-0/)
      }
      finally {
        await rm(cfgdir, { recursive: true, force: true })
        if (prevCfg === undefined)
          delete process.env.ANAS_STORAGE_CFG
        else
          process.env.ANAS_STORAGE_CFG = prevCfg
      }
    })

    // pvepool.1 review fix 2: a RECURSIVE schedule over an unowned parent with
    // an OWNED DESCENDANT (the storage registered on the nested path
    // `testpool/x/data`) is refused with the descendant named.
    it('a RECURSIVE schedule over an unowned parent with an owned descendant is refused', async () => {
      const cfgdir = await mkdtemp(join(tmpdir(), 'anas-sched-pve-'))
      const prevCfg = process.env.ANAS_STORAGE_CFG
      await writeFile(join(cfgdir, 'storage.cfg'), 'zfspool: local-zfs\n\tpool testpool/x/data\n\tcontent images,rootdir\n\n', 'utf8')
      process.env.ANAS_STORAGE_CFG = join(cfgdir, 'storage.cfg')
      // The subtree `zfs list -r` answers for the descendant scan.
      mockOf(server).addFixture({
        command: ZFS,
        args: ['list', '-H', '-o', 'name', '-r', '-t', 'filesystem,volume', '--', 'testpool/x'],
        result: { stdout: 'testpool/x\ntestpool/x/data\ntestpool/x/data/vm-100-disk-0\ntestpool/x/media\n', stderr: '', exitCode: 0 },
      })
      try {
        const res = await create({ ...SCHEDULE, target: { kind: 'zfs', dataset: 'testpool/x' }, recursive: true })
        assert.equal(res.statusCode, 409)
        assert.equal(res.json().error.code, 'PVE_MANAGED')
        const msg = (res.json() as { error: { message: string } }).error.message
        assert.match(msg, /Snapshot schedule of 'testpool\/x' would include testpool\/x\/data/)
        assert.match(msg, /local-zfs/)
      }
      finally {
        await rm(cfgdir, { recursive: true, force: true })
        if (prevCfg === undefined)
          delete process.env.ANAS_STORAGE_CFG
        else
          process.env.ANAS_STORAGE_CFG = prevCfg
      }
    })

    it('a NON-recursive schedule over the same unowned parent is schedulable', async () => {
      const cfgdir = await mkdtemp(join(tmpdir(), 'anas-sched-pve-'))
      const prevCfg = process.env.ANAS_STORAGE_CFG
      await writeFile(join(cfgdir, 'storage.cfg'), 'zfspool: local-zfs\n\tpool testpool/x/data\n\tcontent images,rootdir\n\n', 'utf8')
      process.env.ANAS_STORAGE_CFG = join(cfgdir, 'storage.cfg')
      try {
        const res = await create({ ...SCHEDULE, target: { kind: 'zfs', dataset: 'testpool/x' } })
        assert.equal(res.statusCode, 202)
        const done = await waitForJob(server, (res.json() as { job: { id: string } }).job.id)
        assert.equal(done.status, 'completed', JSON.stringify(done.error))
      }
      finally {
        await rm(cfgdir, { recursive: true, force: true })
        if (prevCfg === undefined)
          delete process.env.ANAS_STORAGE_CFG
        else
          process.env.ANAS_STORAGE_CFG = prevCfg
      }
    })

    it('a recursive schedule on the SIBLING passes the guard', async () => {
      const cfgdir = await mkdtemp(join(tmpdir(), 'anas-sched-pve-'))
      const prevCfg = process.env.ANAS_STORAGE_CFG
      await writeFile(join(cfgdir, 'storage.cfg'), 'zfspool: local-zfs\n\tpool testpool/x/data\n\tcontent images,rootdir\n\n', 'utf8')
      process.env.ANAS_STORAGE_CFG = join(cfgdir, 'storage.cfg')
      try {
        const res = await create({ ...SCHEDULE, target: { kind: 'zfs', dataset: 'testpool/x/media' }, recursive: true })
        assert.equal(res.statusCode, 202)
        const done = await waitForJob(server, (res.json() as { job: { id: string } }).job.id)
        assert.equal(done.status, 'completed', JSON.stringify(done.error))
      }
      finally {
        await rm(cfgdir, { recursive: true, force: true })
        if (prevCfg === undefined)
          delete process.env.ANAS_STORAGE_CFG
        else
          process.env.ANAS_STORAGE_CFG = prevCfg
      }
    })

    // pvepool.1 review fix 4: a descendant probe that FAILED is not "no
    // descendants" — a failed `zfs list -r` may never open the gate. The
    // recursive verb is refused (create: 400, run: failed job) until the
    // subtree can be listed; the non-recursive path never probes and is
    // untouched.
    it('a recursive CREATE is refused when the descendant probe fails', async () => {
      // Fail-open storage (an absent path): the target is unowned, so the
      // probe is the only question left — and its failure still refuses.
      const prevCfg = process.env.ANAS_STORAGE_CFG
      process.env.ANAS_STORAGE_CFG = join(dir, 'absent-storage.cfg')
      mockOf(server).addFixture({
        command: ZFS,
        args: ['list', '-H', '-o', 'name', '-r', '-t', 'filesystem,volume', '--', 'testpool/x'],
        result: { stdout: '', stderr: 'zfs list: cannot open pool', exitCode: 1 },
      })
      try {
        const res = await create({ ...SCHEDULE, target: { kind: 'zfs', dataset: 'testpool/x' }, recursive: true })
        assert.equal(res.statusCode, 400)
        const msg = (res.json() as { error: { message: string } }).error.message
        assert.match(msg, /Could not list descendants of 'testpool\/x'/)
        assert.match(msg, /refusing the recursive snapshot schedule/)
      }
      finally {
        if (prevCfg === undefined)
          delete process.env.ANAS_STORAGE_CFG
        else
          process.env.ANAS_STORAGE_CFG = prevCfg
      }
    })

    it('a recursive RUN fails when the probe fails — and takes no snapshot', async () => {
      const prevCfg = process.env.ANAS_STORAGE_CFG
      process.env.ANAS_STORAGE_CFG = join(dir, 'absent-storage.cfg')
      // The probe answers for the CREATE guard, then fails for the RUN's
      // re-check — the sequence models the subtree going dark in between.
      mockOf(server).addFixture({
        command: ZFS,
        args: ['list', '-H', '-o', 'name', '-r', '-t', 'filesystem,volume', '--', 'testpool/x'],
        results: [
          { stdout: 'testpool/x\ntestpool/x/media\n', stderr: '', exitCode: 0 },
          { stdout: '', stderr: 'zfs list: cannot open pool', exitCode: 1 },
        ],
      })
      try {
        const created = await create({ ...SCHEDULE, target: { kind: 'zfs', dataset: 'testpool/x' }, recursive: true })
        assert.equal(created.statusCode, 202)
        await waitForJob(server, (created.json() as { job: { id: string } }).job.id)

        const run = await server.inject({ method: 'POST', url: '/v1/schedules/nightly-media/run', headers: JSON_HEADERS, payload: '{}' })
        assert.equal(run.statusCode, 202)
        const done = await waitForJob(server, (run.json() as { job: { id: string } }).job.id)
        assert.equal(done.status, 'failed')
        assert.match(done.error!.message, /Could not list descendants of 'testpool\/x'/)
        assert.match(done.error!.message, /refusing the recursive snapshot run/)
        // The refusal fired before the take — no snapshot command was issued.
        assert.ok(!mockOf(server).calls.some(c => c.command === ZFS && c.args[0] === 'snapshot'))
      }
      finally {
        if (prevCfg === undefined)
          delete process.env.ANAS_STORAGE_CFG
        else
          process.env.ANAS_STORAGE_CFG = prevCfg
      }
    })

    it('a NON-recursive create never probes — a failing probe is irrelevant to it', async () => {
      const prevCfg = process.env.ANAS_STORAGE_CFG
      process.env.ANAS_STORAGE_CFG = join(dir, 'absent-storage.cfg')
      mockOf(server).addFixture({
        command: ZFS,
        args: ['list', '-H', '-o', 'name', '-r', '-t', 'filesystem,volume', '--', 'testpool/x'],
        result: { stdout: '', stderr: 'probe broken', exitCode: 1 },
      })
      try {
        const res = await create({ ...SCHEDULE, target: { kind: 'zfs', dataset: 'testpool/x' } })
        assert.equal(res.statusCode, 202)
        const done = await waitForJob(server, (res.json() as { job: { id: string } }).job.id)
        assert.equal(done.status, 'completed', JSON.stringify(done.error))
      }
      finally {
        if (prevCfg === undefined)
          delete process.env.ANAS_STORAGE_CFG
        else
          process.env.ANAS_STORAGE_CFG = prevCfg
      }
    })
  })

  // --- The fire fields on a schedule (story snaptime.1, #83) ----------------
  describe('time, weekday and day of month (snaptime.1)', () => {
    async function stored(id: string) {
      return parseServiceUnit(await readFile(join(dir, `anas-snap-${id}.service`), 'utf-8'))
    }
    async function timer(id: string) {
      return readFile(join(dir, `anas-snap-${id}.timer`), 'utf-8')
    }
    function put(id: string, payload: unknown) {
      return server.inject({ method: 'PUT', url: `/v1/schedules/${id}`, headers: JSON_HEADERS, payload: JSON.stringify(payload) })
    }
    async function createDone(payload: unknown) {
      const created = await create(payload)
      assert.equal(created.statusCode, 202, created.body)
      const done = await waitForJob(server, created.json().job.id)
      assert.equal(done.status, 'completed', JSON.stringify(done.error))
    }

    it('a create with the fields stores AND returns them; GET omits them when unset', async () => {
      await createDone({ ...SCHEDULE, id: 'timed', time: '01:30' })
      assert.equal((await stored('timed'))?.time, '01:30')
      assert.match(await timer('timed'), /OnCalendar=\*-\*-\* 01:30:00/)
      const one = await server.inject({ method: 'GET', url: '/v1/schedules/timed' })
      assert.equal(one.json().data.schedule.time, '01:30')

      await createDone({ ...SCHEDULE, id: 'plain' })
      const plain = await server.inject({ method: 'GET', url: '/v1/schedules/plain' })
      const schedule = plain.json().data.schedule as Record<string, unknown>
      assert.equal('time' in schedule, false)
      assert.equal('weekday' in schedule, false)
      assert.equal('dayOfMonth' in schedule, false)
    })

    it('a PUT with NO fire-field keys keeps the stored time (the exclude contract)', async () => {
      await createDone({ ...SCHEDULE, id: 'timed', time: '01:30' })
      const res = await put('timed', { ...SCHEDULE, id: 'timed', enabled: false })
      assert.equal(res.statusCode, 202, res.body)
      assert.equal((await waitForJob(server, res.json().job.id)).status, 'completed')
      assert.equal((await stored('timed'))?.time, '01:30', 'absent key keeps the stored time')
    })

    it('a PUT with time:null clears it and the timer goes back to the shortcut word', async () => {
      await createDone({ ...SCHEDULE, id: 'timed', time: '01:30' })
      assert.match(await timer('timed'), /OnCalendar=\*-\*-\* 01:30:00/)
      const res = await put('timed', { ...SCHEDULE, id: 'timed', time: null })
      assert.equal(res.statusCode, 202, res.body)
      assert.equal((await waitForJob(server, res.json().job.id)).status, 'completed')
      const after = await stored('timed')
      assert.equal(after?.time, undefined, 'a cleared field is stored as absence')
      assert.doesNotMatch(await readFile(join(dir, 'anas-snap-timed.service'), 'utf-8'), /"time"/)
      assert.match(await timer('timed'), /OnCalendar=daily\n/)
      const one = await server.inject({ method: 'GET', url: '/v1/schedules/timed' })
      assert.equal('time' in one.json().data.schedule, false)
    })

    it('weekly → daily keeps the time, drops the weekday silently (2xx)', async () => {
      await createDone({ ...SCHEDULE, id: 'wk', cadence: 'weekly', retention: { weekly: 4 }, time: '02:00', weekday: 'Thu' })
      assert.match(await timer('wk'), /OnCalendar=Thu \*-\*-\* 02:00:00/)
      const res = await put('wk', { ...SCHEDULE, id: 'wk', cadence: 'daily', retention: { daily: 7 } })
      assert.equal(res.statusCode, 202, res.body)
      assert.equal((await waitForJob(server, res.json().job.id)).status, 'completed')
      const after = await stored('wk')
      assert.equal(after?.time, '02:00', 'the time the new cadence allows is kept')
      assert.equal(after?.weekday, undefined, 'the weekday the new cadence refuses is dropped silently')
      assert.match(await timer('wk'), /OnCalendar=\*-\*-\* 02:00:00/)
    })

    it('daily → hourly drops the time and the timer is the hourly shortcut', async () => {
      await createDone({ ...SCHEDULE, id: 'tod', time: '02:00' })
      const res = await put('tod', { ...SCHEDULE, id: 'tod', cadence: 'hourly', retention: { hourly: 24 } })
      assert.equal(res.statusCode, 202, res.body)
      assert.equal((await waitForJob(server, res.json().job.id)).status, 'completed')
      assert.equal((await stored('tod'))?.time, undefined)
      assert.match(await timer('tod'), /OnCalendar=hourly\n/)
    })

    it('a monthly 29 is accepted, and its timer carries the day PLUS February last day', async () => {
      await createDone({ ...SCHEDULE, id: 'mon', cadence: 'monthly', retention: { monthly: 12 }, dayOfMonth: 29, time: '02:00' })
      assert.equal((await stored('mon'))?.dayOfMonth, 29)
      const lines = (await timer('mon')).split('\n').filter(line => line.startsWith('OnCalendar='))
      assert.deepEqual(lines, ['OnCalendar=*-*-29 02:00:00', 'OnCalendar=*-02~01 02:00:00'])
    })

    it('a PUT with dayOfMonth 32 is a 400', async () => {
      await createDone({ ...SCHEDULE, id: 'mon', cadence: 'monthly', retention: { monthly: 12 } })
      const res = await put('mon', { ...SCHEDULE, id: 'mon', cadence: 'monthly', retention: { monthly: 12 }, dayOfMonth: 32 })
      assert.equal(res.statusCode, 400, res.body)
      assert.match(res.json().error.message, /31/)
      assert.equal((await stored('mon'))?.dayOfMonth, undefined, 'the refused value was never stored')
    })

    it('monthly → yearly keeps the stored dayOfMonth (and the time)', async () => {
      await createDone({ ...SCHEDULE, id: 'may', cadence: 'monthly', retention: { monthly: 12 }, dayOfMonth: 15, time: '02:00' })
      const res = await put('may', { ...SCHEDULE, id: 'may', cadence: 'yearly', retention: { yearly: 2 } })
      assert.equal(res.statusCode, 202, res.body)
      assert.equal((await waitForJob(server, res.json().job.id)).status, 'completed')
      const after = await stored('may')
      assert.equal(after?.dayOfMonth, 15, 'dayOfMonth is a yearly field too, so it is kept')
      assert.equal(after?.time, '02:00')
      assert.match(await timer('may'), /OnCalendar=\*-01-15 02:00:00/)
    })

    it('yearly → monthly keeps the day, drops the month silently (2xx)', async () => {
      await createDone({ ...SCHEDULE, id: 'yr', cadence: 'yearly', retention: { yearly: 2 }, month: 6, dayOfMonth: 17, time: '01:30' })
      assert.match(await timer('yr'), /OnCalendar=\*-06-17 01:30:00/)
      const res = await put('yr', { ...SCHEDULE, id: 'yr', cadence: 'monthly', retention: { monthly: 12 } })
      assert.equal(res.statusCode, 202, res.body)
      assert.equal((await waitForJob(server, res.json().job.id)).status, 'completed')
      const after = await stored('yr')
      assert.equal(after?.dayOfMonth, 17, 'the day the new cadence allows is kept')
      assert.equal(after?.month, undefined, 'the month monthly refuses is dropped silently')
      assert.match(await timer('yr'), /OnCalendar=\*-\*-17 01:30:00/)
    })

    it('yearly → daily drops the month and the day, keeps the time', async () => {
      await createDone({ ...SCHEDULE, id: 'yd', cadence: 'yearly', retention: { yearly: 2 }, month: 6, dayOfMonth: 17, time: '01:30' })
      const res = await put('yd', { ...SCHEDULE, id: 'yd', cadence: 'daily', retention: { daily: 7 } })
      assert.equal(res.statusCode, 202, res.body)
      assert.equal((await waitForJob(server, res.json().job.id)).status, 'completed')
      const after = await stored('yd')
      assert.equal(after?.month, undefined)
      assert.equal(after?.dayOfMonth, undefined)
      assert.equal(after?.time, '01:30')
      assert.match(await timer('yd'), /OnCalendar=\*-\*-\* 01:30:00/)
    })

    it('a PUT with month:null clears it and the day stays', async () => {
      await createDone({ ...SCHEDULE, id: 'ym', cadence: 'yearly', retention: { yearly: 2 }, month: 6, dayOfMonth: 17, time: '01:30' })
      const res = await put('ym', { ...SCHEDULE, id: 'ym', cadence: 'yearly', retention: { yearly: 2 }, month: null })
      assert.equal(res.statusCode, 202, res.body)
      assert.equal((await waitForJob(server, res.json().job.id)).status, 'completed')
      const after = await stored('ym')
      assert.equal(after?.month, undefined, 'a cleared field is stored as absence')
      assert.equal(after?.dayOfMonth, 17)
      assert.doesNotMatch(await readFile(join(dir, 'anas-snap-ym.service'), 'utf-8'), /"month"/)
      assert.match(await timer('ym'), /OnCalendar=\*-01-17 01:30:00/)
    })

    it('a create with weekday on a daily schedule is a 400', async () => {
      const res = await create({ ...SCHEDULE, weekday: 'Thu' })
      assert.equal(res.statusCode, 400, res.body)
      assert.match(res.json().error.message, /Weekday applies to a weekly schedule only/)
      assert.deepEqual(await readdir(dir), [])
    })
  })

  // --- Exclude datasets from a recursive schedule (story snapx.1, #71) -----
  describe('exclude on a recursive schedule (snapx.1)', () => {
    const TREE = 'testpool/x\ntestpool/x/data\ntestpool/x/data/vm-100-disk-0\ntestpool/x/media\ntestpool/x/media/raw\n'
    const X = { ...SCHEDULE, id: 'hourly-x', target: { kind: 'zfs' as const, dataset: 'testpool/x' }, recursive: true }

    function armTree(stdout = TREE) {
      mockOf(server).addFixture({
        command: ZFS,
        args: ['list', '-H', '-o', 'name', '-r', '-t', 'filesystem,volume', '--', 'testpool/x'],
        result: { stdout, stderr: '', exitCode: 0 },
      })
    }

    it('the guard lists filesystems and volumes only — a listsnapshots=on pool does not feed it snapshots', async () => {
      const { restore } = await storageCfg(null)
      try {
        armTree()
        const res = await create({ ...X, exclude: ['testpool/x/media'] })
        assert.equal(res.statusCode, 202, res.body)
        const probes = mockOf(server).calls.filter(c => c.command === ZFS && c.args[0] === 'list' && c.args.includes('-r') && !c.args.includes('snapshot'))
        assert.ok(probes.length > 0)
        for (const c of probes)
          assert.deepEqual(c.args, ['list', '-H', '-o', 'name', '-r', '-t', 'filesystem,volume', '--', 'testpool/x'])
      }
      finally {
        await restore()
      }
    })

    it('exclude on a NON-recursive schedule → 400', async () => {
      const { restore } = await storageCfg(null)
      try {
        const res = await create({ ...X, recursive: false, exclude: ['testpool/x/media'] })
        assert.equal(res.statusCode, 400)
        assert.match(res.json().error.message, /Exclude requires a recursive schedule/)
      }
      finally {
        await restore()
      }
    })

    it('an exclude that is not a descendant of the target → 400 naming it', async () => {
      const { restore } = await storageCfg(null)
      try {
        armTree()
        const res = await create({ ...X, exclude: ['testpool/other'] })
        assert.equal(res.statusCode, 400)
        assert.match(res.json().error.message, /Exclude 'testpool\/other' is not a child dataset of 'testpool\/x'/)
      }
      finally {
        await restore()
      }
    })

    it('an exclude naming a descendant that does not exist → 400 naming it', async () => {
      const { restore } = await storageCfg(null)
      try {
        armTree()
        const res = await create({ ...X, exclude: ['testpool/x/ghost'] })
        assert.equal(res.statusCode, 400)
        assert.match(res.json().error.message, /Exclude 'testpool\/x\/ghost' does not exist under 'testpool\/x'/)
      }
      finally {
        await restore()
      }
    })

    it('excluding the only PVE-owned subtree is ACCEPTED, and the unit carries the list', async () => {
      const { restore } = await storageCfg(CLAIM_NESTED)
      try {
        armTree()
        const res = await create({ ...X, exclude: ['testpool/x/data'] })
        assert.equal(res.statusCode, 202, res.body)
        const done = await waitForJob(server, res.json().job.id)
        assert.equal(done.status, 'completed', JSON.stringify(done.error))
        const stored = parseServiceUnit(await readFile(join(dir, 'anas-snap-hourly-x.service'), 'utf-8'))
        assert.deepEqual(stored?.exclude, ['testpool/x/data'])
      }
      finally {
        await restore()
      }
    })

    it('a PVE-owned descendant NOT excluded is still refused, and the message says it can be excluded', async () => {
      const { restore } = await storageCfg(CLAIM_NESTED)
      try {
        armTree()
        const res = await create({ ...X, exclude: ['testpool/x/media'] })
        assert.equal(res.statusCode, 409)
        assert.equal(res.json().error.code, 'PVE_MANAGED')
        const msg = res.json().error.message as string
        assert.match(msg, /Snapshot schedule of 'testpool\/x' would include testpool\/x\/data/)
        assert.match(msg, /local-zfs/)
        assert.match(msg, /Exclude 'testpool\/x\/data' from the schedule to snapshot the rest of 'testpool\/x'/)
      }
      finally {
        await restore()
      }
    })

    it('excluding only the guest volume (not its storage root) still refuses on the storage root', async () => {
      const { restore } = await storageCfg(CLAIM_NESTED)
      try {
        armTree()
        const res = await create({ ...X, exclude: ['testpool/x/data/vm-100-disk-0'] })
        assert.equal(res.statusCode, 409)
        assert.equal(res.json().error.code, 'PVE_MANAGED')
        assert.match(res.json().error.message, /would include testpool\/x\/data /)
      }
      finally {
        await restore()
      }
    })

    it('a fire lists the tree and takes ONE atomic snapshot of everything but the excluded subtree', async () => {
      const { restore } = await storageCfg(CLAIM_NESTED)
      try {
        armTree()
        const mock = mockOf(server)
        mock.addFixture({
          command: ZFS,
          args: ['list', '-H', '-o', 'name', '-r', '-t', 'filesystem,volume', '--', 'testpool/x'],
          result: { stdout: TREE, stderr: '', exitCode: 0 },
        })
        const created = await create({ ...X, exclude: ['testpool/x/data'] })
        assert.equal(created.statusCode, 202, created.body)
        await waitForJob(server, created.json().job.id)

        const run = await server.inject({ method: 'POST', url: '/v1/schedules/hourly-x/run', headers: JSON_HEADERS, payload: '{}' })
        assert.equal(run.statusCode, 202)
        const done = await waitForJob(server, run.json().job.id)
        // The owned subtree is excluded, so the run-time re-check passes too.
        assert.equal(done.status, 'completed', JSON.stringify(done.error))
        const taken = (done.result as { taken: string }).taken
        const snaps = mock.calls.filter(c => c.command === ZFS && c.args[0] === 'snapshot')
        assert.equal(snaps.length, 1)
        assert.deepEqual(snaps[0].args, [
          'snapshot',
          '-o',
          'anas:schedule=hourly-x',
          '--',
          `testpool/x@${taken}`,
          `testpool/x/media@${taken}`,
          `testpool/x/media/raw@${taken}`,
        ])
      }
      finally {
        await restore()
      }
    })

    it('a recursive schedule WITHOUT exclude still fires the literal -r', async () => {
      const { restore } = await storageCfg(null)
      try {
        armTree('testpool/x\ntestpool/x/media\n')
        const created = await create(X)
        await waitForJob(server, created.json().job.id)
        const run = await server.inject({ method: 'POST', url: '/v1/schedules/hourly-x/run', headers: JSON_HEADERS, payload: '{}' })
        const done = await waitForJob(server, run.json().job.id)
        assert.equal(done.status, 'completed', JSON.stringify(done.error))
        const taken = (done.result as { taken: string }).taken
        const snaps = mockOf(server).calls.filter(c => c.command === ZFS && c.args[0] === 'snapshot')
        // ident.1: the same literal -r, stamped with the schedule's id.
        assert.deepEqual(snaps.map(c => c.args), [['snapshot', '-r', '-o', 'anas:schedule=hourly-x', '--', `testpool/x@${taken}`]])
      }
      finally {
        await restore()
      }
    })

    it('ident.1: a recursive fire prunes its own stamped snapshots per dataset; another schedule\'s stamped ones are left', async () => {
      const { restore } = await storageCfg(null)
      try {
        armTree('testpool/x\ntestpool/x/data\ntestpool/x/media\n')
        const D1 = 'anas-daily-2026-07-20T000000Z'
        const D2 = 'anas-daily-2026-07-21T000000Z'
        const rows: string[] = []
        for (const ds of ['testpool/x', 'testpool/x/data'])
          rows.push(`${ds}@${D1}\t1769385600\t0\t100\tdaily-x`, `${ds}@${D2}\t1769472000\t0\t200\tdaily-x`)
        // testpool/x/media's dailies were taken by its own schedule.
        rows.push(`testpool/x/media@${D1}\t1769385600\t0\t100\tdaily-media`, `testpool/x/media@${D2}\t1769472000\t0\t200\tdaily-media`)
        const mock = mockOf(server)
        mock.addFixture({
          command: ZFS,
          args: ['list', '-t', 'snapshot', '-Hp', '-o', 'name,creation,userrefs,createtxg,anas:schedule', '-r', '--', 'testpool/x'],
          result: { stdout: `${rows.join('\n')}\n`, stderr: '', exitCode: 0 },
        })
        mock.addFixture({ command: ZFS, args: ['list', '-H', '-o', 'name', '-r', '-t', 'filesystem,volume', '--', 'testpool/x'], result: { stdout: 'testpool/x\ntestpool/x/data\ntestpool/x/media\n', stderr: '', exitCode: 0 } })
        const media = await create({ ...SCHEDULE, id: 'daily-media', target: { kind: 'zfs', dataset: 'testpool/x/media' }, retention: { daily: 30 } })
        await waitForJob(server, media.json().job.id)
        const created = await create({ ...X, id: 'daily-x', cadence: 'daily', retention: { daily: 1 }, exclude: ['testpool/x/media'] })
        assert.equal(created.statusCode, 202, created.body)
        await waitForJob(server, created.json().job.id)
        // cr3 H2: the stamps are armed AFTER the create — they are this
        // schedule's own runs' (a create over stamps already there is confirm-gated).
        stampSources(mock, 'testpool/x', true, `${rows.join('\n')}\n`)

        const run = await server.inject({ method: 'POST', url: '/v1/schedules/daily-x/run', headers: JSON_HEADERS, payload: '{}' })
        const done = await waitForJob(server, run.json().job.id)
        assert.equal(done.status, 'completed', JSON.stringify(done.error))
        const result = done.result as { pruned: string[], datasets: { dataset: string, scope: string, pruned: number, held: number, note?: string }[] }
        assert.deepEqual(result.pruned.sort(), [D1, `testpool/x/data@${D1}`].sort())
        assert.equal((result as { prunedCount?: number }).prunedCount, 2)
        assert.deepEqual(result.datasets.find(d => d.dataset === 'testpool/x/data'), { dataset: 'testpool/x/data', scope: 'sweep', pruned: 1, held: 0 })
        // Nothing of this schedule's on the excluded media dataset: nothing to report.
        assert.equal(result.datasets.find(d => d.dataset === 'testpool/x/media'), undefined)
        const destroys = mock.calls.filter(c => c.command === ZFS && c.args[0] === 'destroy').map(c => c.args.join(' '))
        assert.deepEqual(destroys.sort(), [`destroy -- testpool/x/data@${D1}`, `destroy -- testpool/x@${D1}`].sort())
      }
      finally {
        await restore()
      }
    })

    it('snapprune.1 review + ident.1: an unreadable schedule unit makes the list incomplete — no UNSTAMPED snapshot is destroyed, with the note; stamped ones still go', async () => {
      const { restore } = await storageCfg(null)
      try {
        armTree('testpool/x\ntestpool/x/data\ntestpool/x/media\n')
        const D1 = 'anas-daily-2026-07-20T000000Z'
        const D2 = 'anas-daily-2026-07-21T000000Z'
        const rows: string[] = []
        rows.push(`testpool/x@${D1}\t1769385600\t0\t100\tdaily-x`, `testpool/x@${D2}\t1769472000\t0\t200\tdaily-x`)
        // Pre-0.4.2 (unstamped) snapshots on the swept and the excluded child.
        for (const ds of ['testpool/x/data', 'testpool/x/media'])
          rows.push(`${ds}@${D1}\t1769385600\t0\t100\t-`, `${ds}@${D2}\t1769472000\t0\t200\t-`)
        const mock = mockOf(server)
        mock.addFixture({
          command: ZFS,
          args: ['list', '-t', 'snapshot', '-Hp', '-o', 'name,creation,userrefs,createtxg,anas:schedule', '-r', '--', 'testpool/x'],
          result: { stdout: `${rows.join('\n')}\n`, stderr: '', exitCode: 0 },
        })
        mock.addFixture({ command: ZFS, args: ['list', '-H', '-o', 'name', '-r', '-t', 'filesystem,volume', '--', 'testpool/x'], result: { stdout: 'testpool/x\ntestpool/x/data\ntestpool/x/media\n', stderr: '', exitCode: 0 } })
        const created = await create({ ...X, id: 'daily-x', cadence: 'daily', retention: { daily: 1 }, exclude: ['testpool/x/media'] })
        assert.equal(created.statusCode, 202, created.body)
        await waitForJob(server, created.json().job.id)
        // cr3 H2: the stamps are armed AFTER the create — they are this
        // schedule's own runs' (a create over stamps already there is confirm-gated).
        stampSources(mock, 'testpool/x', true, `${rows.join('\n')}\n`)
        // A unit whose schedule JSON cannot be parsed — it may be a schedule
        // that also covers testpool/x/data.
        await writeFile(join(dir, 'anas-snap-broken.service'), '[Unit]\n# X-ANAS-Schedule={not json\n')

        const run = await server.inject({ method: 'POST', url: '/v1/schedules/daily-x/run', headers: JSON_HEADERS, payload: '{}' })
        const done = await waitForJob(server, run.json().job.id)
        assert.equal(done.status, 'completed', JSON.stringify(done.error))
        const result = done.result as { pruned: string[], datasets: { dataset: string, scope: string, pruned: number, held: number, note?: string }[] }
        assert.deepEqual(result.datasets.find(d => d.dataset === 'testpool/x/data'), { dataset: 'testpool/x/data', scope: 'sweep', pruned: 0, held: 0, note: '2 left: schedule list unreadable' })
        assert.deepEqual(result.datasets.find(d => d.dataset === 'testpool/x/media'), { dataset: 'testpool/x/media', scope: 'excluded', pruned: 0, held: 0, note: '2 left: unstamped, outside this schedule\'s sweep' })
        // Only the target's stamped snapshot is pruned that run.
        assert.deepEqual(result.pruned, [D1])
        const destroys = mock.calls.filter(c => c.command === ZFS && c.args[0] === 'destroy').map(c => c.args.join(' '))
        assert.deepEqual(destroys, [`destroy -- testpool/x@${D1}`])
      }
      finally {
        await restore()
      }
    })

    it('snapprune.1: a NON-recursive fire still lists and prunes the target alone', async () => {
      const { restore } = await storageCfg(null)
      try {
        const created = await create({ ...SCHEDULE, id: 'flat-media' })
        await waitForJob(server, created.json().job.id)
        const run = await server.inject({ method: 'POST', url: '/v1/schedules/flat-media/run', headers: JSON_HEADERS, payload: '{}' })
        const done = await waitForJob(server, run.json().job.id)
        assert.equal(done.status, 'completed', JSON.stringify(done.error))
        assert.equal((done.result as { datasets?: unknown }).datasets, undefined)
        const lists = mockOf(server).calls.filter(c => c.command === ZFS && c.args.includes('snapshot') && c.args[0] === 'list')
        assert.ok(lists.length > 0)
        assert.ok(lists.every(c => !c.args.includes('-r')), JSON.stringify(lists.map(c => c.args)))
      }
      finally {
        await restore()
      }
    })

    it('a PUT keeps a stored exclude whose dataset has since gone, but refuses a NEW missing one', async () => {
      const { restore } = await storageCfg(null)
      try {
        mockOf(server).addFixture({
          command: ZFS,
          args: ['list', '-H', '-o', 'name', '-r', '-t', 'filesystem,volume', '--', 'testpool/x'],
          results: [
            { stdout: TREE, stderr: '', exitCode: 0 },
            // testpool/x/media was destroyed after the schedule was saved.
            { stdout: 'testpool/x\ntestpool/x/data\n', stderr: '', exitCode: 0 },
          ],
        })
        const created = await create({ ...X, exclude: ['testpool/x/media'] })
        assert.equal(created.statusCode, 202, created.body)
        await waitForJob(server, created.json().job.id)

        const put = (payload: unknown) => server.inject({ method: 'PUT', url: '/v1/schedules/hourly-x', headers: JSON_HEADERS, payload: JSON.stringify(payload) })
        // The enable toggle round-trips the stored list — not a 400.
        const toggled = await put({ ...X, enabled: false, exclude: ['testpool/x/media'] })
        assert.equal(toggled.statusCode, 202, toggled.body)
        await waitForJob(server, toggled.json().job.id)
        // A newly added entry must exist.
        const added = await put({ ...X, exclude: ['testpool/x/media', 'testpool/x/ghost'] })
        assert.equal(added.statusCode, 400)
        assert.match(added.json().error.message, /Exclude 'testpool\/x\/ghost' does not exist/)
      }
      finally {
        await restore()
      }
    })

    // 0.4.2 test-review C5 — mixed-version safety: a 0.4.1 UI's PUT rebuilds
    // the body without `exclude`; on a full replace that dropped the list.
    it('a PUT with NO exclude key keeps the stored list; `exclude: []` clears it', async () => {
      const { restore } = await storageCfg(null)
      try {
        armTree()
        const created = await create({ ...X, exclude: ['testpool/x/media'] })
        assert.equal(created.statusCode, 202, created.body)
        await waitForJob(server, created.json().job.id)
        const unit = async () => parseServiceUnit(await readFile(join(dir, 'anas-snap-hourly-x.service'), 'utf-8'))
        const put = (payload: unknown) => server.inject({ method: 'PUT', url: '/v1/schedules/hourly-x', headers: JSON_HEADERS, payload: JSON.stringify(payload) })

        // A 0.4.1 toggle: the key is absent.
        const toggled = await put({ ...X, enabled: false })
        assert.equal(toggled.statusCode, 202, toggled.body)
        assert.equal((await waitForJob(server, toggled.json().job.id)).status, 'completed')
        assert.equal((await unit())?.enabled, false)
        assert.deepEqual((await unit())?.exclude, ['testpool/x/media'], 'absent key keeps the stored list')

        // The 0.4.2 UI clearing the list: the key is present and empty.
        const cleared = await put({ ...X, enabled: false, exclude: [] })
        assert.equal(cleared.statusCode, 202, cleared.body)
        assert.equal((await waitForJob(server, cleared.json().job.id)).status, 'completed')
        const after = await unit()
        assert.equal(after?.exclude, undefined, 'present-and-empty clears it')
        // An empty list is stored as no list: the unit is the plain -r one.
        assert.doesNotMatch(await readFile(join(dir, 'anas-snap-hourly-x.service'), 'utf-8'), /"exclude"/)

        // Absent again on a schedule with no stored list: nothing appears.
        const again = await put({ ...X })
        assert.equal(again.statusCode, 202, again.body)
        await waitForJob(server, again.json().job.id)
        assert.equal((await unit())?.exclude, undefined)
      }
      finally {
        await restore()
      }
    })

    // 0.4.2 test-review C3 — two same-bucket schedules firing in one minute
    // race: the other run already destroyed the snapshot. Already gone is
    // pruned, in every scope, with no error and no note.
    it('a destroy ZFS answers "could not find any snapshots to destroy" counts as pruned (target and swept child)', async () => {
      const { restore } = await storageCfg(null)
      try {
        armTree('testpool/x\ntestpool/x/data\n')
        const D1 = 'anas-daily-2026-07-20T000000Z'
        const D2 = 'anas-daily-2026-07-21T000000Z'
        const rows: string[] = []
        for (const ds of ['testpool/x', 'testpool/x/data'])
          rows.push(`${ds}@${D1}\t1769385600\t0\t100\tdaily-x`, `${ds}@${D2}\t1769472000\t0\t200\tdaily-x`)
        const mock = mockOf(server)
        mock.addFixture({
          command: ZFS,
          args: ['list', '-t', 'snapshot', '-Hp', '-o', 'name,creation,userrefs,createtxg,anas:schedule', '-r', '--', 'testpool/x'],
          result: { stdout: `${rows.join('\n')}\n`, stderr: '', exitCode: 0 },
        })
        const GONE = { stdout: '', stderr: 'could not find any snapshots to destroy; check snapshot names.\n', exitCode: 1 }
        mock.addFixture({ command: ZFS, args: ['destroy', '--', `testpool/x@${D1}`], result: GONE })
        mock.addFixture({ command: ZFS, args: ['destroy', '--', `testpool/x/data@${D1}`], result: GONE })
        const created = await create({ ...X, id: 'daily-x', cadence: 'daily', retention: { daily: 1 } })
        assert.equal(created.statusCode, 202, created.body)
        await waitForJob(server, created.json().job.id)
        // cr3 H2: the stamps are armed AFTER the create — they are this
        // schedule's own runs' (a create over stamps already there is confirm-gated).
        stampSources(mock, 'testpool/x', true, `${rows.join('\n')}\n`)

        const run = await server.inject({ method: 'POST', url: '/v1/schedules/daily-x/run', headers: JSON_HEADERS, payload: '{}' })
        const done = await waitForJob(server, run.json().job.id)
        assert.equal(done.status, 'completed', JSON.stringify(done.error))
        const result = done.result as { pruned: string[], prunedCount: number, datasets: { dataset: string, scope: string, pruned: number, held: number, refused?: number, note?: string }[] }
        assert.equal(result.prunedCount, 2)
        assert.deepEqual(result.datasets.find(d => d.dataset === 'testpool/x'), { dataset: 'testpool/x', scope: 'target', pruned: 1, held: 0 })
        assert.deepEqual(result.datasets.find(d => d.dataset === 'testpool/x/data'), { dataset: 'testpool/x/data', scope: 'sweep', pruned: 1, held: 0 })
      }
      finally {
        await restore()
      }
    })

    it('an already-gone destroy on a NON-recursive fire counts as pruned too', async () => {
      const { restore } = await storageCfg(null)
      try {
        const D1 = 'anas-daily-2026-07-20T000000Z'
        const D2 = 'anas-daily-2026-07-21T000000Z'
        const mock = mockOf(server)
        mock.addFixture({
          command: ZFS,
          args: ['list', '-t', 'snapshot', '-Hp', '-o', 'name,creation,userrefs,createtxg,anas:schedule', '--', 'testpool/media'],
          result: { stdout: `testpool/media@${D1}\t1769385600\t0\t1\tflat-media\ntestpool/media@${D2}\t1769472000\t0\t2\tflat-media\n`, stderr: '', exitCode: 0 },
        })
        stampSources(mock, 'testpool/media', false, `testpool/media@${D1}\t1769385600\t0\t1\tflat-media\ntestpool/media@${D2}\t1769472000\t0\t2\tflat-media\n`)
        mock.addFixture({ command: ZFS, args: ['destroy', '--', `testpool/media@${D1}`], result: { stdout: '', stderr: 'could not find any snapshots to destroy; check snapshot names.\n', exitCode: 1 } })
        const created = await create({ ...SCHEDULE, id: 'flat-media', retention: { daily: 1 } })
        await waitForJob(server, created.json().job.id)
        const run = await server.inject({ method: 'POST', url: '/v1/schedules/flat-media/run', headers: JSON_HEADERS, payload: '{}' })
        const done = await waitForJob(server, run.json().job.id)
        assert.equal(done.status, 'completed', JSON.stringify(done.error))
        assert.deepEqual((done.result as { pruned: string[] }).pruned, [D1])
      }
      finally {
        await restore()
      }
    })
  })
})
