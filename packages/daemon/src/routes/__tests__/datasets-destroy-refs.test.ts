import type { BackupTask, CloudSyncTask, Job, JobAccepted, ReplicationTask, SnapshotSchedule } from '@anas/shared'
import type { MockExecutor } from '../../executor/mock.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { createServer } from '../../server.js'
import { renderServiceUnit as renderBackupService } from '../../services/backup-units.js'
import { renderServiceUnit as renderCloudService } from '../../services/cloud-units.js'
import { renderServiceUnit as renderReplicationService } from '../../services/replication-units.js'
import { renderServiceUnit as renderSnapshotService } from '../../services/snapshot-schedule-units.js'
import { settleJobs } from './settle-jobs.js'

/**
 * Story cr5.dr — the dataset destroy confirm names EVERYTHING that references
 * the dataset or anything it destroys, through the guard's advisory mechanism
 * (the pool export door's twin, proven in pools-export.test.ts): one advisory
 * per reference and per unreadable source, the job re-reads the list and
 * reports what appeared after the confirm. The door WARNS, never refuses.
 *
 * The mock replays `testpool` (the dev mock's pool; `testpool/media` mounted
 * at /testpool/media). `zfs list -H -o name,mountpoint,mounted` and
 * `findmnt --json --real` — the two reads the scope's path list comes from —
 * are answered per test via fixtures, the way the cr.57 pool tests do it.
 */

const IDENTITY_HEADERS = {
  'x-anas-user': 'root@pam',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': randomUUID(),
}

const ZFS_LIST_ROWS = [
  'testpool\t/testpool\tyes',
  'testpool/media\t/testpool/media\tyes',
  'testpool/media/child\t/testpool/media/child\tyes',
  // A zvol has no path a reference points at — it is matched by its NAME.
  'testpool/vm-100-disk-0\t-\tyes',
  '',
].join('\n')

/** A unit-store task set that all reference `testpool/media` or something below it. */
const BACKUP_TASK: BackupTask = {
  name: 'media-src',
  repository: 'pve:local',
  backupId: 'media-src',
  archives: [{ name: 'data', path: '/testpool/media/data', excludes: [] }],
  changeDetectionMode: 'default',
  notify: 'always',
  schedule: '*-*-* 02:00:00',
  enabled: true,
  limitNofile: 1024,
}
const CLOUD_TASK: CloudSyncTask = {
  name: 'media-sync',
  source: '/testpool/media/data',
  remote: 's3',
  path: '',
  mode: 'copy',
  excludes: [],
  notify: 'always',
  schedule: '*-*-* 03:00:00',
  enabled: true,
}
const REPLICATION_TASK: ReplicationTask = {
  name: 'media-out',
  source: { pool: 'testpool', dataset: 'media' },
  target: { pool: 'otherpool', dataset: 'media' },
  schedule: '*-*-* 04:00:00',
  snapshotFirst: true,
  enabled: true,
  notify: 'on-failure',
}
const SNAPSHOT_SCHEDULE: SnapshotSchedule = {
  id: 'media-hourly',
  name: 'Media hourly',
  target: { kind: 'zfs', dataset: 'testpool/media' },
  cadence: 'hourly',
  retention: { hourly: 24 },
  enabled: true,
  notify: 'on-failure',
}

interface Fixtures {
  dir: string
  smbConfPath: string
  exportsPath: string
  systemdDir: string
  fstabPath: string
}

const live: Fixtures[] = []

async function makeFixtures(over: { smb?: string, backup?: BackupTask } = {}): Promise<Fixtures> {
  const dir = await mkdtemp(join(tmpdir(), 'anas-cr5dr-'))
  const fixtures: Fixtures = {
    dir,
    smbConfPath: join(dir, 'smb.conf'),
    exportsPath: join(dir, 'exports'),
    systemdDir: join(dir, 'units'),
    fstabPath: join(dir, 'fstab'),
  }
  await mkdir(fixtures.systemdDir)
  await writeFile(fixtures.smbConfPath, over.smb ?? '', 'utf-8')
  await writeFile(fixtures.exportsPath, '# empty exports\n', 'utf-8')
  await writeFile(fixtures.fstabPath, 'PARTUUID=abcd / ext4 rw 0 1\n', 'utf-8')
  if (over.backup)
    await writeFile(join(fixtures.systemdDir, `anas-backup-${over.backup.name}.service`), renderBackupService(over.backup), 'utf-8')
  live.push(fixtures)
  return fixtures
}

