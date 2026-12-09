import type { BackupTask, CloudSyncTask, ReplicationTask, SnapshotSchedule } from '@anas/shared'
import type { CommandExecutor } from '../../executor/types.js'
import type { PoolReferenceKind } from '../pool-references.js'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { SMB_OTHER_CONFIG_WARNING } from '../../parsers/smb-conf.js'
import { renderServiceUnit as renderBackupService } from '../backup-units.js'
import { renderServiceUnit as renderCloudService } from '../cloud-units.js'
import {
  mountReferenceWarning,
  mountUnreadableWarning,
  poolReferenceWarning,
  poolReferenceWarnings,
  poolUnreadableWarning,
  readDatasetReferences,
  readMountReferences,
  readPoolReferences,
  readZfsScopePaths,
} from '../pool-references.js'
import { renderServiceUnit as renderReplicationService } from '../replication-units.js'
import { renderScrubServiceUnit } from '../scrub-schedule-units.js'
import { renderServiceUnit as renderSnapshotService } from '../snapshot-schedule-units.js'

/**
 * Story cr.24 — the ONE "what references this path" helper.
 *
 * The route tests prove the confirm-door wiring (warnings, generic-only,
 * unreadable disclosure, job-time re-read); this file proves the helper itself
 * against materialised config files — the SAME readers the daemon uses, so a
 * share is a real smb.conf line and a backup task is a real `anas-backup-*`
 * unit file, never a mock's guess (ruling (l)).
 */

const SMB_TEMPLATE = `
[global]
        workgroup = WORKGROUP

[media]
        path = /tank/media
        read only = no

[offpool]
        path = /elsewhere/media
        read only = no
`

const EXPORTS_TEMPLATE = `
/tank/nfs-media  192.168.1.0/24(rw,sync,no_subtree_check)
/elsewhere    *(ro,sync,no_subtree_check)
`

const FSTAB_TEMPLATE = `
PARTUUID=abcd / ext4 rw 0 1
//127.0.0.1/anastest  /tank/archive  cifs  credentials=/etc/anas/creds/x.cred,vers=3.1.1,uid=1002,nofail  0  0
`

/** A backup task whose source lives on the pool — a real unit body. */
const BACKUP_TASK: BackupTask = {
  name: 'media-backup',
  repository: 'pve:local',
  backupId: 'media-backup',
  archives: [{ name: 'media', path: '/tank/media', excludes: [] }],
  changeDetectionMode: 'default',
  notify: 'always',
  schedule: '*-*-* 02:00:00',
  enabled: true,
  limitNofile: 1024,
}

/** A cloud task whose source lives on the pool. */
const CLOUD_TASK: CloudSyncTask = {
  name: 'media-sync',
  source: '/tank/media',
  remote: 's3',
  path: '',
  mode: 'copy',
  excludes: [],
  notify: 'always',
  schedule: '*-*-* 03:00:00',
  enabled: true,
}

/** A replication task with its source on the pool and a LOCAL target off it. */
const REPLICATION_TASK: ReplicationTask = {
  name: 'media-repl',
  source: { pool: 'tank', dataset: 'media' },
  target: { pool: 'otherpool', dataset: 'media' },
  schedule: '*-*-* 04:00:00',
  snapshotFirst: true,
  enabled: true,
  notify: 'on-failure',
}

/** A replication task with a LOCAL target on the pool. */
const REPLICATION_TARGET_TASK: ReplicationTask = {
  name: 'into-tank',
  source: { pool: 'somewhere', dataset: 'media' },
  target: { pool: 'tank', dataset: 'media', location: { kind: 'local' } },
  schedule: '*-*-* 05:00:00',
  snapshotFirst: true,
  enabled: true,
  notify: 'on-failure',
}

/** A snapshot schedule targeting a dataset on the pool. */
const SNAPSHOT_SCHEDULE: SnapshotSchedule = {
  id: 'media-hourly',
  name: 'Media hourly',
  target: { kind: 'zfs', dataset: 'tank/media' },
  cadence: 'hourly',
  retention: { hourly: 24 },
  enabled: true,
  notify: 'on-failure',
}

const SCRUB_SCHEDULE = { kind: 'ahr-scrub' as const, cadence: 'monthly' as const, pools: ['tank'] }

interface Fixtures {
  dir: string
  smbConfPath: string
  exportsPath: string
  fstabPath: string
  systemdDir: string
}

async function makeFixtures(over: Partial<{ smb: string, exports: string, fstab: string }> = {}): Promise<Fixtures> {
  const dir = await mkdtemp(join(tmpdir(), 'anas-poolrefs-'))
  const smbConfPath = join(dir, 'smb.conf')
  const exportsPath = join(dir, 'exports')
  const fstabPath = join(dir, 'fstab')
  const systemdDir = join(dir, 'units')
  await mkdir(systemdDir)
  await writeFile(smbConfPath, over.smb ?? SMB_TEMPLATE, 'utf-8')
  await writeFile(exportsPath, over.exports ?? EXPORTS_TEMPLATE, 'utf-8')
  await writeFile(fstabPath, over.fstab ?? FSTAB_TEMPLATE, 'utf-8')
  return { dir, smbConfPath, exportsPath, fstabPath, systemdDir }
}

