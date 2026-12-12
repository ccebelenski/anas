import type { Job, JobAccepted, ReplicatePlan, ReplicationTask } from '@anas/shared'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { MockExecutor } from '../../executor/mock.js'
import { zfsListArgs, zfsSnapshotDetailArgs } from '../../parsers/zfs-list.js'
import { createServer } from '../../server.js'
import { readTaskTarget } from '../../services/replication-units.js'

/**
 * cr5.rg: replication picks its base snapshot by IDENTITY (the ZFS guid), not
 * by name. The scenario of the review: two sources replicate into ONE target
 * dataset, and both have snapshots of the same names. Captured on the stunt
 * node (zfs 2.4.4, `fixtures/zfs/replication-identity/README.md`): `srcA` was
 * sent to `tgt` (@n1, @n2); `srcB` has its own @n1 and @n2, with other guids.
 * The captured listings name the pool `datapool` under `rg-scratch/`; that
 * pool is a PVE storage in the mock's storage.cfg, so the tests move the same
 * captured text to the pool `tank` (names only; every guid stays captured).
 */

const ZFS = '/usr/sbin/zfs'
const ZPOOL = '/usr/sbin/zpool'
const __dirname = dirname(fileURLToPath(import.meta.url))
const FIXTURES = join(__dirname, '../../fixtures/zfs/replication-identity')

/** A captured listing, its `datapool/rg-scratch/<ds>` names moved to `tank/<ds>`. */
function captured(name: string): string {
  return readFileSync(join(FIXTURES, name), 'utf-8').replaceAll('datapool/rg-scratch/', 'tank/').replaceAll('"datapool"', '"tank"')
}

const IDENTITY_HEADERS = {
  'x-anas-user': 'root@pam',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': randomUUID(),
}

function mockOf(server: ReturnType<typeof createServer>): MockExecutor {
  return (server as unknown as { executor: MockExecutor }).executor
}

async function waitForJob(server: ReturnType<typeof createServer>, id: string): Promise<Job> {
  for (let i = 0; i < 50; i++) {
    const res = await server.inject({ method: 'GET', url: `/v1/jobs/${id}`, headers: IDENTITY_HEADERS })
    const { job } = res.json() as { job: Job }
    if (job.status === 'completed' || job.status === 'failed')
      return job
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`Job ${id} did not finish`)
}

/** The pool and dataset listings the routes ask before any snapshot read. */
function poolFixtures(mock: MockExecutor): void {
  mock.addFixture({ command: ZPOOL, args: ['list', '-j'], result: { stdout: JSON.stringify({ pools: { tank: { name: 'tank', state: 'ONLINE', properties: {} } } }), stderr: '', exitCode: 0 } })
  const datasets: Record<string, unknown> = {}
  for (const name of ['tank', 'tank/srcA', 'tank/srcB', 'tank/tgt'])
    datasets[name] = { name, type: 'FILESYSTEM', pool: 'tank', properties: {} }
  mock.addFixture({ command: ZFS, args: zfsListArgs('tank'), result: { stdout: JSON.stringify({ datasets }), stderr: '', exitCode: 0 } })
}