const savedEnv = {
  smb: process.env.SMB_CONF_PATH,
  exports: process.env.ANAS_EXPORTS_PATH,
  systemd: process.env.ANAS_SYSTEMD_DIR,
  fstab: process.env.ANAS_FSTAB_PATH,
}

function applyCfg(f: Fixtures, smbConfPath = f.smbConfPath): void {
  process.env.SMB_CONF_PATH = smbConfPath
  process.env.ANAS_EXPORTS_PATH = f.exportsPath
  process.env.ANAS_SYSTEMD_DIR = f.systemdDir
  process.env.ANAS_FSTAB_PATH = f.fstabPath
}

let server: ReturnType<typeof createServer> | undefined

afterEach(async () => {
  // server.close() waits for nothing, and a running job writes into the dir
  // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
  await settleJobs(server)
  await server?.close()
  server = undefined
  for (const f of live.splice(0))
    await rm(f.dir, { recursive: true, force: true })
  for (const [key, value] of [
    ['SMB_CONF_PATH', savedEnv.smb],
    ['ANAS_EXPORTS_PATH', savedEnv.exports],
    ['ANAS_SYSTEMD_DIR', savedEnv.systemd],
    ['ANAS_FSTAB_PATH', savedEnv.fstab],
  ] as const) {
    if (value === undefined)
      delete process.env[key]
    else
      process.env[key] = value
  }
})

/** The scope's two path reads answered: the dataset tree rows, an empty live-mount table. */
function serveScope(mock: MockExecutor, rows = ZFS_LIST_ROWS): void {
  mock.prependFixture({
    command: '/usr/sbin/zfs',
    args: ['list', '-H', '-o', 'name,mountpoint,mounted'],
    result: { stdout: rows, stderr: '', exitCode: 0 },
  })
  mock.prependFixture({
    command: '/usr/bin/findmnt',
    args: ['--json', '--real'],
    result: { stdout: '{"filesystems":[]}', stderr: '', exitCode: 0 },
  })
}

async function challenge(url: string): Promise<{ status: number, warnings: string[], code: string | undefined }> {
  const res = await server!.inject({ method: 'DELETE', url, headers: IDENTITY_HEADERS })
  const body = res.json() as { error?: { warnings?: string[], code?: string } }
  return { status: res.statusCode, warnings: body.error?.warnings ?? [], code: res.headers['x-anas-confirm-code'] as string | undefined }
}

async function waitForJob(id: string): Promise<Job> {
  for (let i = 0; i < 100; i++) {
    const res = await server!.inject({ method: 'GET', url: `/v1/jobs/${id}`, headers: IDENTITY_HEADERS })
    const { job } = res.json() as { job: Job }
    if (job.status === 'completed' || job.status === 'failed')
      return job
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`job ${id} did not finish`)
}