async function writeTaskUnits(f: Fixtures): Promise<void> {
  await writeFile(join(f.systemdDir, 'anas-backup-media-backup.service'), renderBackupService(BACKUP_TASK), 'utf-8')
  await writeFile(join(f.systemdDir, 'anas-cloud-media-sync.service'), renderCloudService(CLOUD_TASK), 'utf-8')
  await writeFile(join(f.systemdDir, 'anas-repl-media-repl.service'), renderReplicationService(REPLICATION_TASK), 'utf-8')
  await writeFile(join(f.systemdDir, 'anas-repl-into-tank.service'), renderReplicationService(REPLICATION_TARGET_TASK), 'utf-8')
  await writeFile(join(f.systemdDir, 'anas-snap-media-hourly.service'), renderSnapshotService(SNAPSHOT_SCHEDULE), 'utf-8')
  await writeFile(join(f.systemdDir, 'anas-scrub.service'), renderScrubServiceUnit(SCRUB_SCHEDULE), 'utf-8')
}

async function readFor(f: Fixtures, pool = 'tank', paths = ['/tank']): Promise<ReturnType<typeof readPoolReferences>> {
  return readPoolReferences({
    // The helper reads config files and the unit stores only; no executor call
    // exists today, but the context carries one so a zfs-read reference can be
    // added without changing every call site.
    executor: {} as never,
    pool,
    paths,
    smbConfPath: f.smbConfPath,
    exportsPath: f.exportsPath,
    systemdDir: f.systemdDir,
    fstabPath: f.fstabPath,
  })
}

let live: Fixtures[] = []
afterEach(async () => {
  for (const f of live)
    await rm(f.dir, { recursive: true, force: true })
  live = []
})
async function track(f: Fixtures): Promise<Fixtures> {
  live.push(f)
  return f
}

describe('pool-references — one helper answers "what references this path"', () => {
  it('lists every direction a reference can point at the pool, with kind and name', async () => {
    const f = await track(await makeFixtures())
    await writeTaskUnits(f)

    const { refs, unreadableSources } = await readFor(f)

    assert.deepEqual(unreadableSources, [], 'everything readable, nothing unreadable')
    const byKind = (kind: string) => refs.filter(r => r.kind === kind)
    assert.deepEqual(byKind('smb').map(r => [r.name, r.path]), [['media', '/tank/media']])
    assert.deepEqual(byKind('nfs').map(r => [r.name, r.path]), [['/tank/nfs-media', '/tank/nfs-media']])
    assert.deepEqual(byKind('backup').map(r => [r.name, r.path]), [['media-backup', '/tank/media']])
    assert.deepEqual(byKind('cloud').map(r => [r.name, r.path]), [['media-sync', '/tank/media']])
    // Source on the pool, and the LOCAL target onto this pool; the remote
    // target (otherpool) is NOT this pool's reference.
    assert.deepEqual(byKind('replication').sort(), [
      { kind: 'replication', name: 'into-tank', path: 'tank/media' },
      { kind: 'replication', name: 'media-repl', path: 'tank/media' },
    ])
    assert.deepEqual(byKind('snapshot-schedule').map(r => [r.name, r.path]), [['Media hourly', 'tank/media']])
    assert.deepEqual(byKind('scrub-schedule').map(r => [r.name, r.path]), [['ANAS scrub timer', 'tank']])
    assert.deepEqual(byKind('mount').map(r => [r.name, r.path]), [['/tank/archive', '/tank/archive']])
  })

  it('a backup ZVOL source (img) counts by its dataset name, not a mountpoint path', async () => {
    const f = await track(await makeFixtures())
    await writeFile(
      join(f.systemdDir, 'anas-backup-lun-backup.service'),
      renderBackupService({
        ...BACKUP_TASK,
        name: 'lun-backup',
        backupId: 'lun-backup',
        archives: [{ name: 'lun', path: '/dev/zvol/tank/lun1', kind: 'img', excludes: [] }],
      }),
      'utf-8',
    )

    const { refs } = await readFor(f, 'tank', ['/tank/media'])
    assert.deepEqual(refs.filter(r => r.kind === 'backup').map(r => r.path), ['/dev/zvol/tank/lun1'])
  })

  it('a path on a different filesystem is not a reference (isPathWithin, never a prefix)', async () => {
    const f = await track(await makeFixtures())
    // The pool is `/tank/media`; a sibling `/tank.media` or a `/tank-other`
    // path must NOT match, and the export at `/elsewhere` must not either.
    const siblingSmb = `
[global]
        workgroup = W
[lookalike]
        path = /tank-media
        read only = no
[sibling]
        path = /tank.media/x
        read only = no
`
    // fstab / mounts are covered by the template; only the smb fixt is swapped.
    await rm(f.smbConfPath, { force: true })
    await writeFile(f.smbConfPath, siblingSmb, 'utf-8')

    await rm(f.exportsPath, { force: true })
    await writeFile(f.exportsPath, '/tank-media  *(ro)\n/tank/media        *(ro)\n', 'utf-8')

    const { refs } = await readFor(f, 'tank', ['/tank/media'])
    // Exports: `/tank/media` at the pool MOUNTPOINT — a share exactly at the
    // root mountpoint IS a reference (isPathWithin parent===child).
    assert.deepEqual(refs.filter(r => r.kind === 'smb'), [], 'sibling paths never match')
    assert.deepEqual(refs.filter(r => r.kind === 'nfs').map(r => r.path), ['/tank/media'])
  })

  it('an AHR pool matches by name (snapshot target + scrub + replication target)', async () => {
    const f = await track(await makeFixtures({ smb: '# empty', exports: '# empty', fstab: '# empty' }))
    await writeTaskUnits(f)
    // Treat 'tank' as the AHR pool: its "mountpoint" is the mounted @data path.
    const { refs } = await readFor(f, 'tank', ['/mnt/ahr/tank'])
    // The path-based refs (smb/nfs/backup/cloud/mount) point at /tank/media and
    // do not match /mnt/ahr/tank; the NAME-matched ones (snapshot target,
    // scrub pools list, replication source) still do.
    const snapshot = refs.filter(r => r.kind === 'snapshot-schedule').map(r => r.path)
    assert.deepEqual(snapshot, ['tank/media'], 'a ZFS snapshot target dataset on the pool counts by name')
    const scrub = refs.filter(r => r.kind === 'scrub-schedule').map(r => r.path)
    assert.deepEqual(scrub, ['tank'])
    const replication = refs.filter(r => r.kind === 'replication').map(r => r.path).sort()
    assert.deepEqual(replication, ['tank/media', 'tank/media'])
  })
})