describe('cr5.rg — two sources replicated into one target dataset (captured guids)', () => {
  let server: ReturnType<typeof createServer> | undefined
  afterEach(async () => {
    await server?.close()
    server = undefined
  })

  it('a run of the second source is refused as diverged, naming the same-named snapshots that are not its own; nothing is sent', async () => {
    server = createServer({ mock: true, logger: false })
    const mock = mockOf(server)
    mock.clearFixtures()
    poolFixtures(mock)
    mock.addFixture({ command: ZFS, args: zfsSnapshotDetailArgs('tank/srcB'), result: { stdout: captured('srcB-snaps-guid.json'), stderr: '', exitCode: 0 } })
    mock.addFixture({ command: ZFS, args: zfsSnapshotDetailArgs('tank/tgt'), result: { stdout: captured('tgt-snaps-guid.json'), stderr: '', exitCode: 0 } })
    mock.addFixture({ command: ZFS, result: { stdout: '', stderr: '', exitCode: 0 } })

    const res = await server.inject({
      method: 'POST',
      url: '/v1/pools/tank/datasets/srcB/replicate',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ target: { pool: 'tank', dataset: 'tgt' } }),
    })
    assert.equal(res.statusCode, 202, res.body)
    const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
    // Before cr5.rg: completed, `upToDate: ['tank/srcB']` — srcB never sent.
    assert.equal(job.status, 'failed', `the run must not report up to date: ${JSON.stringify(job.result)}`)
    assert.match(job.error!.message, /^Target 'tank\/tgt' has diverged — no common snapshot/)
    assert.match(job.error!.message, /'@n2', '@n1'/)
    assert.match(job.error!.message, /guid/)
    assert.equal(mock.pipelineCalls.length, 0)
    assert.deepEqual(mock.calls.filter(c => c.command === ZFS && (c.args[0] === 'hold' || c.args[0] === 'release')), [], 'no hold is placed or released')
  })

  it('the plan of the second source reports a diverged target, never up to date', async () => {
    server = createServer({ mock: true, logger: false })
    const mock = mockOf(server)
    mock.clearFixtures()
    poolFixtures(mock)
    mock.addFixture({ command: ZFS, args: zfsSnapshotDetailArgs('tank/srcB'), result: { stdout: captured('srcB-snaps-guid.json'), stderr: '', exitCode: 0 } })
    mock.addFixture({ command: ZFS, args: zfsSnapshotDetailArgs('tank/tgt'), result: { stdout: captured('tgt-snaps-guid.json'), stderr: '', exitCode: 0 } })
    mock.addFixture({ command: ZFS, args: ['send', '-nvP', '--', 'tank/srcB@n2'], result: { stdout: 'full\ttank/srcB@n2\t13424\nsize\t13424\n', stderr: '', exitCode: 0 } })

    const res = await server.inject({
      method: 'POST',
      url: '/v1/pools/tank/datasets/srcB/replicate/plan',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ target: { pool: 'tank', dataset: 'tgt' } }),
    })
    assert.equal(res.statusCode, 200, res.body)
    const { data } = res.json() as { data: ReplicatePlan }
    assert.notEqual(data.upToDate, true)
    assert.equal(data.targetDiverged, true)
    assert.equal(data.mode, 'full')
  })

  it('the first source (whose snapshots the target received) stays up to date', async () => {
    server = createServer({ mock: true, logger: false })
    const mock = mockOf(server)
    mock.clearFixtures()
    poolFixtures(mock)
    mock.addFixture({ command: ZFS, args: zfsSnapshotDetailArgs('tank/srcA'), result: { stdout: captured('srcA-snaps-guid.json'), stderr: '', exitCode: 0 } })
    mock.addFixture({ command: ZFS, args: zfsSnapshotDetailArgs('tank/tgt'), result: { stdout: captured('tgt-snaps-guid.json'), stderr: '', exitCode: 0 } })

    const res = await server.inject({
      method: 'POST',
      url: '/v1/pools/tank/datasets/srcA/replicate/plan',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ target: { pool: 'tank', dataset: 'tgt' } }),
    })
    assert.equal(res.statusCode, 200, res.body)
    const { data } = res.json() as { data: ReplicatePlan }
    assert.equal(data.upToDate, true)
  })

  it('a target listing that gives no guid: the plan answers 503 "could not check" with the command to check it', async () => {
    server = createServer({ mock: true, logger: false })
    const mock = mockOf(server)
    mock.clearFixtures()
    poolFixtures(mock)
    mock.addFixture({ command: ZFS, args: zfsSnapshotDetailArgs('tank/srcA'), result: { stdout: captured('srcA-snaps-guid.json'), stderr: '', exitCode: 0 } })
    mock.addFixture({ command: ZFS, args: zfsSnapshotDetailArgs('tank/tgt'), result: { stdout: captured('tgt-snaps-noguid.json'), stderr: '', exitCode: 0 } })

    const res = await server.inject({
      method: 'POST',
      url: '/v1/pools/tank/datasets/srcA/replicate/plan',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ target: { pool: 'tank', dataset: 'tgt' } }),
    })
    assert.equal(res.statusCode, 503, res.body)
    assert.equal(res.json().error.message, `Could not check which snapshots target 'tank/tgt' shares with 'tank/srcA': ZFS gave no guid ANAS could read for 'tank/tgt@n2' on the target — refusing the replication; nothing was sent. Check it on the target with: zfs get -Hp guid tank/tgt@n2`)
  })

  it('a target listing that gives no guid: the run fails with that sentence, sends nothing and moves no hold', async () => {
    server = createServer({ mock: true, logger: false })
    const mock = mockOf(server)
    mock.clearFixtures()
    poolFixtures(mock)
    mock.addFixture({ command: ZFS, args: zfsSnapshotDetailArgs('tank/srcA'), result: { stdout: captured('srcA-snaps-guid.json'), stderr: '', exitCode: 0 } })
    mock.addFixture({ command: ZFS, args: zfsSnapshotDetailArgs('tank/tgt'), result: { stdout: captured('tgt-snaps-noguid.json'), stderr: '', exitCode: 0 } })
    mock.addFixture({ command: ZFS, result: { stdout: '', stderr: '', exitCode: 0 } })

    const res = await server.inject({
      method: 'POST',
      url: '/v1/pools/tank/datasets/srcA/replicate',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ target: { pool: 'tank', dataset: 'tgt' } }),
    })
    assert.equal(res.statusCode, 202, res.body)
    const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'failed')
    assert.match(job.error!.message, /^Could not check which snapshots target 'tank\/tgt' shares with 'tank\/srcA'/)
    assert.equal(mock.pipelineCalls.length, 0)
    assert.deepEqual(mock.calls.filter(c => c.command === ZFS && (c.args[0] === 'hold' || c.args[0] === 'release' || c.args[0] === 'snapshot')), [])
  })

  // cr5.rg moved this check ahead of the identity rule: the snapshot-first
  // snapshot is not taken yet, so ZFS has given it no guid to compare, and a
  // target that already uses its NAME cannot receive it whatever that
  // snapshot is.
  it('snapshot-first: a target that already uses the new snapshot\'s name refuses before anything is taken', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-12T18:00:00.000Z') })
    const pending = 'snapshot-2026-12-12T18-00-00-000Z'
    server = createServer({ mock: true, logger: false })
    const mock = mockOf(server)
    mock.clearFixtures()
    poolFixtures(mock)
    const target = JSON.parse(captured('tgt-snaps-guid.json')) as { datasets: Record<string, unknown> }
    target.datasets[`tank/tgt@${pending}`] = { name: `tank/tgt@${pending}`, type: 'SNAPSHOT', pool: 'tank', createtxg: '278400', dataset: 'tank/tgt', snapshot_name: pending, properties: { guid: { value: '1' } } }
    mock.addFixture({ command: ZFS, args: zfsSnapshotDetailArgs('tank/srcA'), result: { stdout: captured('srcA-snaps-guid.json'), stderr: '', exitCode: 0 } })
    mock.addFixture({ command: ZFS, args: zfsSnapshotDetailArgs('tank/tgt'), result: { stdout: JSON.stringify(target), stderr: '', exitCode: 0 } })
    mock.addFixture({ command: ZFS, result: { stdout: '', stderr: '', exitCode: 0 } })

    const res = await server.inject({
      method: 'POST',
      url: '/v1/pools/tank/datasets/srcA/replicate',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ target: { pool: 'tank', dataset: 'tgt' }, snapshotFirst: true }),
    })
    assert.equal(res.statusCode, 202, res.body)
    const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'failed')
    assert.equal(job.error!.message, `Target 'tank/tgt' already has a snapshot named '@${pending}', the name this run gives its new snapshot of 'tank/srcA': no snapshot was taken and nothing was sent; run it again`)
    assert.deepEqual(mock.calls.filter(c => c.command === ZFS && c.args[0] === 'snapshot'), [])
    assert.equal(mock.pipelineCalls.length, 0)
  })

  it('the second source\'s task status counts every snapshot behind, never "last replicated @n2"', async () => {
    const mock = new MockExecutor()
    mock.addFixture({ command: ZFS, args: zfsSnapshotDetailArgs('tank/srcB'), result: { stdout: captured('srcB-snaps-guid.json'), stderr: '', exitCode: 0 } })
    mock.addFixture({ command: ZFS, args: zfsSnapshotDetailArgs('tank/tgt'), result: { stdout: captured('tgt-snaps-guid.json'), stderr: '', exitCode: 0 } })
    mock.addFixture({ command: ZFS, result: { stdout: '', stderr: 'unexpected', exitCode: 1 } })
    const task: ReplicationTask = {
      name: 'second',
      source: { pool: 'tank', dataset: 'srcB' },
      target: { pool: 'tank', dataset: 'tgt' },
      schedule: 'daily',
      snapshotFirst: false,
      enabled: true,
      notify: 'on-failure',
    }
    const read = await readTaskTarget(mock, task)
    assert.equal(read.lastReplicatedSnapshot, null)
    assert.equal(read.snapshotsBehind, 2)
    assert.equal(read.targetDrift, undefined, 'no base, so no drift read')
  })
})