describe('cr5.dr — the dataset destroy confirm names every reference at or under the dataset', () => {
  it('names a share BELOW the mountpoint, a share on a CHILD dataset, and the backup, cloud, replication and snapshot-schedule stores', async () => {
    const f = await makeFixtures({
      smb: [
        '[global]',
        '\tworkgroup = WORKGROUP',
        '[deep]',
        '\tpath = /testpool/media/deep',
        '[onchild]',
        '\tpath = /testpool/media/child',
        // A path on the POOL but not on the dataset — a pool destroy would
        // name it; a dataset destroy must not.
        '[outside]',
        '\tpath = /testpool/elsewhere',
        '',
      ].join('\n'),
      backup: BACKUP_TASK,
    })
    await writeFile(join(f.systemdDir, 'anas-cloud-media-sync.service'), renderCloudService(CLOUD_TASK), 'utf-8')
    await writeFile(join(f.systemdDir, 'anas-repl-media-out.service'), renderReplicationService(REPLICATION_TASK), 'utf-8')
    await writeFile(join(f.systemdDir, 'anas-snap-media-hourly.service'), renderSnapshotService(SNAPSHOT_SCHEDULE), 'utf-8')
    applyCfg(f)
    server = createServer({ mock: true, logger: false })
    serveScope((server as unknown as { executor: MockExecutor }).executor)

    const { status, warnings } = await challenge('/v1/pools/testpool/datasets/media')
    assert.equal(status, 409)
    const all = warnings.join(' | ')
    assert.ok(warnings.includes(`SMB share 'deep' serves '/testpool/media/deep', which is a path on this dataset, and will stop working`), all)
    assert.ok(warnings.includes(`SMB share 'onchild' serves '/testpool/media/child', which is a path on this dataset, and will stop working`), all)
    assert.ok(warnings.includes(`Backup task 'media-src' backs up '/testpool/media/data', which lives on this dataset - the source disappears with it`), all)
    assert.ok(warnings.includes(`Cloud-sync task 'media-sync' syncs '/testpool/media/data', which lives on this dataset`), all)
    assert.ok(warnings.includes(`Replication task 'media-out' references 'testpool/media' on this dataset and will break`), all)
    assert.ok(warnings.includes(`Snapshot schedule 'Media hourly' takes snapshots of 'testpool/media' on this dataset`), all)
    assert.ok(!warnings.some(w => w.includes('outside')), `a path on the pool but not on the dataset is not named: ${all}`)
  })

  it('an unreadable smb.conf is disclosed, never read as "nothing references the dataset"', async () => {
    const f = await makeFixtures()
    // A DIRECTORY where the file should be: EISDIR, not ENOENT — a failed read.
    const dirAsSmb = join(f.dir, 'smb-is-a-dir')
    await mkdir(dirAsSmb)
    applyCfg(f, dirAsSmb)
    server = createServer({ mock: true, logger: false })
    serveScope((server as unknown as { executor: MockExecutor }).executor)

    const { status, warnings } = await challenge('/v1/pools/testpool/datasets/media')
    assert.equal(status, 409)
    const all = warnings.join(' | ')
    assert.ok(warnings.some(w => /could not read smb\.conf/.test(w)), `unreadable disclosed: ${all}`)
    assert.ok(warnings.some(w => /could not read smb\.conf.*'testpool\/media'/.test(w)), `the disclosure names the dataset: ${all}`)
  })

  it('a share that appears between the confirm and the job is in the job result warnings', async () => {
    const f = await makeFixtures({
      smb: '[global]\n\tworkgroup = WORKGROUP\n',
    })
    applyCfg(f)
    server = createServer({ mock: true, logger: false })
    const mock = (server as unknown as { executor: MockExecutor }).executor
    // The scope read runs ONCE per door: call 1 = the challenge, call 2 = the
    // confirmed request's route gate, call 3 = the JOB's re-read. Appending
    // the share at call 3 lands it exactly where the job looks (the pools-
    // export cr.24 proof, same mechanism).
    const ADDED = '\n[late]\n  path = /testpool/media/late\n'
    serveScope(mock)
    const orig = mock.exec.bind(mock)
    let scopeReads = 0
    mock.exec = async (command: string, args: string[]) => {
      if (command === '/usr/sbin/zfs' && args.join(' ') === 'list -H -o name,mountpoint,mounted') {
        scopeReads++
        if (scopeReads === 3) {
          const current = await readFile(f.smbConfPath, 'utf-8')
          await writeFile(f.smbConfPath, current + ADDED, 'utf-8')
        }
      }
      return orig(command, args)
    }

    const first = await challenge('/v1/pools/testpool/datasets/media')
    assert.equal(first.status, 409)
    assert.ok(!first.warnings.some(w => w.includes('late')), 'the confirm did not list the later share')
    const res = await server.inject({
      method: 'DELETE',
      url: '/v1/pools/testpool/datasets/media',
      headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': first.code! },
    })
    assert.equal(res.statusCode, 202, res.body)
    const job = await waitForJob((res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    const result = job.result as { warnings?: string[] } | null
    assert.ok(
      (result?.warnings ?? []).some(w => /SMB share 'late' serves '\/testpool\/media\/late'/.test(w)),
      `the job reports the share added after the confirm: ${JSON.stringify(result)}`,
    )
  })

  it('a zvol destroy names an img backup archive on the zvol', async () => {
    const f = await makeFixtures({
      backup: {
        ...BACKUP_TASK,
        name: 'lun',
        backupId: 'lun',
        archives: [
          { name: 'vol', path: '/dev/zvol/testpool/vm-100-disk-0', kind: 'img', excludes: [] },
          // A zvol of another dataset is not this destroy's business.
          { name: 'other', path: '/dev/zvol/testpool/elsewhere-vol', kind: 'img', excludes: [] },
        ],
      },
    })
    applyCfg(f)
    server = createServer({ mock: true, logger: false })
    serveScope((server as unknown as { executor: MockExecutor }).executor)

    const { status, warnings } = await challenge('/v1/pools/testpool/datasets/vm-100-disk-0')
    assert.equal(status, 409)
    const all = warnings.join(' | ')
    assert.ok(warnings.includes(`Backup task 'lun' backs up '/dev/zvol/testpool/vm-100-disk-0', which lives on this dataset - the source disappears with it`), all)
    assert.ok(!warnings.some(w => w.includes('elsewhere-vol')), `another dataset's zvol is not named: ${all}`)
  })
})