// Story cr.31 D3 (live proof wave 1b R5, R2-D3): every AHR destroy listed the
// pool's OWN fstab line as "a mount beneath this pool".
describe('pool-references — the pool\'s own filesystem is never a reference to itself (cr.31 D3)', () => {
  const AHR_FSTAB = [
    'PARTUUID=abcd / ext4 rw 0 1',
    '/dev/media/media-vol /mnt/anas-ahr/media btrfs nofail,subvol=@data 0 0',
    '//127.0.0.1/inner /mnt/anas-ahr/media/inner cifs credentials=/etc/anas/creds/x.cred,nofail 0 0',
    '',
  ].join('\n')

  async function mounts(fstab: string, pool: string, paths: string[], ownMounts?: { mountpoints?: string[], zfsDatasets?: boolean }): Promise<string[]> {
    const f = await track(await makeFixtures({ smb: '# empty', exports: '# empty', fstab }))
    const { refs } = await readPoolReferences({ executor: {} as never, pool, paths, fstabPath: f.fstabPath, ...(ownMounts ? { ownMounts } : {}) })
    return refs.filter(r => r.kind === 'mount').map(r => r.name)
  }

  it('AHR: the line AT the pool mountpoint is the pool\'s own; a mount under it is still a reference', async () => {
    assert.deepEqual(await mounts(AHR_FSTAB, 'media', ['/mnt/anas-ahr/media'], { mountpoints: ['/mnt/anas-ahr/media'] }), ['/mnt/anas-ahr/media/inner'])
    // A trailing slash on either side is the same directory.
    assert.deepEqual(await mounts(AHR_FSTAB, 'media', ['/mnt/anas-ahr/media'], { mountpoints: ['/mnt/anas-ahr/media/'] }), ['/mnt/anas-ahr/media/inner'])
    // Without the declaration the helper still answers the old way (the
    // shape every AHR destroy confirm showed before cr.31).
    assert.deepEqual(await mounts(AHR_FSTAB, 'media', ['/mnt/anas-ahr/media']), ['/mnt/anas-ahr/media', '/mnt/anas-ahr/media/inner'])
  })

  it('ZFS: a legacy-mounted dataset OF THE POOL is its own; another pool\'s dataset or a CIFS mount beneath it is a reference', async () => {
    const zfsFstab = [
      'PARTUUID=abcd / ext4 rw 0 1',
      'tank/legacy /tank/legacy zfs defaults,nofail 0 0',
      'other/data /tank/other zfs defaults,nofail 0 0',
      '//127.0.0.1/anastest  /tank/archive  cifs  credentials=/etc/anas/creds/x.cred,nofail  0  0',
      // A look-alike pool name is not this pool (dataset namespace, not a prefix).
      'tankx/ds /tank/tankx zfs defaults,nofail 0 0',
      '',
    ].join('\n')
    assert.deepEqual(await mounts(zfsFstab, 'tank', ['/tank'], { zfsDatasets: true }), ['/tank/other', '/tank/archive', '/tank/tankx'])
    // Without the declaration the legacy dataset reads as a mount beneath.
    assert.ok((await mounts(zfsFstab, 'tank', ['/tank'])).includes('/tank/legacy'))
  })
})

