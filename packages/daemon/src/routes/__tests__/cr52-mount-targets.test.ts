import type { Job, JobAccepted } from '@anas/shared'
import type { FastifyInstance } from 'fastify'
import type { MockExecutor } from '../../executor/mock.js'
import type { ExecResult } from '../../executor/types.js'
import type { JobQueue } from '../../jobs/queue.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, readlinkSync } from 'node:fs'
import fsp, { chmod, mkdir, mkdtemp, readFile, rm, rmdir, symlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from '../../server.js'
import { serveBlankInventoryDisks } from './inventory-stub.js'
import { answerLinkProbes, STAT_TIMED_OUT, statFailure } from './link-probes.js'
import { settleJobs } from './settle-jobs.js'

/**
 * Story cr.52 (review H1 + L4's daemon half): ONE shared `mountTargetRefusal`
 * at EVERY door that sets a mountpoint — remote mount, pool create and
 * mountpoint change, dataset create, AHR create and
 * mountpoint — asked at the route AND in the job, answering 409 CONFLICT with
 * the one reason `system-mount-target`. Probes over the REAL routes and the
 * fake executor: every refused door refuses, a planted symlink in the parent
 * chain is caught by realpath, legal mountpoints still 202 / confirm as before,
 * and a job that waits in a full queue re-runs the gate when the filesystem
 * swerves between the two doors.
 *
 * The mounts door's legal-202s use tmpdir paths (the create job MKDIRs its
 * mountpoint on the real filesystem, so the tests never write to the host's
 * `/srv` or `/mnt`); the `/srv` and `/mnt/anas-*` legal shapes are proven
 * through the pool door, whose `-m` argv the mock swallows.
 */

const __dirname = dirname(fileURLToPath(import.meta.url))
const FIXTURES = join(__dirname, '../../fixtures')
const fixture = (rel: string): string => readFileSync(join(FIXTURES, rel), 'utf-8')

const ZFS = '/usr/sbin/zfs'
const ZPOOL = '/usr/sbin/zpool'
const MOUNT = '/usr/bin/mount'

const IDENTITY_HEADERS = {
  'x-anas-user': 'root@pam',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': randomUUID(),
}
const JSON_HEADERS = { ...IDENTITY_HEADERS, 'content-type': 'application/json' }

/**
 * Build a mock server whose mount-door link probes (`stat -c %F`, `realpath -e`)
 * run against the REAL temp tree the test plants its symlinks in, not the mock
 * (cr5.mt rule 1: the doors read through bounded children; a mock that answers
 * them with the capacity fixture fails the walk open). Everything else — mount,
 * zfs, findmnt — stays mocked. See link-probes.ts.
 */
function serve(): ReturnType<typeof createServer> {
  const server = createServer({ mock: true, logger: false })
  answerLinkProbes((server as unknown as { executor: MockExecutor }).executor, 'real')
  return server
}

function refusalIs(res: Awaited<ReturnType<FastifyInstance['inject']>>): string {
  assert.equal(res.statusCode, 409, res.body)
  const { error } = res.json() as { error: { code: string, reason: string, message: string } }
  assert.equal(error.code, 'CONFLICT', res.body)
  assert.equal(error.reason, 'system-mount-target', res.body)
  return error.message
}

/** Poll a job until it reaches a terminal state. */
async function waitForJob(server: ReturnType<typeof createServer>, id: string): Promise<Job> {
  for (let i = 0; i < 80; i++) {
    const res = await server.inject({ method: 'GET', url: `/v1/jobs/${id}`, headers: IDENTITY_HEADERS })
    const { job } = res.json() as { job: Job }
    if (job.status === 'completed' || job.status === 'failed')
      return job
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`Job ${id} did not finish`)
}

/**
 * Record every command the mock executor issues. cr.52s-c: exec `opts` ride
 * through to the mock AND into the record (the fd path of an inherited
 * descriptor, resolved the same best-effort way the mock records it) — the old
 * spy dropped the third argument, so an `fdPaths` assertion over a spied call
 * could never see the fd, and the mock never recorded it either.
 */
function spyExecutor(server: ReturnType<typeof createServer>): Array<{ command: string, args: string[], fdPaths?: (string | null)[] }> {
  const mock = (server as unknown as { executor: MockExecutor }).executor
  const calls: Array<{ command: string, args: string[], fdPaths?: (string | null)[] }> = []
  const orig = mock.exec.bind(mock)
  mock.exec = async (command: string, args: string[], opts?: Parameters<typeof orig>[2]): Promise<ExecResult> => {
    calls.push({
      command,
      args,
      ...(opts?.inheritedFds && opts.inheritedFds.length > 0
        ? { fdPaths: opts.inheritedFds.map((fd) => {
            try {
              return readlinkSync(`/proc/self/fd/${fd}`)
            }
            catch {
              return null
            }
          }) }
        : {}),
    })
    return orig(command, args, opts)
  }
  return calls
}

/**
 * Make `dest` and every ancestor of it read as ROOT-OWNED and not
 * group/other-writable to the daemon's lstat (the swap-stage rule's input), as
 * a real root-owned tree would — the test user cannot chown, so the ownership
 * is faked at the one call the rule reads (cr.52s-a). `node:fs/promises` is
 * patched and the builtin's ESM bindings re-synced so the daemon's named
 * `lstat` import sees it; a symlink keeps its type bits. Returns the undo.
 */
function fakeRootOwnedChain(dest: string): () => void {
  const real = fsp.lstat
  const covered = (p: unknown): boolean => typeof p === 'string' && p !== '/' && (dest === p || dest.startsWith(`${p}/`))
  const faked = async (p: Parameters<typeof fsp.lstat>[0], opts?: Parameters<typeof fsp.lstat>[1]): Promise<unknown> => {
    const st = await real(p, opts as never)
    if (!covered(p))
      return st
    return Object.assign(Object.create(Object.getPrototypeOf(st) as object) as object, st, { uid: 0, mode: Number(st.mode) & ~0o022 })
  }
  ;(fsp as unknown as { lstat: unknown }).lstat = faked
  syncBuiltinESMExports()
  return () => {
    ;(fsp as unknown as { lstat: unknown }).lstat = real
    syncBuiltinESMExports()
  }
}

function mountpointReservedByPveFirst(res: Awaited<ReturnType<FastifyInstance['inject']>>): void {
  assert.equal(res.statusCode, 409, res.body)
  const { error } = res.json() as { error: { code: string } }
  assert.notEqual(error.code, 'CONFIRMATION_REQUIRED', res.body)
  assert.notEqual(error.code, 'VALIDATION_ERROR', res.body)
}

describe('cr.52 — one shared mountTargetRefusal at every mountpoint door', () => {
  let server: ReturnType<typeof createServer> | undefined
  let dir: string
  let fstabPath: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-cr52-'))
    fstabPath = join(dir, 'fstab')
    await writeFile(fstabPath, fixture('mounts/fstab-anas-managed'))
    process.env.ANAS_FSTAB_PATH = fstabPath
    process.env.ANAS_CREDS_DIR = join(dir, 'creds')
    process.env.ANAS_STORAGE_CFG = join(FIXTURES, 'pve/storage.cfg')
  })

  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(server)
    await server?.close()
    server = undefined
    delete process.env.ANAS_FSTAB_PATH
    delete process.env.ANAS_CREDS_DIR
    delete process.env.ANAS_STORAGE_CFG
    await rm(dir, { recursive: true, force: true })
  })

  // --- The remote mount door ----------------------------------------------
  describe('remote mount add', () => {
    const create = (mountpoint: string, mountNow = false) => server!.inject({
      method: 'POST',
      url: '/v1/mounts',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ type: 'nfs', server: '127.0.0.1', remotePath: '/export', mountpoint, persistent: false, mountNow }),
    })

    it('refuses /root/.ssh with the shared 409 — the credential tree cr.18 let pass', async () => {
      server = serve()
      const calls = spyExecutor(server)
      const message = refusalIs(await create('/root/.ssh'))
      assert.match(message, /protected/)
      assert.deepEqual(calls.filter(c => c.command === MOUNT), [], 'no mount argv')
      assert.equal(await readFile(fstabPath, 'utf8'), fixture('mounts/fstab-anas-managed'), 'fstab untouched')
    })

    it('refuses /var/spool/cron and /var/lib/pve with the shared 409', async () => {
      server = serve()
      refusalIs(await create('/var/spool/cron'))
      refusalIs(await create('/var/lib/pve'))
    })

    it('a planted symlink in the PARENT chain is refused by realpath, not the lexical list', async () => {
      server = serve()
      // A legal-looking mountpoint under a real directory that is actually a
      // symlink to /etc — the typed path trips nothing, the resolved one does.
      const mnt = join(dir, 'mnt')
      await mkdir(mnt)
      await symlink('/etc', join(mnt, 'laundered'))
      // cr.52r D2/D3: a symlink ANYWHERE in the existing parent chain is
      // refused outright (the flyleaf is named), not only when it launders.
      const message = refusalIs(await create(join(mnt, 'laundered', 'data')))
      assert.match(message, /laundered/)
      assert.match(message, /is a symlink/)
    })

    it('a legal (tmpdir-mounted) mountpoint still 202s and completes', async () => {
      // The create job MKDIRs the mountpoint on the real filesystem, so the
      // mounts door's legal-202 shapes use the tmpdir — never the host's /mnt.
      // The /mnt/anas-* and /srv legal shapes are proven through the pool door
      // below, whose `-m` argv the mock swallows.
      server = serve()
      const calls = spyExecutor(server)
      const mp = join(dir, 'anas-legal')
      const res = await create(mp, true) // mountNow: the job runs the mount argv
      assert.equal(res.statusCode, 202, res.body)
      const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      const mountCall = calls.find(c => c.command === MOUNT)
      assert.ok(mountCall, 'the mountNow path ran the mount argv')
      assert.equal(mountCall!.args[0], '-c', 'cr.52: the mount job runs mount -c (canonicalised target)')
      // cr.52s-c (item c): the spied call now sees the fd too — the inherited
      // descriptor resolves to the opened mountpoint directory (the old spy
      // dropped exec's opts, so this could never read the fd).
      assert.equal(mountCall!.fdPaths?.[0], mp, 'the spied call records the opened directory as fdPaths[0]')
    })

    it('cr.52r D3 — the mountNow job mounts DIRECTLY through the daemon-opened dir: argv carries /proc/self/fd/3, fdPaths records the directory', async () => {
      server = serve()
      const mp = join(dir, 'anas-d3-legal')
      const res = await create(mp, true)
      assert.equal(res.statusCode, 202, res.body)
      const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      const mock = (server as unknown as { executor: MockExecutor }).executor
      const mountCall = mock.calls.find(c => c.command === MOUNT)
      assert.ok(mountCall, 'the mountNow job ran a mount argv')
      assert.equal(mountCall!.args.at(-1), '/proc/self/fd/3/.')
      assert.equal(mountCall!.fdPaths?.[0], mp, 'the inherited fd resolves to the opened mountpoint directory')
    })

    it('a non-empty existing directory confirms exactly as before (L4: sentence names §2)', async () => {
      server = serve()
      const mp = join(dir, 'occupied')
      await mkdir(mp)
      await writeFile(join(mp, 'x.txt'), 'stay')
      const first = await create(mp)
      assert.equal(first.statusCode, 409, first.body)
      const body = first.json() as { error: { code: string, message: string } }
      assert.equal(body.error.code, 'CONFIRMATION_REQUIRED', first.body)
      assert.match(body.error.message, /mountpoint must be an empty directory/, 'the confirm agrees with §2 Mounts')
      const res = await server.inject({
        method: 'POST',
        url: '/v1/mounts',
        headers: { ...JSON_HEADERS, 'x-anas-confirm': first.headers['x-anas-confirm-code'] as string },
        payload: JSON.stringify({ type: 'nfs', server: '127.0.0.1', remotePath: '/export', mountpoint: mp, persistent: false, mountNow: false }),
      })
      assert.equal(res.statusCode, 202, res.body)
      const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
    })

    it('an UNLISTABLE existing directory confirms too — a failed read is not empty (cr4.conf D-24)', async () => {
      // The empty-mountpoint read could not run (EACCES on a mode-000 dir),
      // which the old code read as an empty folder: no confirm, straight to
      // the job. A folder nobody could list may well hold data, and mounting
      // over it hides it exactly like a visibly non-empty one — so it asks
      // for the same confirmation, and the sentence names the failed read
      // with its error code.
      server = serve()
      const mp = join(dir, 'unlistable')
      await mkdir(mp)
      await writeFile(join(mp, 'x.txt'), 'stay')
      await chmod(mp, 0o000)
      try {
        const first = await create(mp)
        assert.equal(first.statusCode, 409, first.body)
        const body = first.json() as { error: { code: string, message: string, warnings: string[] } }
        assert.equal(body.error.code, 'CONFIRMATION_REQUIRED', first.body)
        assert.match(body.error.message, /could not be listed \(EACCES\)/)
        assert.match(body.error.message, /mountpoint must be an empty directory/)
        // cr4.conf fold 5: the sentence ends with what the operator can run.
        assert.match(body.error.message, /Run ls -la .* as root to see what is in it before you confirm\.$/)
        assert.match(body.error.warnings[0], /could not be listed/)
        assert.match(body.error.warnings[0], /hide whatever is inside it until unmounted/)
        const res = await server.inject({
          method: 'POST',
          url: '/v1/mounts',
          headers: { ...JSON_HEADERS, 'x-anas-confirm': first.headers['x-anas-confirm-code'] as string },
          payload: JSON.stringify({ type: 'nfs', server: '127.0.0.1', remotePath: '/export', mountpoint: mp, persistent: false, mountNow: false }),
        })
        assert.equal(res.statusCode, 202, res.body)
        const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
        assert.equal(job.status, 'completed', JSON.stringify(job.error))
      }
      finally {
        // The temp tree must be removable again.
        await chmod(mp, 0o700)
      }
    })
  })

  // --- Pool create and mountpoint change ------------------------------------
  describe('ZFS pool doors', () => {
    const DISK_IDS = ['d1', 'd2']
    const create = (mountpoint: string | undefined) => server!.inject({
      method: 'POST',
      url: '/v1/pools',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ name: 'newpool', dataVdevs: [{ type: 'mirror', disks: DISK_IDS }], mountpoint }),
    })
    const move = (mountpoint: string) => server!.inject({
      method: 'PUT',
      url: '/v1/pools/testpool/mountpoint',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ mountpoint }),
    })

    it('pool create at /etc → 409, never a zpool create argv (H1 reads the route over the fake)', async () => {
      server = serve()
      const calls = spyExecutor(server)
      const message = refusalIs(await create('/etc'))
      assert.match(message, /system path/)
      assert.ok(!calls.some(c => c.command === ZPOOL && c.args[0] === 'create'), 'no zpool create')
    })

    it('pool mountpoint change to /etc → 409 (NOT a confirm), no zfs set', async () => {
      server = serve()
      const calls = spyExecutor(server)
      const res = await move('/etc')
      mountpointReservedByPveFirst(res)
      refusalIs(res)
      assert.ok(!calls.some(c => c.command === ZFS && c.args[0] === 'set'), 'no zfs set')
      assert.equal(res.json().error.code, 'CONFLICT')
    })

    it('legal mountpoints under /mnt/anas-* and /srv still create — 202 and the job completes', async () => {
      server = serve()
      serveBlankInventoryDisks(server, DISK_IDS)
      for (const mp of ['/mnt/anas-tank/data', '/srv/tank-data']) {
        const res = await create(mp)
        assert.equal(res.statusCode, 202, `${mp}: ${res.body}`)
        const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
        assert.equal(job.status, 'completed', `${mp}: ${JSON.stringify(job.error)}`)
      }
    })
  })

  // --- Dataset create ------------------------------------------------------
  describe('dataset doors', () => {
    const createDataset = (mountpoint: string) => server!.inject({
      method: 'POST',
      url: '/v1/pools/testpool/datasets',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ path: 'cr52probe', properties: { mountpoint } }),
    })

    it('dataset create with mountpoint=/usr/bin → 409, no zfs create (H1 probe line)', async () => {
      server = serve()
      const calls = spyExecutor(server)
      const message = refusalIs(await createDataset('/usr/bin'))
      assert.match(message, /system path/)
      assert.ok(!calls.some(c => c.command === ZFS && c.args[0] === 'create'), 'no zfs create')
    })

    it('dataset create with a legal /srv mountpoint still 202s and creates', async () => {
      server = serve()
      const calls = spyExecutor(server)
      const res = await createDataset('/srv/cr52-legal')
      assert.equal(res.statusCode, 202, res.body)
      const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      const createArgs = calls.find(c => c.command === ZFS && c.args[0] === 'create')?.args
      assert.ok(createArgs?.includes('mountpoint=/srv/cr52-legal'), JSON.stringify(createArgs))
    })

    it('AHR create at /etc → 409 before any disk is touched', async () => {
      server = serve()
      const calls = spyExecutor(server)
      const res = await server.inject({
        method: 'POST',
        url: '/v1/ahr',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ name: 'apro', tier: 'ahr1', disks: ['d1'], mountpoint: '/etc' }),
      })
      const message = refusalIs(res)
      assert.match(message, /system path/)
      assert.ok(!calls.some(c => ['/usr/sbin/wipefs', '/usr/sbin/sgdisk'].includes(c.command)), 'no disk touched')
    })

    it('AHR mountpoint change to /etc → 409, not a confirm', async () => {
      server = serve()
      const res = await server.inject({
        method: 'PUT',
        url: '/v1/ahr/ahr0/mountpoint',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ mountpoint: '/etc' }),
      })
      mountpointReservedByPveFirst(res)
      refusalIs(res)
    })
  })

  // --- The job re-gate (full-queue pattern, like mover-source-locks) --------
  describe('the job re-runs the refusal under its lock', () => {
    it('a remote mount whose parent becomes a symlink while it waits in a full queue refuses in the job — no mkdir, no mount', async () => {
      server = serve()
      const queue = (server as unknown as { jobQueue: JobQueue }).jobQueue
      const calls = spyExecutor(server)

      // A legal mountpoint: a real, empty directory under the tmpdir.
      const mnt = join(dir, 'mnt')
      await mkdir(mnt)
      const mp = join(mnt, 'target')

      // Fill the four queue slots so the accepted create sits QUEUED.
      let release!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      for (let i = 0; i < 4; i++)
        queue.submit('test.hold', { user: 'root@pam', uid: 0 }, () => held)

      const res = await server.inject({
        method: 'POST',
        url: '/v1/mounts',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ type: 'nfs', server: '127.0.0.1', remotePath: '/export', mountpoint: mp, persistent: false, mountNow: true }),
      })
      assert.equal(res.statusCode, 202, res.body)
      const id = (res.json() as JobAccepted).job.id
      assert.equal(queue.get(id)?.status, 'queued', 'the create waits behind the held slots')

      // The flip: the parent is swapped for a symlink to /etc while the job waits.
      await rmdir(mnt)
      await symlink('/etc', mnt)

      release()
      const job = await waitForJob(server, id)
      assert.equal(job.status, 'failed', JSON.stringify(job))
      assert.equal(job.error?.code, 'CONFLICT', JSON.stringify(job.error))
      assert.match(job.error!.message, /parent path is a symlink/)
      assert.ok(!calls.some(c => c.command === MOUNT), 'no mount argv ran')
      // The flip swapped the parent for a symlink to /etc, so the job's mkdir
      // would have created /etc/target. The refusal stopped the job BEFORE the
      // body — prove nothing landed on the real system through the symlink.
      const fsProbe = await import('node:fs/promises')
      const lstatTarget = await fsProbe.lstat('/etc/target').then(() => true, () => false)
      assert.equal(lstatTarget, false, 'the refused job never mkdir\'d through the planted symlink')
    })
  })

  // --- cr.52s-f F6: the AHR create and move doors never mkdir -p a chain ----
  describe('cr.52s-f F6 — the AHR doors refuse a missing parent naming it', () => {
    it('AHR create at a mountpoint whose parent is missing → 409 naming the parent — no wipe, no chain', async () => {
      server = serve()
      const calls = spyExecutor(server)
      const mp = join(dir, 'no-base-f6', 'apro')
      const res = await server.inject({
        method: 'POST',
        url: '/v1/ahr',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ name: 'apro', tier: 'ahr1', disks: ['d1'], mountpoint: mp }),
      })
      assert.equal(res.statusCode, 409, res.body)
      const { error } = res.json() as { error: { code: string, message: string } }
      assert.equal(error.code, 'CONFLICT', res.body)
      assert.ok(error.message.includes(join(dir, 'no-base-f6')), `names the missing parent: ${error.message}`)
      assert.match(error.message, /does not exist/)
      assert.ok(!calls.some(c => ['/usr/sbin/wipefs', '/usr/sbin/sgdisk'].includes(c.command)), 'no disk touched')
      assert.equal(await fsp.lstat(join(dir, 'no-base-f6')).then(() => true, () => false), false, 'the missing parent was NOT created')
    })

    it('AHR move to a path whose parent is missing → 409 naming the parent — no confirm, nothing unmounted, no chain', async () => {
      server = serve()
      const calls = spyExecutor(server)
      const mp = join(dir, 'no-base-move', 'newhome')
      const res = await server.inject({
        method: 'PUT',
        url: '/v1/ahr/ahr0/mountpoint',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ mountpoint: mp }),
      })
      assert.equal(res.statusCode, 409, res.body)
      const { error } = res.json() as { error: { code: string, message: string } }
      assert.equal(error.code, 'CONFLICT', res.body)
      assert.equal(res.headers['x-anas-confirm-code'], undefined, 'no confirm is offered for a move with nowhere to go')
      assert.ok(error.message.includes(join(dir, 'no-base-move')), `names the missing parent: ${error.message}`)
      assert.match(error.message, /does not exist/)
      assert.equal(calls.filter(c => c.command === '/usr/bin/umount').length, 0, 'nothing was unmounted')
      assert.equal(await fsp.lstat(join(dir, 'no-base-move')).then(() => true, () => false), false, 'no chain was created')
    })

    it('AHR move whose new parent is a planted symlink → refused at the route, nothing created through the link', async () => {
      server = serve()
      const calls = spyExecutor(server)
      const mnt = join(dir, 'mnt-f6')
      const victim = join(dir, 'victim-f6')
      await mkdir(mnt)
      await mkdir(victim)
      await symlink(victim, join(mnt, 'laundered'))
      const message = refusalIs(await server.inject({
        method: 'PUT',
        url: '/v1/ahr/ahr0/mountpoint',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ mountpoint: join(mnt, 'laundered', 'newhome') }),
      }))
      assert.match(message, /laundered/)
      assert.match(message, /is a symlink/)
      assert.equal(calls.filter(c => c.command === '/usr/bin/umount').length, 0, 'nothing was unmounted')
      assert.equal(await fsp.lstat(join(victim, 'newhome')).then(() => true, () => false), false, 'nothing was created through the planted link')
    })

    it('AHR move to an EXISTING empty leaf proceeds — the job mounts at the leaf it did not have to make', async () => {
      server = serve()
      const calls = spyExecutor(server)
      const parent = join(dir, 'exists-f6')
      const leaf = join(parent, 'home')
      await mkdir(parent)
      await mkdir(leaf) // the operator's own directory — an existing leaf is success
      const payload = JSON.stringify({ mountpoint: leaf })
      const first = await server.inject({ method: 'PUT', url: '/v1/ahr/ahr0/mountpoint', headers: JSON_HEADERS, payload })
      assert.equal(first.statusCode, 409, first.body)
      assert.equal(first.json().error.code, 'CONFIRMATION_REQUIRED', first.body)
      const res = await server.inject({
        method: 'PUT',
        url: '/v1/ahr/ahr0/mountpoint',
        headers: { ...JSON_HEADERS, 'x-anas-confirm': first.headers['x-anas-confirm-code'] as string },
        payload,
      })
      assert.equal(res.statusCode, 202, res.body)
      const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      const mountCall = calls.find(c => c.command === '/usr/bin/mount' && c.args.at(-1) === '/proc/self/fd/3/.')
      assert.ok(mountCall, 'the move mounted through the daemon-opened directory')
      assert.equal(mountCall!.fdPaths?.[0], leaf, 'the fd resolves to the existing leaf')
      assert.equal(await fsp.lstat(leaf).then(() => true, () => false), true, 'the existing leaf stands')
    })
  })

  // ---------------------------------------------------------------------------
  // cr.52r — the refined rules, probed at the real doors
  // ---------------------------------------------------------------------------

  // --- D1: an ANCESTOR of a protected root refuses at every door ------------
  describe('cr.52r D1 — an ancestor of a protected root refuses at every door', () => {
    // `/var/spool` is strictly ABOVE `/var/spool/cron` — a mount there would
    // hide the subtree the protected root guards (cr.52r D1: only the
    // "at or under" rule existed before, so `/home/alice`, `/var/spool`,
    // `/var/lib` and `/mnt` all slipped through).
    const ANCESTOR = '/var/spool'
    const ancestorSentence = (message: string): void => assert.match(message, /an ancestor of the protected '/)

    it('remote mount at an ancestor of a protected root → 409', async () => {
      server = serve()
      const calls = spyExecutor(server)
      ancestorSentence(refusalIs(await server.inject({
        method: 'POST',
        url: '/v1/mounts',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ type: 'nfs', server: '127.0.0.1', remotePath: '/export', mountpoint: ANCESTOR, persistent: false }),
      })))
      assert.deepEqual(calls.filter(c => c.command === MOUNT), [])
    })

    it('every one of the four pre-D1 ancestors refuses at the remote door — /home/alice, /var/spool, /var/lib, /mnt', async () => {
      server = serve()
      const calls = spyExecutor(server)
      for (const ancestor of ['/home/alice', '/var/spool', '/var/lib', '/mnt']) {
        const message = refusalIs(await server.inject({
          method: 'POST',
          url: '/v1/mounts',
          headers: JSON_HEADERS,
          payload: JSON.stringify({ type: 'nfs', server: '127.0.0.1', remotePath: '/export', mountpoint: ancestor, persistent: false }),
        }))
        ancestorSentence(message)
      }
      assert.deepEqual(calls.filter(c => c.command === MOUNT), [])
    })

    it('pool create at an ancestor → 409, never a zpool create', async () => {
      server = serve()
      const calls = spyExecutor(server)
      ancestorSentence(refusalIs(await server.inject({
        method: 'POST',
        url: '/v1/pools',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ name: 'ancpool', dataVdevs: [{ type: 'mirror', disks: ['d1', 'd2'] }], mountpoint: ANCESTOR }),
      })))
      assert.ok(!calls.some(c => c.command === ZPOOL && c.args[0] === 'create'))
    })

    it('pool mountpoint change to an ancestor → 409, no zfs set', async () => {
      server = serve()
      const calls = spyExecutor(server)
      ancestorSentence(refusalIs(await server.inject({
        method: 'PUT',
        url: '/v1/pools/testpool/mountpoint',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ mountpoint: ANCESTOR }),
      })))
      assert.ok(!calls.some(c => c.command === ZFS && c.args[0] === 'set'))
    })

    it('dataset create at an ancestor → 409, no zfs create', async () => {
      server = serve()
      const calls = spyExecutor(server)
      ancestorSentence(refusalIs(await server.inject({
        method: 'POST',
        url: '/v1/pools/testpool/datasets',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ path: 'ancds', properties: { mountpoint: ANCESTOR } }),
      })))
      assert.ok(!calls.some(c => c.command === ZFS && c.args[0] === 'create'))
    })

    it('AHR create at an ancestor → 409 before any disk is touched', async () => {
      server = serve()
      const calls = spyExecutor(server)
      ancestorSentence(refusalIs(await server.inject({
        method: 'POST',
        url: '/v1/ahr',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ name: 'ancpool', tier: 'ahr1', disks: ['d1'], mountpoint: ANCESTOR }),
      })))
      assert.ok(!calls.some(c => ['/usr/sbin/wipefs', '/usr/sbin/sgdisk'].includes(c.command)))
    })

    it('AHR mountpoint change to an ancestor → 409, not a confirm', async () => {
      server = serve()
      ancestorSentence(refusalIs(await server.inject({
        method: 'PUT',
        url: '/v1/ahr/ahr0/mountpoint',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ mountpoint: ANCESTOR }),
      })))
    })
  })

  // --- D2: a MISSING intermediate never skips the walk ----------------------
  describe('cr.52r D2 — a missing intermediate under a symlinked parent refuses', () => {
    it('remote mount where the symlink points to /etc and TWO levels below it are missing → 409', async () => {
      server = serve()
      const mnt = join(dir, 'mnt')
      await mkdir(mnt)
      await symlink('/etc', join(mnt, 'laundered'))
      // `laundered` exists (the symlink); `newdir` and `data` below it do not.
      // cr.52's realpath-diff only refused when the missing part was BELOW a
      // lexically-laundered resolved path; cr.52r's walk stops at `laundered`
      // (lstat succeeds on a symlink) and refuses it regardless of the gap.
      const message = refusalIs(await server.inject({
        method: 'POST',
        url: '/v1/mounts',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ type: 'nfs', server: '127.0.0.1', remotePath: '/export', mountpoint: join(mnt, 'laundered', 'newdir', 'data'), persistent: false }),
      }))
      assert.match(message, /laundered/)
      assert.match(message, /is a symlink/)
      // Nothing was ever created through the planted link.
      const e = await import('node:fs/promises')
      assert.equal(await e.lstat('/etc/newdir').then(() => true, () => false), false)
    })
  })

  // --- D5: a pool created WITHOUT -m defaulting to a protected /<name> ------
  describe('cr.52r D5 — a pool created without -m is gated at /<name>', () => {
    it('`name: home` (ZFS default mountpoint /home) → 409, never a zpool create', async () => {
      server = serve()
      const calls = spyExecutor(server)
      const res = await server.inject({
        method: 'POST',
        url: '/v1/pools',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ name: 'home', dataVdevs: [{ type: 'mirror', disks: ['d1', 'd2'] }] }),
      })
      refusalIs(res)
      assert.match(res.json().error.message, /system path|protected/)
      assert.ok(!calls.some(c => c.command === ZPOOL && c.args[0] === 'create'), 'no zpool create')
    })
  })

  // --- P2: a STORED path that now resolves through a swapped parent ---------
  describe('cr.52r P2 — the mount-state verb re-gates a stored path that now resolves into /etc', () => {
    it('state mount of an existing entry whose parent is now a symlink to /etc → 409, no mount', async () => {
      server = serve()
      const calls = spyExecutor(server)
      // A stored entry at a once-real path whose parent is swapped AFTER the
      // entry was written (the operator moved it, or a rebuild relinked it).
      const stored = join(dir, 'stored')
      await mkdir(stored)
      const mp = join(stored, 'share')
      await writeFile(fstabPath, `//10.0.0.9/export ${mp} cifs credentials=/etc/anas/creds/p2.cred,vers=3.1.1,nofail 0 0\n`)
      await rmdir(stored)
      await symlink('/etc', stored)
      const res = await server.inject({
        method: 'POST',
        url: `/v1/mounts/${encodeURIComponent(mp)}/state`,
        headers: JSON_HEADERS,
        payload: JSON.stringify({ action: 'mount' }),
      })
      const message = refusalIs(res)
      assert.match(message, /parent path is a symlink/)
      assert.ok(!calls.some(c => c.command === MOUNT), 'no mount argv')
    })

    it('cr.52s-a (review P6) — an EDIT of a stored entry whose parent is now a symlink to /etc → 409 at the route, fstab untouched, no umount/mount', async () => {
      server = serve()
      const calls = spyExecutor(server)
      const stored = join(dir, 'stored-edit')
      await mkdir(stored)
      const mp = join(stored, 'share')
      const line = `10.0.0.9:/export ${mp} nfs4 vers=4.2,nofail 0 0\n`
      await writeFile(fstabPath, line)
      await rmdir(stored)
      await symlink('/etc', stored)
      const res = await server.inject({
        method: 'PUT',
        url: `/v1/mounts/${encodeURIComponent(mp)}`,
        headers: JSON_HEADERS,
        payload: JSON.stringify({ options: { ro: true } }),
      })
      const message = refusalIs(res)
      assert.match(message, /parent path is a symlink/)
      assert.equal(await readFile(fstabPath, 'utf8'), line, 'the line is not rewritten')
      assert.ok(!calls.some(c => c.command === MOUNT || c.command === '/usr/bin/umount'), 'no umount, no mount')
    })

    it('cr.52s-a (review P6) — an edit whose stored path flips to a symlink while QUEUED refuses in the job BEFORE the line is rewritten', async () => {
      server = serve()
      const queue = (server as unknown as { jobQueue: JobQueue }).jobQueue
      const calls = spyExecutor(server)
      const stored = join(dir, 'stored-queued')
      await mkdir(join(stored, 'share'), { recursive: true })
      const mp = join(stored, 'share')
      const line = `10.0.0.9:/export ${mp} nfs4 vers=4.2,nofail 0 0\n`
      await writeFile(fstabPath, line)

      let release!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      for (let i = 0; i < 4; i++)
        queue.submit('test.hold', { user: 'root@pam', uid: 0 }, () => held)

      const res = await server.inject({
        method: 'PUT',
        url: `/v1/mounts/${encodeURIComponent(mp)}`,
        headers: JSON_HEADERS,
        payload: JSON.stringify({ options: { ro: true } }),
      })
      assert.equal(res.statusCode, 202, res.body)
      const id = (res.json() as JobAccepted).job.id
      assert.equal(queue.get(id)?.status, 'queued')

      await rm(stored, { recursive: true })
      await symlink('/etc', stored)
      release()
      const job = await waitForJob(server, id)
      assert.equal(job.status, 'failed', JSON.stringify(job))
      assert.equal(job.error?.code, 'CONFLICT', JSON.stringify(job.error))
      assert.match(job.error!.message, /parent path is a symlink/)
      assert.equal(await readFile(fstabPath, 'utf8'), line, 'the job refused before rewriting the line')
      assert.ok(!calls.some(c => c.command === MOUNT || c.command === '/usr/bin/umount'), 'no umount, no mount')
    })
  })

  // --- cr5.mt: the check never reads a path in-process ----------------------
  describe('cr5.mt — a read of the mountpoint that does not answer, and a mountpoint the table lists', () => {
    /** A server whose probes read the real temp tree, `faults` answering for the paths that "hang"; the paths it probed. */
    function serveWith(faults: Map<string, ExecResult>): string[] {
      server = createServer({ mock: true, logger: false })
      return answerLinkProbes((server as unknown as { executor: MockExecutor }).executor, 'real', faults)
    }

    /** The dev mock's mount table lists `mp` as the NFS mount its line configures. */
    function tableLists(mp: string): void {
      const mock = (server as unknown as { executor: MockExecutor }).executor
      const table = { filesystems: [{ target: '/', source: '/dev/sda1', fstype: 'ext4', options: 'rw', children: [{ target: mp, source: '10.0.0.9:/export', fstype: 'nfs4', options: 'rw,vers=4.2' }] }] }
      mock.prependFixture({ command: '/usr/bin/findmnt', args: ['--json'], result: { stdout: JSON.stringify(table), stderr: '', exitCode: 0 } })
    }

    function edit(mp: string) {
      return server!.inject({ method: 'PUT', url: `/v1/mounts/${encodeURIComponent(mp)}`, headers: JSON_HEADERS, payload: JSON.stringify({ options: { ro: true } }) })
    }

    function uncheckedSentence(mp: string, why: string): string {
      return `ANAS could not check mountpoint '${mp}': ${why}. A network mount whose server does not answer can cause this; check the mounts on that path, then try again`
    }

    function refusedUnchecked(res: Awaited<ReturnType<FastifyInstance['inject']>>, message: string): void {
      assert.equal(res.statusCode, 503, res.body)
      const { error } = res.json() as { error: { code: string, reason: string, message: string } }
      assert.deepEqual({ code: error.code, reason: error.reason, message: error.message }, { code: 'UNAVAILABLE', reason: 'mount-target-unchecked', message })
    }

    async function storedLine(name: string): Promise<{ mp: string, line: string }> {
      const mp = join(dir, name, 'share')
      await mkdir(mp, { recursive: true })
      const line = `10.0.0.9:/export ${mp} nfs4 vers=4.2,nofail 0 0\n`
      await writeFile(fstabPath, line)
      return { mp, line }
    }

    it('an Edit whose mountpoint does not answer is refused 503 at the route: fstab untouched, no umount, no mount', async () => {
      const { mp, line } = await storedLine('dead-route')
      serveWith(new Map([[mp, STAT_TIMED_OUT]]))
      const calls = spyExecutor(server!)
      refusedUnchecked(await edit(mp), uncheckedSentence(mp, `stat of '${mp}' did not answer within 10 s`))
      assert.equal(await readFile(fstabPath, 'utf8'), line)
      assert.ok(!calls.some(c => c.command === MOUNT || c.command === '/usr/bin/umount'), 'no umount, no mount')
    })

    it('an Edit whose mountpoint stops answering while QUEUED is refused 503 by the job\'s gate, before the line is rewritten', async () => {
      const { mp, line } = await storedLine('dead-queued')
      const faults = new Map<string, ExecResult>()
      serveWith(faults)
      const queue = (server as unknown as { jobQueue: JobQueue }).jobQueue
      const calls = spyExecutor(server!)
      let release!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      for (let i = 0; i < 4; i++)
        queue.submit('test.hold', { user: 'root@pam', uid: 0 }, () => held)
      const res = await edit(mp)
      assert.equal(res.statusCode, 202, res.body)
      const id = (res.json() as JobAccepted).job.id
      faults.set(mp, STAT_TIMED_OUT)
      release()
      const job = await waitForJob(server!, id)
      assert.equal(job.status, 'failed', JSON.stringify(job))
      assert.equal(job.error?.code, 'UNAVAILABLE', JSON.stringify(job.error))
      assert.equal(job.error?.message, uncheckedSentence(mp, `stat of '${mp}' did not answer within 10 s`))
      assert.equal(await readFile(fstabPath, 'utf8'), line, 'the job refused before rewriting the line')
      assert.ok(!calls.some(c => c.command === MOUNT || c.command === '/usr/bin/umount'), 'no umount, no mount')
    })

    it('an Edit of a line the mount table lists as mounted never reads its mountpoint and proceeds: the line is rewritten', async () => {
      const { mp } = await storedLine('dead-mounted')
      // Were the mountpoint read, it would not answer.
      const probed = serveWith(new Map([[mp, STAT_TIMED_OUT]]))
      tableLists(mp)
      const res = await edit(mp)
      assert.equal(res.statusCode, 202, res.body)
      const job = await waitForJob(server!, (res.json() as JobAccepted).job.id)
      assert.notEqual(job.error?.code, 'UNAVAILABLE', JSON.stringify(job.error))
      assert.match(await readFile(fstabPath, 'utf8'), new RegExp(`^10\\.0\\.0\\.9:/export ${mp} nfs4 \\S*\\bro\\b`, 'm'), 'the job rewrote the line')
      assert.ok(probed.includes(dirname(mp)), 'the parents are read')
      assert.ok(!probed.includes(mp), `the mounted mountpoint is never read: ${probed.join(' ')}`)
    })

    it('a parent of a mounted mountpoint that cannot be read refuses the Edit 503, naming the read', async () => {
      const { mp, line } = await storedLine('dead-parent')
      const parent = dirname(mp)
      serveWith(new Map([[parent, statFailure(parent, 'Input/output error')]]))
      tableLists(mp)
      refusedUnchecked(await edit(mp), uncheckedSentence(mp, `stat: cannot statx '${parent}': Input/output error`))
      assert.equal(await readFile(fstabPath, 'utf8'), line)
    })

    it('the Mount verb reads a mounted mountpoint (its job opens it in-process): one that does not answer is refused 503', async () => {
      const { mp } = await storedLine('dead-mount-verb')
      serveWith(new Map([[mp, STAT_TIMED_OUT]]))
      tableLists(mp)
      const res = await server!.inject({ method: 'POST', url: `/v1/mounts/${encodeURIComponent(mp)}/state`, headers: JSON_HEADERS, payload: JSON.stringify({ action: 'mount' }) })
      refusedUnchecked(res, uncheckedSentence(mp, `stat of '${mp}' did not answer within 10 s`))
    })
  })

  // --- P1: the four new entries ride the remote door too --------------------
  describe('cr.52r P1 — the four state trees an operator could hide a mount in refuse', () => {
    it('remote mount at each of vz / ceph / dpkg / log → the ONE shared 409', async () => {
      server = serve()
      const calls = spyExecutor(server)
      for (const mp of ['/var/lib/vz', '/var/lib/vz/112', '/var/lib/ceph', '/var/lib/dpkg', '/var/log', '/var/log/journal']) {
        const message = refusalIs(await server.inject({
          method: 'POST',
          url: '/v1/mounts',
          headers: JSON_HEADERS,
          payload: JSON.stringify({ type: 'nfs', server: '127.0.0.1', remotePath: '/export', mountpoint: mp, persistent: false }),
        }))
        assert.match(message, /protected/, mp)
      }
      assert.deepEqual(calls.filter(c => c.command === MOUNT), [])
    })
  })

  // --- P3: the job re-runs the refusal under its lock at the pool doors -----
  describe('cr.52r P3 — the job re-runs the refusal at the pool and dataset doors (paused-queue)', () => {
    const DISK_IDS = ['d1', 'd2']

    /**
     * The swap-STAGE gate (cr.52r D3's ZFS half) demands a mountpoint path on
     * which no non-root user can rename, replace or create a name. cr.52r's
     * version of these tests rode a hole: a user-owned `mkdtemp` LEAF under the
     * sticky `/tmp` passed — exactly the shape a non-root swapper can flip, and
     * the test user IS that swapper (cr.52s-a, review defect 5). The fixture is
     * now ROOT-OWNED through a faked lstat (`fakeRootOwnedChain`), so the
     * route's gates pass as they would on a root-owned tree, and the flip — the
     * mountpoint ITSELF replaced with a symlink to `/etc` while the job waits —
     * is what the job's re-run must refuse (the leaf is a symlink). Each test
     * cleans its own temp in a `finally` — after a flip it is exactly one
     * symlink, which `rm` unlinks without following — and the fake is undone
     * after each test. The base is `os.tmpdir()` again (no literal `/tmp`).
     */
    let restoreOwnership: (() => void) | undefined
    afterEach(() => {
      restoreOwnership?.()
      restoreOwnership = undefined
    })
    const flippedDest = async (): Promise<string> => {
      const dest = await mkdtemp(join(tmpdir(), 'anas-cr52d-'))
      restoreOwnership = fakeRootOwnedChain(dest)
      return dest
    }

    it('a pool create whose mountpoint is swapped while QUEUED refuses the job — no zpool create (mutation M14)', async () => {
      const dest = await flippedDest()
      try {
        server = serve()
        serveBlankInventoryDisks(server, DISK_IDS)
        const queue = (server as unknown as { jobQueue: JobQueue }).jobQueue
        const calls = spyExecutor(server)

        let release!: () => void
        const held = new Promise<void>((resolve) => {
          release = resolve
        })
        for (let i = 0; i < 4; i++)
          queue.submit('test.hold', { user: 'root@pam', uid: 0 }, () => held)

        const res = await server.inject({
          method: 'POST',
          url: '/v1/pools',
          headers: JSON_HEADERS,
          payload: JSON.stringify({ name: 'tank', dataVdevs: [{ type: 'mirror', disks: DISK_IDS }], mountpoint: dest }),
        })
        assert.equal(res.statusCode, 202, res.body)
        const id = (res.json() as JobAccepted).job.id
        assert.equal(queue.get(id)?.status, 'queued', 'the create waits behind the held slots')

        await rmdir(dest)
        await symlink('/etc', dest)

        release()
        const job = await waitForJob(server, id)
        assert.equal(job.status, 'failed', JSON.stringify(job))
        assert.equal(job.error?.code, 'CONFLICT', JSON.stringify(job.error))
        assert.match(job.error!.message, /symlink/)
        assert.ok(!calls.some(c => c.command === ZPOOL && c.args[0] === 'create'), 'no zpool create argv')
      }
      finally {
        await rm(dest, { recursive: true, force: true })
      }
    })

    it('a pool mountpoint change whose target is swapped while QUEUED refuses the job — no zfs set (mutation M14)', async () => {
      const dest = await flippedDest()
      try {
        server = serve()
        const queue = (server as unknown as { jobQueue: JobQueue }).jobQueue
        const calls = spyExecutor(server)

        let release!: () => void
        const held = new Promise<void>((resolve) => {
          release = resolve
        })
        for (let i = 0; i < 4; i++)
          queue.submit('test.hold', { user: 'root@pam', uid: 0 }, () => held)

        // A legal move is confirm-gated (cr.36) — answer the challenge first.
        const first = await server.inject({
          method: 'PUT',
          url: '/v1/pools/testpool/mountpoint',
          headers: JSON_HEADERS,
          payload: JSON.stringify({ mountpoint: dest }),
        })
        assert.equal(first.statusCode, 409, first.body)
        assert.equal(first.json().error.code, 'CONFIRMATION_REQUIRED', first.body)
        const code = first.headers['x-anas-confirm-code'] as string

        const res = await server.inject({
          method: 'PUT',
          url: '/v1/pools/testpool/mountpoint',
          headers: { ...JSON_HEADERS, 'x-anas-confirm': code },
          payload: JSON.stringify({ mountpoint: dest }),
        })
        assert.equal(res.statusCode, 202, res.body)
        const id = (res.json() as JobAccepted).job.id
        assert.equal(queue.get(id)?.status, 'queued', 'the move waits behind the held slots')

        await rmdir(dest)
        await symlink('/etc', dest)

        release()
        const job = await waitForJob(server, id)
        assert.equal(job.status, 'failed', JSON.stringify(job))
        assert.equal(job.error?.code, 'CONFLICT', JSON.stringify(job.error))
        assert.match(job.error!.message, /symlink/)
        assert.ok(!calls.some(c => c.command === ZFS && c.args[0] === 'set'), 'no zfs set argv')
      }
      finally {
        await rm(dest, { recursive: true, force: true })
      }
    })

    it('a dataset create whose mountpoint is swapped while QUEUED refuses the job — no zfs create (mutation M14)', async () => {
      const dest = await flippedDest()
      try {
        server = serve()
        const queue = (server as unknown as { jobQueue: JobQueue }).jobQueue
        const calls = spyExecutor(server)

        let release!: () => void
        const held = new Promise<void>((resolve) => {
          release = resolve
        })
        for (let i = 0; i < 4; i++)
          queue.submit('test.hold', { user: 'root@pam', uid: 0 }, () => held)

        const res = await server.inject({
          method: 'POST',
          url: '/v1/pools/testpool/datasets',
          headers: JSON_HEADERS,
          payload: JSON.stringify({ path: 'queued-ds', properties: { mountpoint: dest } }),
        })
        assert.equal(res.statusCode, 202, res.body)
        const id = (res.json() as JobAccepted).job.id
        assert.equal(queue.get(id)?.status, 'queued', 'the create waits behind the held slots')

        await rmdir(dest)
        await symlink('/etc', dest)

        release()
        const job = await waitForJob(server, id)
        assert.equal(job.status, 'failed', JSON.stringify(job))
        assert.equal(job.error?.code, 'CONFLICT', JSON.stringify(job.error))
        assert.match(job.error!.message, /symlink/)
        assert.ok(!calls.some(c => c.command === ZFS && c.args[0] === 'create'), 'no zfs create argv')
      }
      finally {
        await rm(dest, { recursive: true, force: true })
      }
    })

    it('an AHR create whose mountpoint is swapped while QUEUED refuses the job — no wipe, no vgcreate (mutation M14)', async () => {
      const dest = await flippedDest()
      try {
        server = serve()
        serveBlankInventoryDisks(server, DISK_IDS)
        const queue = (server as unknown as { jobQueue: JobQueue }).jobQueue
        const calls = spyExecutor(server)

        let release!: () => void
        const held = new Promise<void>((resolve) => {
          release = resolve
        })
        for (let i = 0; i < 4; i++)
          queue.submit('test.hold', { user: 'root@pam', uid: 0 }, () => held)

        // An AHR create is confirm-gated (it wipes disks) — answer it first.
        const payload = JSON.stringify({ name: 'tank', tier: 'ahr1', disks: DISK_IDS, mountpoint: dest })
        const first = await server.inject({ method: 'POST', url: '/v1/ahr', headers: JSON_HEADERS, payload })
        assert.equal(first.statusCode, 409, first.body)
        assert.equal(first.json().error.code, 'CONFIRMATION_REQUIRED', first.body)
        const code = first.headers['x-anas-confirm-code'] as string

        const res = await server.inject({ method: 'POST', url: '/v1/ahr', headers: { ...JSON_HEADERS, 'x-anas-confirm': code }, payload })
        assert.equal(res.statusCode, 202, res.body)
        const id = (res.json() as JobAccepted).job.id
        assert.equal(queue.get(id)?.status, 'queued', 'the create waits behind the held slots')

        await rmdir(dest)
        await symlink('/etc', dest)

        release()
        const job = await waitForJob(server, id)
        assert.equal(job.status, 'failed', JSON.stringify(job))
        assert.equal(job.error?.code, 'CONFLICT', JSON.stringify(job.error))
        assert.match(job.error!.message, /symlink/)
        assert.ok(!calls.some(c => ['/usr/sbin/wipefs', '/usr/sbin/sgdisk', '/usr/sbin/vgcreate'].includes(c.command)), 'no wipe/no vgcreate argv')
      }
      finally {
        await rm(dest, { recursive: true, force: true })
      }
    })

    it('an AHR mountpoint move whose target is swapped while QUEUED refuses the job — no fstab rewrite, no mount (mutation M14)', async () => {
      const dest = await flippedDest()
      try {
        server = serve()
        const queue = (server as unknown as { jobQueue: JobQueue }).jobQueue
        const calls = spyExecutor(server)

        let release!: () => void
        const held = new Promise<void>((resolve) => {
          release = resolve
        })
        for (let i = 0; i < 4; i++)
          queue.submit('test.hold', { user: 'root@pam', uid: 0 }, () => held)

        // The move is confirm-gated (it unmounts the pool) — answer it first.
        const payload = JSON.stringify({ mountpoint: dest })
        const first = await server.inject({ method: 'PUT', url: '/v1/ahr/ahr0/mountpoint', headers: JSON_HEADERS, payload })
        assert.equal(first.statusCode, 409, first.body)
        assert.equal(first.json().error.code, 'CONFIRMATION_REQUIRED', first.body)
        const code = first.headers['x-anas-confirm-code'] as string

        const res = await server.inject({ method: 'PUT', url: '/v1/ahr/ahr0/mountpoint', headers: { ...JSON_HEADERS, 'x-anas-confirm': code }, payload })
        assert.equal(res.statusCode, 202, res.body)
        const id = (res.json() as JobAccepted).job.id
        assert.equal(queue.get(id)?.status, 'queued', 'the move waits behind the held slots')

        await rmdir(dest)
        await symlink('/etc', dest)

        release()
        const job = await waitForJob(server, id)
        assert.equal(job.status, 'failed', JSON.stringify(job))
        assert.equal(job.error?.code, 'CONFLICT', JSON.stringify(job.error))
        assert.match(job.error!.message, /symlink/)
        assert.ok(!calls.some(c => c.command === MOUNT && c.args[0] === '-c'), 'no mount argv ran')
      }
      finally {
        await rm(dest, { recursive: true, force: true })
      }
    })
  })
})
