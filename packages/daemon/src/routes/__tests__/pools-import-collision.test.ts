import type { Job, JobAccepted } from '@anas/shared'
import type { ExecResult } from '../../executor/types.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import { MockExecutor } from '../../executor/mock.js'
import { JobQueue } from '../../jobs/queue.js'
import { ConfirmStore } from '../../safety/confirm.js'
import { createServer } from '../../server.js'
import { jobRoutes } from '../jobs.js'
import { poolRoutes } from '../pools.js'
import { serveBlankInventoryDisks } from './inventory-stub.js'
import { answerLinkProbes } from './link-probes.js'
import { capturedRootMountTable } from './pool-guard-reads.js'
import { settleJobs } from './settle-jobs.js'

/**
 * cr5.im (whole-codebase review, zfs 1 and zfs 2): an import never mounts a
 * pool over something that is already there, and an altroot import is not
 * enabled for boot.
 *
 * The rule: the import's `-N` stage runs the SAME gate list pool create and
 * the mountpoint change run (`mountpointGates`: the system-path refusal, the
 * swap-stage check, a live mountpoint, an fstab line, another dataset's
 * mountpoint) on every stored mountpoint ZFS would mount, and exports the
 * pool again on a refusal. A read that could not see refuses. An altroot
 * import leaves `zfs-import@<pool>.service` alone and says so.
 *
 * The imported pool's `zfs get` rows are the CAPTURED
 * `fixtures/zfs/zfs-get-mountpoint-canmount.txt` (stunt node, pool `npimp`:
 * a root, a child, a snapshot, a `canmount=noauto` child and a zvol),
 * renamed to the pool under test; a collision moves ONE dataset's value.
 */

const ZPOOL = '/usr/sbin/zpool'
const ZFS = '/usr/sbin/zfs'
const SYSTEMCTL = '/usr/bin/systemctl'
const FINDMNT = '/usr/bin/findmnt'
const OK: ExecResult = { stdout: '', stderr: '', exitCode: 0 }
const GET_ARGS = (pool: string): string[] => ['get', '-H', '-r', '-o', 'name,property,value', 'mountpoint,canmount', '--', pool]
const LIST_MOUNTS_ARGS = ['list', '-H', '-o', 'name,mountpoint,mounted']

const IDENTITY_HEADERS = {
  'x-anas-user': 'root@pam',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': randomUUID(),
}
const JSON_HEADERS = { ...IDENTITY_HEADERS, 'content-type': 'application/json' }

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures')

/**
 * The captured `zfs get` rows renamed to `pool` (`npimp` → `pool`, in names
 * and paths alike), with `<pool>/child`'s mountpoint moved to `childAt` when
 * given. The capture's root sits at `/npimp` → `/<pool>`, ZFS's own default.
 * An `altroot` prefixes every path, as ZFS prints them for a pool imported
 * with `-R`.
 */
function capturedGetRows(pool: string, childAt?: string, altroot = ''): string {
  const text = readFileSync(join(FIXTURES, 'zfs/zfs-get-mountpoint-canmount.txt'), 'utf-8')
    .replaceAll('npimp', pool)
    .replaceAll('\tmountpoint\t/', `\tmountpoint\t${altroot}/`)
  return childAt === undefined ? text : text.replace(`${pool}/child\tmountpoint\t${altroot}/${pool}/child\n`, `${pool}/child\tmountpoint\t${childAt}\n`)
}

/**
 * The `zfs list -H -o name,mountpoint,mounted` rows the imported pool adds
 * once it is imported with `-N` (nothing mounted), built from the same
 * captured `zfs get` rows: every filesystem of the pool, its mountpoint, `no`.
 */
function ownListRows(getRows: string): string {
  const rows: string[] = []
  for (const line of getRows.split('\n')) {
    const [name, property, value] = line.split('\t')
    if (property === 'mountpoint' && name && !name.includes('@') && value !== '-')
      rows.push(`${name}\t${value}\tno`)
  }
  return rows.length > 0 ? `${rows.join('\n')}\n` : ''
}