describe('pool-references — unreadable sources are disclosed, never skipped', () => {
  it('an unreadable smb.conf is reported as unreadable:smb', async () => {
    const f = await track(await makeFixtures())
    // A DIRECTORY where the file should be: readConfig gets EISDIR, not ENOENT.
    await rm(f.smbConfPath, { force: true })
    await mkdir(f.smbConfPath)

    const { refs, unreadableSources } = await readFor(f)
    assert.deepEqual(refs.filter(r => r.kind === 'smb'), [], 'no smb refs from an unreadable file')
    assert.deepEqual(refs.map(r => r.kind).sort(), ['mount', 'nfs'], 'the readable sources still answer')
    assert.deepEqual(unreadableSources, [{ kind: 'smb', unreadable: true }])
  })

  it('an smb.conf path under a regular file (ENOTDIR) is ABSENT, not unreadable', async () => {
    const f = await track(await makeFixtures())
    // The file is not there (a node without samba has no shares), not a failed
    // read: the path resolves through a regular file, which the owner reads as
    // absent — so it contributes no smb refs and no unreadable source.
    await rm(f.smbConfPath, { force: true })
    await writeFile(join(dirname(f.smbConfPath), 'plain'), 'not a directory\n')
    await symlink(join(dirname(f.smbConfPath), 'plain', 'smb.conf'), f.smbConfPath)

    const { refs, unreadableSources } = await readFor(f)
    assert.deepEqual(refs.filter(r => r.kind === 'smb'), [], 'no smb refs from an absent file')
    assert.deepEqual(unreadableSources, [], 'an absent file is not an unreadable source')
  })

  it('an /etc/exports path under a regular file (ENOTDIR) is ABSENT, not unreadable', async () => {
    const f = await track(await makeFixtures())
    // The same reading for exports: the path resolves through a regular file,
    // which the owner reads as absent — so no nfs refs and no unreadable source.
    await rm(f.exportsPath, { force: true })
    await writeFile(join(dirname(f.exportsPath), 'plain-exports'), 'not a directory\n')
    await symlink(join(dirname(f.exportsPath), 'plain-exports', 'exports'), f.exportsPath)

    const { refs, unreadableSources } = await readFor(f)
    assert.deepEqual(refs.filter(r => r.kind === 'nfs'), [], 'no nfs refs from an absent file')
    assert.deepEqual(unreadableSources, [], 'an absent file is not an unreadable source')
  })

  it('an unreadable unit-store is reported per kind with its own sentence', async () => {
    const f = await track(await makeFixtures())
    // Nuke the unit dir so every store read fails open — and is disclosed.
    await rm(f.systemdDir, { recursive: true, force: true })
    await writeFile(f.systemdDir, 'not a directory', 'utf-8')

    const { refs, unreadableSources } = await readFor(f)
    assert.deepEqual(refs.map(r => r.kind).sort(), ['mount', 'nfs', 'smb'], 'only the fs-level sources answer')
    const kinds = unreadableSources.map(s => s.kind).sort()
    assert.deepEqual(kinds, ['backup', 'cloud', 'replication', 'scrub-schedule', 'snapshot-schedule'])
    for (const source of unreadableSources)
      assert.match(poolReferenceWarnings({ refs: [], unreadableSources: [source] }, 'tank')[0], /could not (read|check)/i)
  })

  it('own.13 2a fold (d): a backup unit file that does not parse is disclosed, never read as "no task references it"', async () => {
    const f = await track(await makeFixtures())
    await writeTaskUnits(f)
    await writeFile(join(f.systemdDir, 'anas-backup-broken.service'), '[Unit]\nDescription=broken\n', 'utf-8')
    const { unreadableSources } = await readFor(f)
    assert.deepEqual(unreadableSources, [{ kind: 'backup', unreadable: true }])
  })

  it('cr.57: a path list the caller could not read is disclosed as unreadable:pool-paths, and what it did read still counts', async () => {
    const f = await track(await makeFixtures())
    const { refs, unreadableSources } = await readPoolReferences({
      executor: {} as never,
      pool: 'tank',
      paths: ['/tank'],
      pathsUnreadable: true,
      smbConfPath: f.smbConfPath,
      exportsPath: f.exportsPath,
    })
    assert.deepEqual(refs.map(r => r.kind), ['smb', 'nfs'])
    assert.deepEqual(unreadableSources, [{ kind: 'pool-paths', unreadable: true }])
    assert.match(poolReferenceWarnings({ refs: [], unreadableSources }, 'tank')[0], /^ANAS could not read every path on 'tank'/)
  })

  it('an absent systemdDir means the unit-store kinds are not checked at all', async () => {
    const f = await track(await makeFixtures())
    const { refs, unreadableSources } = await readPoolReferences({
      executor: {} as never,
      pool: 'tank',
      paths: ['/tank'],
      smbConfPath: f.smbConfPath,
      exportsPath: f.exportsPath,
      // No systemdDir, no fstabPath: only smb + nfs are in scope.
    })
    assert.deepEqual(refs.map(r => r.kind), ['smb', 'nfs'])
    assert.deepEqual(unreadableSources, [])
  })

  it('cr.39: `kinds` reads only the named kinds — the others are neither listed nor disclosed as unreadable', async () => {
    const f = await track(await makeFixtures())
    await writeTaskUnits(f)
    const read = (kinds: PoolReferenceKind[]) => readPoolReferences({
      executor: {} as never,
      pool: 'tank',
      paths: ['/tank'],
      smbConfPath: f.smbConfPath,
      exportsPath: f.exportsPath,
      systemdDir: f.systemdDir,
      fstabPath: f.fstabPath,
      kinds: new Set(kinds),
    })
    assert.deepEqual((await read(['smb', 'backup'])).refs.map(r => r.kind).sort(), ['backup', 'smb'])
    // An unreadable unit store is disclosed only for the kinds asked about.
    await rm(f.systemdDir, { recursive: true, force: true })
    await writeFile(f.systemdDir, 'not a directory', 'utf-8')
    assert.deepEqual((await read(['backup', 'cloud'])).unreadableSources.map(s => s.kind).sort(), ['backup', 'cloud'])
    assert.deepEqual((await read(['smb'])).unreadableSources, [])
  })
})

