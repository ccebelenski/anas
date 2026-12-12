import type { Job, ReplicatePlan } from '@anas/shared'
import type { MockExecutor } from '../../executor/mock.js'
import type { JobQueue } from '../../jobs/queue.js'
import type { RemotesPaths } from '../../services/replication-remotes.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { zfsListArgs, zfsSnapshotDetailArgs } from '../../parsers/zfs-list.js'
import { createServer } from '../../server.js'
import { replicaGuid } from '../../services/__tests__/snapshot-identity.js'
import { replicationHoldTag } from '../../services/replication-holds.js'
import { buildSshArgv, resolvedRemoteFields } from '../../services/replication-transport.js'
import { settleJobs } from './settle-jobs.js'

const ZFS = '/usr/sbin/zfs'

const IDENTITY = {
  'x-anas-user': 'root@pam',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': randomUUID(),
}
const JSON_HEADERS = { ...IDENTITY, 'content-type': 'application/json' }

const SOURCE = 'testpool/media'
const TARGET = 'backup/media'
const SNAP = 'repl-base'
const REMOTE = { name: 'nas1', host: '10.0.0.9', port: 22, user: 'root' }
const FULL_DRYRUN = `full\t${SOURCE}@${SNAP}\t13424\nsize\t13424\n`
/** The chain's own hold tag (ident.4 (a)) — derived from where the target lives and its dataset. */
const TAG = replicationHoldTag({ kind: 'remote', name: 'nas1' }, TARGET)

function zfsListJson(names: string[]): string {
  const datasets: Record<string, unknown> = {}
  for (const name of names)
    datasets[name] = { name, type: 'FILESYSTEM', pool: name.split('/')[0], properties: {} }
  return JSON.stringify({ datasets })
}