/** Poll a job until it reaches a terminal state. */
async function waitForJob(server: { inject: ReturnType<typeof createServer>['inject'] }, id: string): Promise<Job> {
  for (let i = 0; i < 200; i++) {
    const res = await server.inject({ method: 'GET', url: `/v1/jobs/${id}`, headers: IDENTITY_HEADERS })
    const { job } = res.json() as { job: Job }
    if (job.status === 'completed' || job.status === 'failed')
      return job
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error(`Job ${id} did not finish`)
}

function zpoolCalls(calls: Array<{ command: string, args: string[] }>): string[][] {
  return calls.filter(c => c.command === ZPOOL && (c.args[0] === 'import' || c.args[0] === 'export') && c.args.length > 1).map(c => c.args)
}

/**
 * The dev mock (`createServer({ mock: true })`), as the reviewer's probe ran
 * it: its `findmnt --json` is the captured `mounts/findmnt-full.json` (the
 * live nfs4 mount `/mnt/anas-nfs`), its fstab the captured
 * `mounts/fstab-anas-managed`, its `zfs list` names `testpool/media` at
 * `/testpool/media`. The importable sample pool `oldtank` is given the
 * captured rows with its child moved to `childAt`.
 */
describe('cr5.im: the import runs the create gate list on every stored mountpoint (dev mock)', () => {
  let server: ReturnType<typeof createServer> | undefined

  afterEach(async () => {
    await settleJobs(server)
    await server?.close()
    server = undefined
  })

  async function importOldtank(childAt: string | undefined, body: Record<string, unknown> = { name: 'oldtank' }): Promise<{ job: Job, calls: Array<{ command: string, args: string[] }> }> {
    server = createServer({ mock: true, logger: false })
    const mock = (server as unknown as { executor: MockExecutor }).executor
    mock.prependFixture({ command: ZFS, args: GET_ARGS('oldtank'), result: { stdout: capturedGetRows('oldtank', childAt), stderr: '', exitCode: 0 } })
    const calls: Array<{ command: string, args: string[] }> = []
    const orig = mock.exec.bind(mock)
    mock.exec = async (command: string, args: string[]): Promise<ExecResult> => {
      calls.push({ command, args })
      return orig(command, args)
    }
    const res = await server.inject({ method: 'POST', url: '/v1/pools/import', headers: JSON_HEADERS, payload: JSON.stringify(body) })
    assert.equal(res.statusCode, 202, res.body)
    return { job: await waitForJob(server, (res.json() as JobAccepted).job.id), calls }
  }

  function assertRefusedAndExported(job: Job, calls: Array<{ command: string, args: string[] }>): void {
    assert.equal(job.status, 'failed', JSON.stringify(job))
    // Only the `-N` import ran, and the refusal exported the pool again.
    assert.deepEqual(zpoolCalls(calls), [['import', '-N', '--', 'oldtank'], ['export', 'oldtank']])
    assert.ok(!calls.some(c => c.command === SYSTEMCTL && c.args[0] === 'enable'), 'no boot-import unit is enabled')
    assert.equal(job.error!.code, 'CONFLICT')
    assert.match(job.error!.message, /ANAS imported the pool without mounting it \(-N\) and exported it again, so ZFS mounted nothing/)
    assert.match(job.error!.message, /`zpool import -N oldtank`, then `zfs set mountpoint=<new path> <dataset>`, then `zpool export oldtank`/)
  }

  it('the reviewer\'s scenario: a child stored at the live NFS mount `/mnt/anas-nfs` is refused before any mount', async () => {
    const { job, calls } = await importOldtank('/mnt/anas-nfs')

    assertRefusedAndExported(job, calls)
    assert.match(job.error!.message, /ANAS refused to import pool 'oldtank' because ZFS would mount dataset 'oldtank\/child' at '\/mnt\/anas-nfs' \('\/mnt\/anas-nfs' is already a mountpoint\)\./)
  })

  it('a child stored at another pool\'s dataset mountpoint (`testpool/media`) is refused', async () => {
    const { job, calls } = await importOldtank('/testpool/media')

    assertRefusedAndExported(job, calls)
    assert.match(job.error!.message, /dataset 'oldtank\/child' at '\/testpool\/media' \('\/testpool\/media' is already pool 'testpool\/media' mountpoint\)/)
  })

  it('the pool\'s own parent and child paths are no collision: the captured rows import, the zpool argv identical to main', async () => {
    const { job, calls } = await importOldtank(undefined)

    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.deepEqual(zpoolCalls(calls), [['import', '-N', '--', 'oldtank'], ['export', 'oldtank'], ['import', '--', 'oldtank']])
    assert.deepEqual(calls.filter(c => c.command === SYSTEMCTL).map(c => c.args), [['enable', 'zfs-import@oldtank.service']])
  })
})

/**
 * The same door built on a bare MockExecutor, so each read is served on its
 * own: the captured root-only mount table (`mounts/findmnt-root.json`), the
 * captured `mounts/fstab-anas-managed` as the fstab, and a `zfs list` that
 * names the imported pool's own datasets the way ZFS lists them after `-N`.
 */
describe('cr5.im: each read the import gate takes (bare mock)', () => {
  let server: ReturnType<typeof Fastify> | undefined
  let jobQueue: JobQueue | undefined
  let dir: string | undefined

  afterEach(async () => {
    await settleJobs(jobQueue)
    await server?.close()
    server = undefined
    jobQueue = undefined
    if (dir)
      await rm(dir, { recursive: true, force: true })
    dir = undefined
  })

  interface Reads {
    childAt?: string
    /** The pool's `zfs get` rows, when a test moves more than the child. */
    rows?: string
    findmnt?: ExecResult
    list?: ExecResult
    fstabPath?: string
  }

  async function importPool(reads: Reads, body: Record<string, unknown> = { name: 'oldtank' }): Promise<{ job: Job, ex: MockExecutor }> {
    const ex = new MockExecutor()
    const rows = reads.rows ?? capturedGetRows('oldtank', reads.childAt, typeof body.altroot === 'string' ? body.altroot : '')
    ex.addFixture({ command: ZPOOL, args: ['list', '-j'], results: [{ stdout: JSON.stringify({ pools: {} }), stderr: '', exitCode: 0 }, { stdout: JSON.stringify({ pools: { oldtank: { name: 'oldtank', state: 'ONLINE', properties: {} } } }), stderr: '', exitCode: 0 }] })
    ex.addFixture({ command: ZFS, args: GET_ARGS('oldtank'), result: { stdout: rows, stderr: '', exitCode: 0 } })
    ex.addFixture({ command: ZFS, args: LIST_MOUNTS_ARGS, result: reads.list ?? { stdout: ownListRows(rows), stderr: '', exitCode: 0 } })
    ex.addFixture({ command: FINDMNT, args: ['--json'], result: reads.findmnt ?? { stdout: capturedRootMountTable(), stderr: '', exitCode: 0 } })
    ex.addFixture({ command: ZPOOL, result: OK })
    ex.addFixture({ command: SYSTEMCTL, result: OK })
    // cr5.mt: the mountpoint gate's bounded path walk; these tests are about the collisions.
    answerLinkProbes(ex, 'plain')
    jobQueue = new JobQueue()
    server = Fastify({ logger: false })
    await server.register(jobRoutes, { prefix: '/v1', jobQueue })
    await server.register(poolRoutes, {
      prefix: '/v1',
      executor: ex,
      jobQueue,
      confirmStore: new ConfirmStore(),
      fstabPath: reads.fstabPath ?? join(FIXTURES, 'mounts/fstab-anas-managed'),
    })
    const res = await server.inject({ method: 'POST', url: '/v1/pools/import', headers: JSON_HEADERS, payload: JSON.stringify(body) })
    assert.equal(res.statusCode, 202, res.body)
    return { job: await waitForJob(server, (res.json() as JobAccepted).job.id), ex }
  }

  function zpoolArgv(ex: MockExecutor): string[][] {
    return zpoolCalls(ex.calls)
  }

  it('a child stored at a path an fstab line claims (`/mnt/anas-cifs`, not mounted) is refused', async () => {
    const { job, ex } = await importPool({ childAt: '/mnt/anas-cifs' })

    assert.equal(job.status, 'failed', JSON.stringify(job))
    assert.match(job.error!.message, /dataset 'oldtank\/child' at '\/mnt\/anas-cifs' \('\/mnt\/anas-cifs' is already claimed in fstab\)/)
    assert.deepEqual(zpoolArgv(ex), [['import', '-N', '--', 'oldtank'], ['export', 'oldtank']])
    assert.ok(!ex.calls.some(c => c.command === SYSTEMCTL), 'no boot-import unit is enabled')
  })

  it('each dataset\'s own row in the post-`-N` listing is not "another dataset", and parent/child paths do not collide: the import completes, argv identical to main', async () => {
    const { job, ex } = await importPool({})

    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.deepEqual(zpoolArgv(ex), [['import', '-N', '--', 'oldtank'], ['export', 'oldtank'], ['import', '--', 'oldtank']])
    assert.deepEqual(ex.calls.filter(c => c.command === SYSTEMCTL).map(c => c.args), [['enable', 'zfs-import@oldtank.service']])
    assert.equal(job.result, null)
  })

  it('two datasets of the imported pool stored at the SAME path are a collision: both are named, the pool is exported again (review F1, case D)', async () => {
    // The captured rows with `oldtank/child` (canmount=on) and `oldtank/quiet`
    // (canmount=noauto, still judged) both moved to `/srv/same`: ZFS would
    // mount one over the other. Rule 4 excepts parent/child PATHS only.
    const rows = capturedGetRows('oldtank')
      .replace('oldtank/child\tmountpoint\t/oldtank/child\n', 'oldtank/child\tmountpoint\t/srv/same\n')
      .replace('oldtank/quiet\tmountpoint\t/oldtank/quiet\n', 'oldtank/quiet\tmountpoint\t/srv/same\n')
    const { job, ex } = await importPool({ rows })

    assert.equal(job.status, 'failed', JSON.stringify(job))
    assert.equal(job.error!.code, 'CONFLICT')
    assert.match(job.error!.message, /dataset 'oldtank\/child' at '\/srv\/same' \('\/srv\/same' is already pool 'oldtank\/quiet' mountpoint\)/)
    assert.match(job.error!.message, /dataset 'oldtank\/quiet' at '\/srv\/same' \('\/srv\/same' is already pool 'oldtank\/child' mountpoint\)/)
    assert.deepEqual(zpoolArgv(ex), [['import', '-N', '--', 'oldtank'], ['export', 'oldtank']])
    assert.ok(!ex.calls.some(c => c.command === SYSTEMCTL), 'no boot-import unit is enabled')
  })

  it('a mount table that could not be read refuses, exports the pool again and names the read', async () => {
    const { job, ex } = await importPool({ findmnt: { stdout: '', stderr: '', exitCode: 127 } })

    assert.equal(job.status, 'failed', JSON.stringify(job))
    assert.equal(job.error!.code, 'UNAVAILABLE')
    assert.match(job.error!.message, /ANAS refused to import pool 'oldtank': ANAS could not read the kernel mount table \(findmnt\)/)
    assert.deepEqual(zpoolArgv(ex), [['import', '-N', '--', 'oldtank'], ['export', 'oldtank']])
  })

  it('a `zfs list` that could not be read refuses, exports the pool again and names the read', async () => {
    // The failing stderr is the captured zfs shape (iscsi/zfs-list-t-volume-absent.stderr.txt).
    const stderr = readFileSync(join(FIXTURES, 'iscsi/zfs-list-t-volume-absent.stderr.txt'), 'utf-8').trim()
    const { job, ex } = await importPool({ list: { stdout: '', stderr, exitCode: 1 } })

    assert.equal(job.status, 'failed', JSON.stringify(job))
    assert.equal(job.error!.code, 'UNAVAILABLE')
    assert.match(job.error!.message, /ANAS could not list the ZFS datasets \(zfs list: cannot open/)
    assert.deepEqual(zpoolArgv(ex), [['import', '-N', '--', 'oldtank'], ['export', 'oldtank']])
  })

  it('an fstab that could not be read refuses, exports the pool again and names the read', async () => {
    // A directory where the file should be: the owner answers `unreadable` (EISDIR).
    dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 'cr5im-'))
    const { job, ex } = await importPool({ fstabPath: dir })

    assert.equal(job.status, 'failed', JSON.stringify(job))
    assert.equal(job.error!.code, 'UNAVAILABLE')
    assert.match(job.error!.message, /ANAS refused to import pool 'oldtank' because its mountpoint check could not read what it needs \(.*could not be read \(EISDIR/)
    assert.deepEqual(zpoolArgv(ex), [['import', '-N', '--', 'oldtank'], ['export', 'oldtank']])
  })

  it('an altroot import does not enable the boot-import unit, and its result says so in one warning', async () => {
    const { job, ex } = await importPool({}, { name: 'oldtank', altroot: '/mnt/inspect' })

    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.deepEqual(zpoolArgv(ex), [['import', '-N', '-R', '/mnt/inspect', '--', 'oldtank'], ['export', 'oldtank'], ['import', '-R', '/mnt/inspect', '--', 'oldtank']])
    assert.ok(!ex.calls.some(c => c.command === SYSTEMCTL), 'systemctl never ran')
    const warnings = (job.result as { warnings?: string[] }).warnings
    assert.equal(warnings?.length, 1)
    assert.equal(warnings![0], 'ANAS did not enable zfs-import@oldtank.service, because you imported \'oldtank\' under the altroot \'/mnt/inspect\' and that unit imports it at boot without the altroot, at its stored mountpoints; export the pool and import it again without an altroot when you want it imported at boot')
  })
})

/**
 * The dataset read the gate list shares fails CLOSED at every door it serves
 * (cr5.im: one list, so create and the mountpoint change take the same
 * read): a `zfs list` that exits non-zero once found "no collision" (3.27's
 * fail-open read). The failing stderr is the captured zfs shape.
 */
describe('cr5.im: an unreadable `zfs list` refuses create and the mountpoint change at the door', () => {
  let server: ReturnType<typeof createServer> | undefined

  afterEach(async () => {
    await settleJobs(server)
    await server?.close()
    server = undefined
  })

  function failingList(): void {
    const stderr = readFileSync(join(FIXTURES, 'iscsi/zfs-list-t-volume-absent.stderr.txt'), 'utf-8').trim()
    ;(server as unknown as { executor: MockExecutor }).executor.prependFixture({ command: ZFS, args: LIST_MOUNTS_ARGS, result: { stdout: '', stderr, exitCode: 1 } })
  }

  it('create: 503 UNAVAILABLE naming the read, no job', async () => {
    server = createServer({ mock: true, logger: false })
    serveBlankInventoryDisks(server, ['d1', 'd2'])
    failingList()

    const res = await server.inject({ method: 'POST', url: '/v1/pools', headers: JSON_HEADERS, payload: JSON.stringify({ name: 'newtank', dataVdevs: [{ type: 'mirror', disks: ['d1', 'd2'] }] }) })

    assert.equal(res.statusCode, 503, res.body)
    assert.equal(res.json().error.code, 'UNAVAILABLE')
    assert.match(res.json().error.message, /ANAS could not list the ZFS datasets \(zfs list: cannot open .*\), so it cannot check whether '\/newtank' is already another dataset's mountpoint/)
  })

  it('mountpoint change: 503 UNAVAILABLE naming the read, no job', async () => {
    server = createServer({ mock: true, logger: false })
    failingList()

    const res = await server.inject({ method: 'PUT', url: '/v1/pools/testpool/mountpoint', headers: JSON_HEADERS, payload: JSON.stringify({ mountpoint: '/srv/newhome' }) })

    assert.equal(res.statusCode, 503, res.body)
    assert.equal(res.json().error.code, 'UNAVAILABLE')
    assert.match(res.json().error.message, /ANAS could not list the ZFS datasets \(zfs list: cannot open .*\), so it cannot check whether '\/srv\/newhome' is already another dataset's mountpoint/)
  })
})