describe('pool-references — what rides a MOUNT\'s path (cr.39)', () => {
  /** An NFS mount at /mnt/nas: a share, an export, a backup and a cloud task on it, a mount beneath it. */
  const MP = '/mnt/nas'
  const MOUNT_FIXTURES = {
    smb: SMB_TEMPLATE.replace('path = /tank/media', `path = ${MP}/media`),
    exports: EXPORTS_TEMPLATE.replace('/tank/nfs-media', `${MP}/nfs-media`),
    fstab: `${FSTAB_TEMPLATE}10.0.0.9:/export ${MP} nfs4 defaults,nofail 0 0\n//127.0.0.1/sub ${MP}/sub cifs guest,nofail 0 0\n`,
  }

  it('lists the share, the export, the path-sourced tasks and a nested mount — never the mount\'s own line, never a dataset-matched kind', async () => {
    const f = await track(await makeFixtures(MOUNT_FIXTURES))
    await writeFile(join(f.systemdDir, 'anas-backup-nas.service'), renderBackupService({ ...BACKUP_TASK, name: 'nas', backupId: 'nas', archives: [{ name: 'media', path: `${MP}/media`, excludes: [] }] }), 'utf-8')
    await writeFile(join(f.systemdDir, 'anas-cloud-nas-sync.service'), renderCloudService({ ...CLOUD_TASK, name: 'nas-sync', source: `${MP}/media` }), 'utf-8')
    // A replication task and a snapshot schedule exist; they address datasets, which a mount path never is.
    await writeFile(join(f.systemdDir, 'anas-repl-media-repl.service'), renderReplicationService(REPLICATION_TASK), 'utf-8')
    await writeFile(join(f.systemdDir, 'anas-snap-media-hourly.service'), renderSnapshotService(SNAPSHOT_SCHEDULE), 'utf-8')

    const { refs, unreadableSources } = await readMountReferences({
      executor: {} as never,
      mountpoint: MP,
      smbConfPath: f.smbConfPath,
      exportsPath: f.exportsPath,
      systemdDir: f.systemdDir,
      fstabPath: f.fstabPath,
    })
    assert.deepEqual(unreadableSources, [])
    assert.deepEqual(refs.map(r => [r.kind, r.name, r.path]), [
      ['smb', 'media', `${MP}/media`],
      ['nfs', `${MP}/nfs-media`, `${MP}/nfs-media`],
      ['backup', 'nas', `${MP}/media`],
      ['cloud', 'nas-sync', `${MP}/media`],
      ['mount', `${MP}/sub`, `${MP}/sub`],
    ])
    assert.deepEqual(refs.map(mountReferenceWarning), [
      `SMB share 'media' serves '${MP}/media', which is on this mount, and stops working while it is not mounted`,
      `NFS export '${MP}/nfs-media' serves a path on this mount and stops working while it is not mounted`,
      `Backup task 'nas' backs up '${MP}/media', which is on this mount - its source is missing while it is not mounted`,
      `Cloud-sync task 'nas-sync' syncs '${MP}/media', which is on this mount - its source is missing while it is not mounted`,
      `Mount '${MP}/sub' is mounted beneath this mount and stops working with it`,
    ])
  })

  it('an unreadable source is disclosed with the mount-worded sentence', async () => {
    const f = await track(await makeFixtures(MOUNT_FIXTURES))
    await rm(f.smbConfPath, { force: true })
    await mkdir(f.smbConfPath)
    const { unreadableSources } = await readMountReferences({ executor: {} as never, mountpoint: MP, smbConfPath: f.smbConfPath })
    assert.deepEqual(unreadableSources, [{ kind: 'smb', unreadable: true }])
    assert.equal(mountUnreadableWarning(unreadableSources[0], MP), `ANAS could not read smb.conf, so it could not check whether an SMB share serves a path on '${MP}'. If this node has SMB shares, verify their paths before confirming.`)
  })
})

describe('pool-references — warning sentences', () => {
  it('name the kind and the name, and the unreadable sentences say what could not be read', async () => {
    const warnings = poolReferenceWarnings(
      {
        refs: [{ kind: 'smb', name: 'media', path: '/tank/media' }],
        unreadableSources: [{ kind: 'nfs', unreadable: true }],
      },
      'tank',
    )
    assert.deepEqual(warnings, [
      `SMB share 'media' serves '/tank/media', which is a path on this pool, and will stop working`,
      `ANAS could not read /etc/exports, so it could not check whether an NFS export references 'tank'. If this node exports NFS, verify the exports before confirming.`,
    ])
    // A smoke over every kind: the sentence always carries the kind word + name.
    const cases: { kind: 'smb' | 'nfs' | 'backup' | 'replication' | 'cloud' | 'snapshot-schedule' | 'scrub-schedule' | 'mount', word: string }[] = [
      { kind: 'smb', word: 'SMB share' },
      { kind: 'nfs', word: 'NFS export' },
      { kind: 'backup', word: 'Backup task' },
      { kind: 'replication', word: 'Replication task' },
      { kind: 'cloud', word: 'Cloud-sync task' },
      { kind: 'snapshot-schedule', word: 'Snapshot schedule' },
      { kind: 'scrub-schedule', word: 'Scrub schedule' },
      { kind: 'mount', word: 'Mount' },
    ]
    for (const c of cases) {
      const sentence = poolReferenceWarning({ kind: c.kind, name: 'media-backup', path: '/tank/media' })
      assert.match(sentence, new RegExp(c.word), `${c.kind} names its kind`)
      assert.match(sentence, /media-backup/, `${c.kind} names the reference`)
    }
  })
})