function snapshotListJson(dataset: string, snaps: string[]): string {
  const datasets: Record<string, unknown> = {}
  for (const [i, s] of snaps.entries())
    datasets[`${dataset}@${s}`] = { name: `${dataset}@${s}`, type: 'SNAPSHOT', pool: dataset.split('/')[0], dataset, snapshot_name: s, createtxg: String(i + 1), properties: { guid: { value: replicaGuid(s) } } }
  return JSON.stringify({ datasets })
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

describe('replication to a REMOTE target (Epic 5.5.2)', () => {
  let server: ReturnType<typeof createServer>
  let dir: string
  let paths: RemotesPaths
  const saved: Record<string, string | undefined> = {}

  function setEnv(k: string, v: string) {
    saved[k] = process.env[k]
    process.env[k] = v
  }

  /** Register an `ssh <opts> <cmd…>` fixture for the resolved nas1 remote. */
  function sshFix(mock: MockExecutor, cmd: string[], result: { stdout: string, stderr: string, exitCode: number }) {
    const resolved = resolvedRemoteFields(paths, REMOTE.host, REMOTE.port, REMOTE.user)
    const argv = buildSshArgv(resolved, cmd)
    mock.addFixture({ command: argv[0], args: argv.slice(1), result })
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-remotetarget-'))
    paths = {
      registryFile: join(dir, 'remotes.json'),
      keyPath: join(dir, 'replication_key'),
      knownHostsFile: join(dir, 'known_hosts'),
    }
    setEnv('ANAS_REMOTES_FILE', paths.registryFile)
    setEnv('ANAS_REPL_KEY', paths.keyPath)
    setEnv('ANAS_REPL_KNOWN_HOSTS', paths.knownHostsFile)
    setEnv('ANAS_PVE_MEMBERS', join(dir, 'members.json'))
    setEnv('ANAS_NODENAME', 'node1')
    // Seed the registry with nas1 (version 1).
    await writeFile(paths.registryFile, JSON.stringify({
      version: 1,
      updatedBy: 'node1',
      updatedAt: new Date().toISOString(),
      remotes: [REMOTE],
    }), 'utf-8')

    server = createServer({ mock: true, logger: false })
    const mock = mockOf(server)
    mock.clearFixtures()
    // Local source state.
    mock.addFixture({ command: ZFS, args: zfsListArgs('testpool'), result: { stdout: zfsListJson([SOURCE]), stderr: '', exitCode: 0 } })
    mock.addFixture({ command: ZFS, args: zfsSnapshotDetailArgs(SOURCE), result: { stdout: snapshotListJson(SOURCE, [SNAP]), stderr: '', exitCode: 0 } })
    mock.addFixture({ command: ZFS, args: ['send', '-nvP', '--', `${SOURCE}@${SNAP}`], result: { stdout: FULL_DRYRUN, stderr: '', exitCode: 0 } })
    mock.addFixture({ command: ZFS, args: ['hold', '--', TAG, `${SOURCE}@${SNAP}`], result: { stdout: '', stderr: '', exitCode: 0 } })
    // Remote (ssh) state: pool exists, target dataset absent (→ full), holds ok.
    sshFix(mock, ['zpool', 'list', '-H', '-o', 'name'], { stdout: 'backup\n', stderr: '', exitCode: 0 })
    sshFix(mock, ['zfs', 'list', '-H', '-o', 'name', '--', TARGET], { stdout: '', stderr: 'dataset does not exist', exitCode: 1 })
    sshFix(mock, ['zfs', 'hold', '--', TAG, `${TARGET}@${SNAP}`], { stdout: '', stderr: '', exitCode: 0 })
    sshFix(mock, ['zfs', 'list', '-H', '-t', 'snapshot', '-o', 'name,creation,guid', '-s', 'createtxg', '--', TARGET], { stdout: '', stderr: '', exitCode: 0 })
  })

  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(server)
    await server.close()
    await rm(dir, { recursive: true, force: true })
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined)
        delete process.env[k]
      else
        process.env[k] = v
    }
  })

  it('plan against a remote target: full send, remote pool checked via ssh', async () => {
    const res = await server.inject({
      method: 'POST',
      url: `/v1/pools/testpool/datasets/media/replicate/plan`,
      headers: JSON_HEADERS,
      payload: JSON.stringify({ target: { pool: 'backup', location: { kind: 'remote', name: 'nas1' } } }),
    })
    assert.equal(res.statusCode, 200)
    const plan = res.json().data as ReplicatePlan
    assert.equal(plan.mode, 'full')
    assert.equal(plan.snapshot, SNAP)
    assert.equal(plan.targetExists, false)
    assert.equal(plan.estimatedBytes, 13424)
  })

  // repl.r2: a remote that DID NOT ANSWER is its own refusal — never the
  // missing-pool sentence, which would send the operator after a pool that is
  // there (the shipped_path saw this three times on the node pair).
  it('repl.r2: an ssh that did not answer refuses with its own line, not "pool does not exist"', async () => {
    const mock = mockOf(server)
    const argv = buildSshArgv(resolvedRemoteFields(paths, REMOTE.host, REMOTE.port, REMOTE.user), ['zpool', 'list', '-H', '-o', 'name'])
    const line = 'root@10.0.0.9: Permission denied (publickey,password).'
    mock.prependFixture({ command: argv[0], args: argv.slice(1), result: { stdout: '', stderr: `${line}\n`, exitCode: 255 } })

    const res = await server.inject({
      method: 'POST',
      url: `/v1/pools/testpool/datasets/media/replicate`,
      headers: JSON_HEADERS,
      payload: JSON.stringify({ target: { pool: 'backup', location: { kind: 'remote', name: 'nas1' } } }),
    })
    assert.equal(res.statusCode, 400, res.body)
    assert.equal(res.json().error.message, `Could not list the pools on remote 'nas1': ${line}`)
    assert.doesNotMatch(res.json().error.message, /does not exist/)
    assert.equal(mock.pipelineCalls.length, 0, 'nothing was sent')
    assert.equal(mock.calls.some(c => c.command === '/usr/bin/ssh' && c.args.includes('hold')), false, 'nothing was held')
  })

  it('repl.r2: a remote that ANSWERED without the pool keeps the does-not-exist sentence', async () => {
    const mock = mockOf(server)
    const argv = buildSshArgv(resolvedRemoteFields(paths, REMOTE.host, REMOTE.port, REMOTE.user), ['zpool', 'list', '-H', '-o', 'name'])
    mock.prependFixture({ command: argv[0], args: argv.slice(1), result: { stdout: 'tank\n', stderr: '', exitCode: 0 } })

    const res = await server.inject({
      method: 'POST',
      url: `/v1/pools/testpool/datasets/media/replicate`,
      headers: JSON_HEADERS,
      payload: JSON.stringify({ target: { pool: 'backup', location: { kind: 'remote', name: 'nas1' } } }),
    })
    assert.equal(res.statusCode, 400, res.body)
    assert.equal(res.json().error.message, `Target pool 'backup' does not exist on remote 'nas1'`)
    assert.equal(mock.pipelineCalls.length, 0, 'nothing was sent')
  })

  it('plan: unknown remote name → 400', async () => {
    const res = await server.inject({
      method: 'POST',
      url: `/v1/pools/testpool/datasets/media/replicate/plan`,
      headers: JSON_HEADERS,
      payload: JSON.stringify({ target: { pool: 'backup', location: { kind: 'remote', name: 'ghost' } } }),
    })
    assert.equal(res.statusCode, 400)
    assert.match(res.json().error.message, /not registered/)
  })

  it('run: pipeline is `zfs send | ssh … zfs recv -o readonly=on <target>` with -i/known_hosts/user@host', async () => {
    const res = await server.inject({
      method: 'POST',
      url: `/v1/pools/testpool/datasets/media/replicate`,
      headers: JSON_HEADERS,
      payload: JSON.stringify({ target: { pool: 'backup', location: { kind: 'remote', name: 'nas1' } } }),
    })
    assert.equal(res.statusCode, 202)
    const done = await waitForJob(server, res.json().job.id)
    assert.equal(done.status, 'completed', JSON.stringify(done.error))

    const mock = mockOf(server)
    assert.equal(mock.pipelineCalls.length, 1)
    const call = mock.pipelineCalls[0]
    // Left (producer) is a LOCAL zfs send of the source snapshot.
    assert.equal(call.cmd1, ZFS)
    assert.deepEqual(call.args1, ['send', '--', `${SOURCE}@${SNAP}`])
    // Right (consumer) is ssh into the remote running `zfs recv -o readonly=on`.
    const resolved = resolvedRemoteFields(paths, REMOTE.host, REMOTE.port, REMOTE.user)
    const expected = buildSshArgv(resolved, ['zfs', 'recv', '-o', 'readonly=on', '--', TARGET])
    assert.equal(call.cmd2, expected[0])
    assert.deepEqual(call.args2, expected.slice(1))

    // The remote-side hold on the replicated base went over ssh.
    const heldOverSsh = mock.calls.some(c =>
      c.command === '/usr/bin/ssh' && c.args.includes('zfs') && c.args.includes('hold') && c.args.includes(`${TARGET}@${SNAP}`))
    assert.ok(heldOverSsh, 'expected a remote `ssh … zfs hold` on the target base snapshot')
    // …under this chain's own tag, on both sides, with no hold warning.
    const result = done.result as { holdTag?: string, warnings?: string[] }
    assert.equal(result.holdTag, TAG)
    assert.equal(result.warnings, undefined, JSON.stringify(result.warnings))
  })

  it('cr.64b2-ii step 5: a REMOTE target takes no claim — the run holds source keys only (queue state)', async () => {
    // Park the run on the LOCAL dry-run exec (the estimate is always local),
    // read the lock table while it runs, then release it.
    const mock = mockOf(server)
    mock.prependFixture({ command: ZFS, args: ['send', '-nvP', '--', `${SOURCE}@${SNAP}`], live: { signalsToExit: Number.POSITIVE_INFINITY }, result: { stdout: FULL_DRYRUN, stderr: '', exitCode: 0 } })
    const queue = (server as unknown as { jobQueue: JobQueue }).jobQueue

    const res = await server.inject({
      method: 'POST',
      url: `/v1/pools/testpool/datasets/media/replicate`,
      headers: JSON_HEADERS,
      payload: JSON.stringify({ target: { pool: 'backup', location: { kind: 'remote', name: 'nas1' } } }),
    })
    assert.equal(res.statusCode, 202)
    const id = res.json().job.id
    for (let i = 0; i < 50 && queue.get(id)?.status !== 'running'; i++)
      await new Promise(r => setTimeout(r, 10))
    assert.equal(queue.get(id)?.status, 'running', 'the run job never started')

    // The remote target is not ours to lock: no key names the remote's pool.
    // The source's claim is the §4.2 fallback — this fixture set carries no
    // `zpool get guid` line, so the guid is unread and the pool's NAME key
    // is held, exclusive.
    const held = queue.heldLocks().filter(h => h.holders.includes(id))
    assert.deepEqual(held, [{ key: 'zname:testpool', mode: 'exclusive', holders: [id] }])
    assert.equal(held.some(h => h.key.includes('backup')), false, JSON.stringify(held))

    // Release only once the dry-run child is actually live.
    for (let i = 0; i < 50 && !mock.calls.some(c => c.command === ZFS && c.args[0] === 'send' && c.args[1] === '-nvP'); i++)
      await new Promise(r => setTimeout(r, 10))
    mock.finishLive({ stdout: FULL_DRYRUN, stderr: '', exitCode: 0 })
    const done = await waitForJob(server, id)
    assert.equal(done.status, 'completed', JSON.stringify(done.error))
  })
})