// own.5 (b): when the main smb.conf loads other configuration (an `include`,
// registry shares, `config file`), a share defined there may sit on the pool
// unseen. The confirm discloses that IN ADDITION to the references the main
// file holds — never instead of them, and never as "could not read smb.conf".
describe('pool-references — an smb.conf that loads other configuration (own.5)', () => {
  const OTHER_CONFIG_SMB = [
    '[global]',
    '\tworkgroup = WORKGROUP',
    '\tinclude = /srv/global-extra.conf',
    '',
    '[media]',
    '\tpath = /tank/media',
    '\tread only = no',
    '',
  ].join('\n')

  it('keeps the main file\'s share AND discloses the other configuration', async () => {
    const f = await track(await makeFixtures({ smb: OTHER_CONFIG_SMB }))
    const { refs, unreadableSources } = await readFor(f)
    assert.deepEqual(refs.filter(r => r.kind === 'smb').map(r => [r.name, r.path]), [['media', '/tank/media']])
    assert.deepEqual(unreadableSources, [{ kind: 'smb-other-config', unreadable: true }])
  })

  it('a plain smb.conf reports no such source', async () => {
    const f = await track(await makeFixtures())
    const { unreadableSources } = await readFor(f)
    assert.deepEqual(unreadableSources, [])
  })

  it('an unreadable smb.conf reports `smb` only — never both', async () => {
    const f = await track(await makeFixtures())
    await rm(f.smbConfPath, { force: true })
    await mkdir(f.smbConfPath)
    const { unreadableSources } = await readFor(f)
    assert.deepEqual(unreadableSources, [{ kind: 'smb', unreadable: true }])
  })

  it('the pool and the mount doors say the ONE sentence, verbatim', async () => {
    assert.equal(poolUnreadableWarning({ kind: 'smb-other-config', unreadable: true }, 'tank'), SMB_OTHER_CONFIG_WARNING)
    assert.equal(mountUnreadableWarning({ kind: 'smb-other-config', unreadable: true }, '/mnt/nas'), SMB_OTHER_CONFIG_WARNING)
  })
})

// Story cr5.dr — the dataset door reuses this reader with the dataset's full
// name as the scope. EVERY kind proves the same three answers: at the dataset,
// below it (counts), the sibling `tank/ab` or the parent `tank` (never). The
// pool scope keeps the answers the tests above pin — nothing here edits them.
describe('pool-references — the DATASET scope (cr5.dr)', () => {
  /** The dataset door reads the same sources; paths come from readZfsScopePaths in the route, handed in here. */
  async function readForDataset(f: Fixtures, dataset = 'tank/a', paths = ['/tank/a']): Promise<ReturnType<typeof readDatasetReferences>> {
    return readDatasetReferences({
      executor: {} as never,
      dataset,
      paths,
      smbConfPath: f.smbConfPath,
      exportsPath: f.exportsPath,
      systemdDir: f.systemdDir,
      fstabPath: f.fstabPath,
    })
  }

  it('every path kind matches at the dataset and below it, never the sibling, the parent or a look-alike', async () => {
    const smb = [
      '[global]',
      '\tworkgroup = W',
      '[at]',
      '\tpath = /tank/a',
      '[below]',
      '\tpath = /tank/a/deep',
      '[sibling]',
      '\tpath = /tank/ab/x',
      '[parent]',
      '\tpath = /tank',
      '[lookalike]',
      '\tpath = /tank.abc',
      '',
    ].join('\n')
    const exports = [
      '/tank/a/ex       *(ro)',
      '/tank/ab/ex      *(ro)',
      '/tank            *(ro)',
      '/tank-media      *(ro)',
      '',
    ].join('\n')
    // A cifs line beneath the dataset's mountpoint is a reference; the zfs
    // line for the dataset itself (a `legacy` dataset mounted through fstab)
    // is the scope's OWN filesystem (cr.31 D3's rule, dataset namespace).
    const fstab = [
      'PARTUUID=abcd / ext4 rw 0 1',
      'tank/a /tank/a zfs defaults,nofail 0 0',
      '//127.0.0.1/x /tank/a/nas cifs credentials=/etc/anas/creds/x.cred,nofail 0 0',
      '//127.0.0.1/y /tank/ab/nas cifs credentials=/etc/anas/creds/y.cred,nofail 0 0',
      '',
    ].join('\n')
    const f = await track(await makeFixtures({ smb, exports, fstab }))
    const { refs, unreadableSources } = await readForDataset(f)
    assert.deepEqual(unreadableSources, [])
    assert.deepEqual(refs.map(r => [r.kind, r.name, r.path]), [
      ['smb', 'at', '/tank/a'],
      ['smb', 'below', '/tank/a/deep'],
      ['nfs', '/tank/a/ex', '/tank/a/ex'],
      ['mount', '/tank/a/nas', '/tank/a/nas'],
    ])
  })

  it('a backup img zvol matches by its dataset name at or under the dataset', async () => {
    const f = await track(await makeFixtures({ smb: '# empty', exports: '# empty', fstab: '# empty' }))
    for (const [name, path] of [
      ['at', '/dev/zvol/tank/a'],
      ['below', '/dev/zvol/tank/a/vol'],
      ['sibling', '/dev/zvol/tank/ab'],
      ['parent', '/dev/zvol/tank'],
    ] as const)
      await writeFile(join(f.systemdDir, `anas-backup-${name}.service`), renderBackupService({ ...BACKUP_TASK, name, backupId: name, archives: [{ name, path, kind: 'img', excludes: [] }] }), 'utf-8')

    const { refs } = await readForDataset(f)
    assert.deepEqual(refs.filter(r => r.kind === 'backup').map(r => [r.name, r.path]).sort(), [
      ['at', '/dev/zvol/tank/a'],
      ['below', '/dev/zvol/tank/a/vol'],
    ])
  })

  it('replication: the SOURCE and the LOCAL TARGET at or under the dataset match; a remote target and the pool-wide source do not', async () => {
    const f = await track(await makeFixtures({ smb: '# empty', exports: '# empty', fstab: '# empty' }))
    const tasks: { name: string, task: ReplicationTask }[] = [
      { name: 'src-at', task: { name: 'src-at', source: { pool: 'tank', dataset: 'a' }, target: { pool: 'other', dataset: 'x' }, schedule: 'daily', snapshotFirst: true, enabled: true, notify: 'on-failure' } },
      { name: 'src-below', task: { name: 'src-below', source: { pool: 'tank', dataset: 'a/child' }, target: { pool: 'other', dataset: 'x' }, schedule: 'daily', snapshotFirst: true, enabled: true, notify: 'on-failure' } },
      { name: 'src-sibling', task: { name: 'src-sibling', source: { pool: 'tank', dataset: 'ab' }, target: { pool: 'other', dataset: 'x' }, schedule: 'daily', snapshotFirst: true, enabled: true, notify: 'on-failure' } },
      // A whole-pool source is ABOVE the dataset — destroying `tank/a` does not break it.
      { name: 'src-pool', task: { name: 'src-pool', source: { pool: 'tank', dataset: '' }, target: { pool: 'other', dataset: 'x' }, schedule: 'daily', snapshotFirst: true, enabled: true, notify: 'on-failure' } },
      { name: 'tgt-at', task: { name: 'tgt-at', source: { pool: 'somewhere', dataset: 'x' }, target: { pool: 'tank', dataset: 'a', location: { kind: 'local' } }, schedule: 'daily', snapshotFirst: true, enabled: true, notify: 'on-failure' } },
      { name: 'tgt-below', task: { name: 'tgt-below', source: { pool: 'somewhere', dataset: 'x' }, target: { pool: 'tank', dataset: 'a/into', location: { kind: 'local' } }, schedule: 'daily', snapshotFirst: true, enabled: true, notify: 'on-failure' } },
      // A REMOTE recv runs on the other node — even onto this dataset it is not a reference HERE.
      { name: 'tgt-remote', task: { name: 'tgt-remote', source: { pool: 'somewhere', dataset: 'x' }, target: { pool: 'tank', dataset: 'a', location: { kind: 'remote', name: 'other-node' } }, schedule: 'daily', snapshotFirst: true, enabled: true, notify: 'on-failure' } },
      { name: 'tgt-sibling', task: { name: 'tgt-sibling', source: { pool: 'somewhere', dataset: 'x' }, target: { pool: 'tank', dataset: 'ab', location: { kind: 'local' } }, schedule: 'daily', snapshotFirst: true, enabled: true, notify: 'on-failure' } },
    ]
    for (const t of tasks)
      await writeFile(join(f.systemdDir, `anas-repl-${t.name}.service`), renderReplicationService(t.task), 'utf-8')

    const { refs } = await readForDataset(f)
    assert.deepEqual(refs.filter(r => r.kind === 'replication').map(r => [r.name, r.path]).sort(), [
      ['src-at', 'tank/a'],
      ['src-below', 'tank/a/child'],
      ['tgt-at', 'tank/a'],
      ['tgt-below', 'tank/a/into'],
    ])
  })

  it('snapshot schedules at or under the dataset match; the parent, the sibling and an AHR target never do', async () => {
    const f = await track(await makeFixtures({ smb: '# empty', exports: '# empty', fstab: '# empty' }))
    const schedules: SnapshotSchedule[] = [
      { id: 'at', name: 'at', target: { kind: 'zfs', dataset: 'tank/a' }, cadence: 'hourly', retention: { hourly: 24 }, enabled: true, notify: 'on-failure' },
      { id: 'below', name: 'below', target: { kind: 'zfs', dataset: 'tank/a/child' }, cadence: 'hourly', retention: { hourly: 24 }, enabled: true, notify: 'on-failure' },
      { id: 'sibling', name: 'sibling', target: { kind: 'zfs', dataset: 'tank/ab' }, cadence: 'hourly', retention: { hourly: 24 }, enabled: true, notify: 'on-failure' },
      { id: 'parent', name: 'parent', target: { kind: 'zfs', dataset: 'tank' }, cadence: 'hourly', retention: { hourly: 24 }, enabled: true, notify: 'on-failure' },
      { id: 'ahr', name: 'ahr', target: { kind: 'ahr', pool: 'tank' }, cadence: 'hourly', retention: { hourly: 24 }, enabled: true, notify: 'on-failure' },
    ]
    for (const s of schedules)
      await writeFile(join(f.systemdDir, `anas-snap-${s.id}.service`), renderSnapshotService(s), 'utf-8')

    const { refs } = await readForDataset(f)
    assert.deepEqual(refs.filter(r => r.kind === 'snapshot-schedule').map(r => [r.name, r.path]).sort(), [
      ['at', 'tank/a'],
      ['below', 'tank/a/child'],
    ])
  })

  it('the scrub-schedule kind is NOT read for a dataset: no ref, and no unreadable disclosure either', async () => {
    const f = await track(await makeFixtures({ smb: '# empty', exports: '# empty', fstab: '# empty' }))
    // The scrub timer NAMES the pool — still none of a dataset destroy's business.
    await writeFile(join(f.systemdDir, 'anas-scrub.service'), renderScrubServiceUnit({ kind: 'ahr-scrub', cadence: 'monthly', pools: ['tank', 'tank/a'] }), 'utf-8')
    const { refs } = await readForDataset(f)
    assert.deepEqual(refs.filter(r => r.kind === 'scrub-schedule'), [])
    // An unreadable unit store discloses every wanted kind — never scrub-schedule.
    await rm(f.systemdDir, { recursive: true, force: true })
    await writeFile(f.systemdDir, 'not a directory', 'utf-8')
    const { unreadableSources } = await readForDataset(f)
    assert.deepEqual(unreadableSources.map(s => s.kind).sort(), ['backup', 'cloud', 'replication', 'snapshot-schedule'])
  })

  it('the unreadable sentences carry the dataset name', async () => {
    const { unreadableSources } = await readPoolReferences({
      executor: {} as never,
      pool: 'tank/a',
      paths: [],
      pathsUnreadable: true,
    })
    assert.deepEqual(unreadableSources, [{ kind: 'pool-paths', unreadable: true }])
    assert.match(poolUnreadableWarning(unreadableSources[0], 'tank/a'), /^ANAS could not read every path on 'tank\/a'/)
  })

  it('dataset sentences are the pool sentences with ONE word changed', () => {
    const kinds = ['smb', 'nfs', 'backup', 'replication', 'cloud', 'snapshot-schedule', 'scrub-schedule', 'mount'] as const
    for (const kind of kinds) {
      const ref = { kind, name: 'media', path: '/tank/a/films' }
      const pool = poolReferenceWarning(ref)
      assert.equal(poolReferenceWarning(ref, 'dataset'), pool.replace('this pool', 'this dataset'), `${kind}: one word`)
    }
    // The brief's two pinned examples, verbatim.
    assert.equal(poolReferenceWarning({ kind: 'smb', name: 'media', path: '/tank/a/films' }, 'dataset'), `SMB share 'media' serves '/tank/a/films', which is a path on this dataset, and will stop working`)
    assert.equal(poolReferenceWarning({ kind: 'mount', name: '/tank/a/nas', path: '/tank/a/nas' }, 'dataset'), `Mount '/tank/a/nas' is mounted beneath this dataset and will stop working`)
  })
})

// Story cr5.dr — the ONE derivation of "the paths a ZFS scope owns", lifted
// out of the pool routes' closure. A pool scope answers exactly what
// `poolOwnedPaths` did (pools-export.test.ts pins that shape end to end); a
// dataset scope answers "the dataset and its descendants" — never the sibling.
describe('readZfsScopePaths — the paths a pool OR dataset scope owns (cr5.dr)', () => {
  const ZFS_ROWS = [
    'tank\t/tank\tyes',
    'tank/a\t/tank/a\tyes',
    'tank/a/b\t/tank/a/b\tyes',
    'tank/a/legacy\tlegacy\tyes',
    'tank/ab\t/tank/ab\tyes',
    'tanky\t/tanky\tyes',
    'other\t/other\tyes',
    '',
  ].join('\n')

  const zfs = (stdout: string, exitCode = 0) => ({ stdout, stderr: '', exitCode })

  /** Only the two reads the scope reader runs; the executor's stream members go unused. */
  function fakeExecutor(rows: ReturnType<typeof zfs> | null, findmnt: unknown | null): CommandExecutor {
    return {
      exec: async (command: string) => {
        if (command === '/usr/sbin/zfs')
          return rows ?? zfs('', 1)
        if (command === '/usr/bin/findmnt')
          return findmnt === null ? zfs('', 1) : zfs(JSON.stringify(findmnt))
        throw new Error(`unexpected command ${command}`)
      },
    } as unknown as CommandExecutor
  }

  /** findmnt mounts for the given zfs sources — plus one non-zfs row that must never count. */
  const mountTable = (sources: Record<string, string>) => ({
    filesystems: [
      ...Object.entries(sources).map(([source, target]) => ({ target, source, fstype: 'zfs', options: 'rw' })),
      { target: '/srv/nfs-lookalike', source: '10.0.0.1:/tank/a', fstype: 'nfs4', options: 'rw' },
    ],
  })

  it('a pool scope owns every dataset mountpoint of the pool and the live zfs mounts (the unchanged answer)', async () => {
    const read = await readZfsScopePaths(fakeExecutor(zfs(ZFS_ROWS), mountTable({ 'tank/a/legacy': '/srv/legacy', 'tank[/home]': '/tank/home' })), 'tank')
    assert.deepEqual(read.paths.sort(), ['/srv/legacy', '/tank', '/tank/a', '/tank/a/b', '/tank/ab', '/tank/home'])
    assert.equal(read.unreadable, false, 'a `legacy` row adds nothing; its LIVE mount does; look-alike pools never do')
  })

  it('a dataset scope owns the dataset and its descendants — a bind mount source counts, the sibling never does', async () => {
    const read = await readZfsScopePaths(fakeExecutor(zfs(ZFS_ROWS), mountTable({ 'tank/a[/sub]': '/srv/legacy-a', 'tank/ab[/x]': '/srv/ab', 'tank': '/tank' })), 'tank/a')
    assert.deepEqual(read.paths.sort(), ['/srv/legacy-a', '/tank/a', '/tank/a/b'])
    assert.equal(read.unreadable, false)
  })

  it('a failed read is UNREADABLE, never "the scope owns no paths"', async () => {
    const listFailed = await readZfsScopePaths(fakeExecutor(null, mountTable({ 'tank/a': '/tank/a' })), 'tank/a')
    assert.deepEqual(listFailed.paths, ['/tank/a'], 'what the findmnt side named is still returned')
    assert.equal(listFailed.unreadable, true)
    const mountsFailed = await readZfsScopePaths(fakeExecutor(zfs(ZFS_ROWS), null), 'tank/a')
    assert.deepEqual(mountsFailed.paths, ['/tank/a', '/tank/a/b'])
    assert.equal(mountsFailed.unreadable, true)
  })
})
