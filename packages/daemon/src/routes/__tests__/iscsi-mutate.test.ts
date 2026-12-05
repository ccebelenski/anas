import type { IscsiClaimList, Job } from '@anas/shared'
import type { MockExecutor } from '../../executor/mock.js'
import type { IscsiPaths } from '../../services/iscsi.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { anasIqn, lunGrowGuidance } from '@anas/shared'
import { materializeConfigfsManifest } from '../../fixtures/configfs-manifest.js'
import { mockFixtures } from '../../fixtures/loader.js'
import { LVS_ARGS, PVS_ARGS, VGS_ARGS } from '../../parsers/lvm-report.js'
import { mdadmDetailExportArgs } from '../../parsers/mdadm-detail.js'
import { MDSTAT_CAT_ARGS } from '../../parsers/mdstat.js'
import { zfsSnapshotListArgs } from '../../parsers/zfs-list.js'
import { guardCheck } from '../../safety/guard.js'
import { createServer } from '../../server.js'
import { AHR_FINDMNT_ARGS, AHR_LSBLK_ARGS } from '../../services/ahr-topology.js'
import { lunUpdateSpec } from '../../services/iscsi-guard.js'
import { readIscsiState, TARGETCLI, withIscsiLock, ZFS } from '../../services/iscsi-mutate.js'
import { deviceStatSeamFromEnv } from '../../services/iscsi-served.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const fixturesDir = join(__dirname, '../../fixtures/iscsi')

/**
 * The iSCSI MUTATION routes — the gates, not the sequences (story `iscsi.4`).
 *
 * The `targetcli` argv of every operation is asserted in
 * `services/__tests__/iscsi-mutate.test.ts`, against a MockExecutor it can hold
 * directly. What is proven HERE is everything that happens BEFORE a job is ever
 * submitted, which is where all the safety lives:
 *
 *   - LIO not installed          → a guiding 409 naming the two packages
 *   - a degraded restore         → a 409 naming the missing LUNs (GT-22)
 *   - a foreign target           → 409 hands-off, with the ownership reason
 *   - a live session on a LUN    → 409 with NO confirm bypass (GT-42)
 *   - a shrink                   → 409 with NO confirm bypass (GT-40)
 *   - a target delete with sessions → 409 `live-sessions`, NO confirm bypass,
 *                                     nothing runs (GT-42)
 *   - a target delete with LUNs     → 409 `target-has-luns`, NO confirm bypass
 *   - destroyBacking             → 409 + confirm code
 *   - a duplicate LUN name       → 409 (the name is the SCSI model string)
 *   - a zvol already exported    → 409 (two LUNs onto one device)
 *
 * The ANAS-owned target is a SYNTHETIC configfs manifest, deliberately labelled
 * as such: every captured fixture from the ground-truth run belongs to the
 * hand-built `gtiscsi` target, whose IQN ANAS did not generate and which is
 * therefore foreign — useful for proving the hands-off gate, useless for
 * proving anything a mutation does.
 */

/**
 * A synthetic ANAS-owned target: one zvol LUN, one ACL, one portal.
 *
 * The IQN is GENERATED with the same function the create route uses, against a
 * pinned node name, rather than written out as a literal — a literal would
 * embed this month's `yyyy-mm` and the collision test would silently stop
 * testing a collision at the start of next month.
 */
const NODE_NAME = 'nas'
const ANAS_IQN = anasIqn('vmstore', { nodeName: NODE_NAME })
const INITIATOR = 'iqn.1993-08.org.debian:01:ae3d2ec18ad'
const GT_IQN = 'iqn.2026-08.dev.anas.gtiscsi:target1'
/** The zvol LUN's path and the image path the file-LUN tests use (ident.2 stat seam). */
const SERVED_ZVOL = '/dev/zvol/tank/vol1'
const SERVED_IMAGE = '/tank/images/imgdisk.raw'
/** The GT-21 restore hole's backing (story `iscsi.5`). */
const HOLE_PATH = '/dev/zvol/tank/gone'

/** SYNTHETIC (not a capture): the smallest tree the mutation gates need. */
function anasManifest(opts: {
  session?: boolean
  fileLun?: string
  /** The TPG's portals; defaults to the single 192.168.200.50:3260 the other tests expect. */
  portals?: { address: string, port: number }[]
  /** The address the live session's connection came in on (M3/LP6). */
  sessionAddress?: string
} = {}): string {
  const tpg = `iscsi/${ANAS_IQN}/tpgt_1`
  const acl = `${tpg}/acls/${INITIATOR}`
  const portals = opts.portals ?? [{ address: '192.168.200.50', port: 3260 }]
  const sessionAddress = opts.sessionAddress ?? '192.168.200.60'
  const lines = [
    'D core',
    'D core/iblock_0',
    'D core/iblock_0/vmdisk1',
    'F core/iblock_0/vmdisk1/udev_path = /dev/zvol/tank/vol1',
    'F core/iblock_0/vmdisk1/enable = 1',
    'F core/iblock_0/vmdisk1/info = Status: ACTIVATED  Max Queue Depth: 128  SectorSize: 512  HwMaxSectors: 32768\\n        iBlock device: zd16  UDEV PATH: /dev/zvol/tank/vol1  readonly: 0\\n        Major: 230 Minor: 16  CLAIMED: IBLOCK',
    'D core/iblock_0/vmdisk1/attrib',
    'F core/iblock_0/vmdisk1/attrib/emulate_tpu = 1',
    'F core/iblock_0/vmdisk1/attrib/emulate_tpws = 1',
    'F core/iblock_0/vmdisk1/attrib/block_size = 512',
    'F core/iblock_0/vmdisk1/attrib/emulate_write_cache = 0',
    'F core/iblock_0/vmdisk1/attrib/max_unmap_lba_count = 524288',
    'D core/iblock_0/vmdisk1/wwn',
    'F core/iblock_0/vmdisk1/wwn/vpd_unit_serial = T10 VPD Unit Serial Number: 9bc6e907-6015-4267-be4f-5a0617cb3d71',
    'F core/iblock_0/vmdisk1/wwn/product_id = vmdisk1',
    'F core/iblock_0/vmdisk1/wwn/vendor_id = LIO-ORG',
    // A FILE-backed LUN, for the resize gates that turn on the backing KIND
    // (story `iscsi.8` / live-proof F13: a zvol grows live, a file is recreated).
    ...(opts.fileLun
      ? [
          'D core/fileio_1',
          'D core/fileio_1/imgdisk',
          `F core/fileio_1/imgdisk/udev_path = ${opts.fileLun}`,
          'F core/fileio_1/imgdisk/enable = 1',
          `F core/fileio_1/imgdisk/info = Status: ACTIVATED  Max Queue Depth: 128  SectorSize: 512  HwMaxSectors: 16384\n        TCM FILEIO ID: 1        File: ${opts.fileLun}  Size: 1073741824  Mode: O_DSYNC Async: 0`,
          'D core/fileio_1/imgdisk/attrib',
          'F core/fileio_1/imgdisk/attrib/emulate_tpu = 1',
          'F core/fileio_1/imgdisk/attrib/emulate_tpws = 1',
          'F core/fileio_1/imgdisk/attrib/block_size = 512',
          'F core/fileio_1/imgdisk/attrib/emulate_write_cache = 0',
          'F core/fileio_1/imgdisk/attrib/max_unmap_lba_count = 262144',
          'D core/fileio_1/imgdisk/wwn',
          'F core/fileio_1/imgdisk/wwn/vpd_unit_serial = T10 VPD Unit Serial Number: aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          'F core/fileio_1/imgdisk/wwn/product_id = imgdisk',
          'F core/fileio_1/imgdisk/wwn/vendor_id = LIO-ORG',
        ]
      : []),
    'D iscsi',
    `D iscsi/${ANAS_IQN}`,
    `D ${tpg}`,
    `F ${tpg}/enable = 1`,
    `D ${tpg}/attrib`,
    `F ${tpg}/attrib/authentication = 0`,
    `F ${tpg}/attrib/generate_node_acls = 0`,
    `F ${tpg}/attrib/demo_mode_discovery = 0`,
    `F ${tpg}/dynamic_sessions = `,
    `D ${tpg}/np`,
    ...portals.map(p => `D ${tpg}/np/${p.address}:${p.port}`),
    `D ${tpg}/lun`,
    `D ${tpg}/lun/lun_0`,
    `L ${tpg}/lun/lun_0/6847ded961 -> ../../../../../../target/core/iblock_0/vmdisk1`,
    ...(opts.fileLun
      ? [
          `D ${tpg}/lun/lun_1`,
          `L ${tpg}/lun/lun_1/7947ded962 -> ../../../../../../target/core/fileio_1/imgdisk`,
        ]
      : []),
    `D ${tpg}/acls`,
    `D ${acl}`,
    `D ${acl}/auth`,
    `F ${acl}/auth/userid = `,
    `F ${acl}/auth/password = `,
    `F ${acl}/auth/userid_mutual = `,
    `F ${acl}/auth/password_mutual = `,
    `F ${acl}/auth/authenticate_target = 0`,
    `D ${acl}/lun_0`,
    ...(opts.fileLun ? [`D ${acl}/lun_1`] : []),
    opts.session
      ? `F ${acl}/info = InitiatorName: ${INITIATOR}\\nInitiatorAlias: anas-pve\\nLIO Session ID: 1   ISID: 0x00 02 3d 00 00 02  TSIH: 1  SessionType: Normal\\nSession State: TARG_SESS_STATE_LOGGED_IN\\n---------------------[iSCSI Session Values]-----------------------\\n----------------------[iSCSI Connections]-------------------------\\nCID: 0  Connection State: TARG_CONN_STATE_LOGGED_IN\\n   Address ${sessionAddress} TCP  StatSN: 0x6916c3e9`
      : `F ${acl}/info = No active iSCSI Session for Initiator Endpoint: ${INITIATOR}`,
  ]
  return `${lines.join('\n')}\n`
}

/**
 * SYNTHETIC: the persisted half that matches {@link anasManifest}.
 *
 * `extraLun` adds the GT-21 restore hole. `holeDev` points that hole's backing
 * at a path that EXISTS, which is the only difference between "cannot repair
 * yet" and "repair now" (story `iscsi.5`).
 */
function anasSaveconfig(extraLun = false, holeDev = '/dev/zvol/tank/gone', fileLun?: string): string {
  const storageObjects: unknown[] = [{
    name: 'vmdisk1',
    plugin: 'block',
    dev: '/dev/zvol/tank/vol1',
    wwn: '9bc6e907-6015-4267-be4f-5a0617cb3d71',
    readonly: false,
    write_back: false,
    attributes: {},
    alua_tpgs: [],
  }]
  const luns: unknown[] = [{ index: 0, storage_object: '/backstores/block/vmdisk1', alias: '6847ded961' }]
  if (fileLun) {
    storageObjects.push({
      name: 'imgdisk',
      plugin: 'fileio',
      dev: fileLun,
      size: 1073741824,
      wwn: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      readonly: false,
      write_back: false,
      attributes: {},
      alua_tpgs: [],
    })
    luns.push({ index: 1, storage_object: '/backstores/fileio/imgdisk', alias: '7947ded962' })
  }
  if (extraLun) {
    // A LUN the persisted config has and the kernel does NOT: the GT-21 restore
    // hole, and the reason every mutation must refuse.
    storageObjects.push({
      name: 'ghost',
      plugin: 'block',
      dev: holeDev,
      wwn: 'deadbeef-0000-0000-0000-000000000000',
      readonly: false,
      write_back: false,
      attributes: {},
      alua_tpgs: [],
    })
    luns.push({ index: 1, storage_object: '/backstores/block/ghost', alias: '0000000000' })
  }
  return JSON.stringify({
    fabric_modules: [],
    storage_objects: storageObjects,
    targets: [{
      wwn: ANAS_IQN,
      fabric: 'iscsi',
      parameters: {},
      tpgs: [{
        tag: 1,
        enable: true,
        attributes: { authentication: 0, generate_node_acls: 0, demo_mode_discovery: 0 },
        parameters: {},
        luns,
        node_acls: [{
          node_wwn: INITIATOR,
          mapped_luns: fileLun
            ? [{ tpg_lun: 0, index: 0, alias: 'aaaaaaaaaa' }, { tpg_lun: 1, index: 1, alias: 'bbbbbbbbbb' }]
            : [{ tpg_lun: 0, index: 0, alias: 'aaaaaaaaaa' }],
        }],
        portals: [{ ip_address: '192.168.200.50', port: 3260 }],
      }],
    }],
  })
}

/**
 * SYNTHETIC: one LIVE backstore `name`, as a manifest fragment beside
 * {@link anasManifest} — the state a saved LUN finds when its backstore outlived
 * it (`core/<plugin>_9` is an index the shared manifest does not use).
 */
function liveBackstore(name: string, plugin: 'block' | 'fileio', dev: string, majorMinor = '230:32'): string {
  const [major, minor] = majorMinor.split(':')
  const dir = plugin === 'fileio' ? 'core/fileio_9' : 'core/iblock_9'
  return [
    `D ${dir}`,
    `D ${dir}/${name}`,
    `F ${dir}/${name}/udev_path = ${dev}`,
    `F ${dir}/${name}/enable = 1`,
    `F ${dir}/${name}/info = Status: ACTIVATED  Max Queue Depth: 128  SectorSize: 512  HwMaxSectors: 16384\\n        Major: ${major} Minor: ${minor}`,
    `D ${dir}/${name}/attrib`,
    `F ${dir}/${name}/attrib/block_size = 512`,
    `D ${dir}/${name}/wwn`,
    `F ${dir}/${name}/wwn/vpd_unit_serial = T10 VPD Unit Serial Number: deadbeef-0000-0000-0000-000000000000`,
    `F ${dir}/${name}/wwn/product_id = ${name}`,
    `F ${dir}/${name}/wwn/vendor_id = LIO-ORG`,
  ].join('\n')
}

/** SYNTHETIC: the persisted half of {@link anasSaveconfig} plus ONE hole `name` (LUN 1). */
function saveconfigWithHole(plugin: 'block' | 'fileio', name: string, dev: string, size?: number): string {
  const cfg = JSON.parse(anasSaveconfig()) as {
    storage_objects: Record<string, unknown>[]
    targets: { tpgs: { luns: Record<string, unknown>[] }[] }[]
  }
  cfg.storage_objects.push({
    name,
    plugin,
    dev,
    ...(size === undefined ? {} : { size }),
    wwn: 'deadbeef-0000-0000-0000-000000000000',
    readonly: false,
    write_back: false,
    attributes: {},
    alua_tpgs: [],
  })
  cfg.targets[0].tpgs[0].luns.push({ index: 1, storage_object: `/backstores/${plugin}/${name}`, alias: '0000000000' })
  return JSON.stringify(cfg)
}

/**
 * SYNTHETIC: the same ANAS target with NO backstores and NO LUNs — the only
 * state a target delete may run on.
 */
function emptyAnasManifest(): string {
  const tpg = `iscsi/${ANAS_IQN}/tpgt_1`
  const acl = `${tpg}/acls/${INITIATOR}`
  const lines = [
    'D core',
    'D iscsi',
    `D iscsi/${ANAS_IQN}`,
    `D ${tpg}`,
    `F ${tpg}/enable = 1`,
    `D ${tpg}/attrib`,
    `F ${tpg}/attrib/authentication = 0`,
    `F ${tpg}/attrib/generate_node_acls = 0`,
    `F ${tpg}/attrib/demo_mode_discovery = 0`,
    `F ${tpg}/dynamic_sessions = `,
    `D ${tpg}/np`,
    `D ${tpg}/np/192.168.200.50:3260`,
    `D ${tpg}/acls`,
    `D ${acl}`,
    `D ${acl}/auth`,
    `F ${acl}/auth/userid = `,
    `F ${acl}/auth/password = `,
    `F ${acl}/auth/userid_mutual = `,
    `F ${acl}/auth/password_mutual = `,
    `F ${acl}/auth/authenticate_target = 0`,
    `F ${acl}/info = No active iSCSI Session for Initiator Endpoint: ${INITIATOR}`,
  ]
  return `${lines.join('\n')}\n`
}

/** SYNTHETIC: the persisted half of the empty target. */
function emptyAnasSaveconfig(): string {
  return JSON.stringify({
    fabric_modules: [],
    storage_objects: [],
    targets: [{
      wwn: ANAS_IQN,
      fabric: 'iscsi',
      parameters: {},
      tpgs: [{
        tag: 1,
        enable: true,
        attributes: { authentication: 0, generate_node_acls: 0, demo_mode_discovery: 0 },
        parameters: {},
        luns: [],
        node_acls: [{
          node_wwn: INITIATOR,
          mapped_luns: [],
        }],
        portals: [{ ip_address: '192.168.200.50', port: 3260 }],
      }],
    }],
  })
}

/**
 * SYNTHETIC `zfs list -j -t snapshot` output for one dataset (M5).
 *
 * The shape is the captured fixture's, trimmed to what `parseSnapshotNames`
 * reads: the envelope, and one `datasets` entry per snapshot.
 */
function snapshotListJson(dataset: string, names: string[]): string {
  const datasets: Record<string, unknown> = {}
  for (const n of names) {
    datasets[`${dataset}@${n}`] = {
      name: `${dataset}@${n}`,
      type: 'SNAPSHOT',
      pool: dataset.split('/')[0],
      createtxg: '100',
      dataset,
      snapshot_name: n,
      properties: {},
    }
  }
  return JSON.stringify({ output_version: { command: 'zfs list', vers_major: 0, vers_minor: 1 }, datasets })
}

const IDENTITY = {
  'x-anas-user': 'root@pam',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': '11111111-2222-4333-8444-555555555555',
}

interface Res {
  statusCode: number
  headers: Record<string, unknown>
  body: { data?: unknown, job?: { id: string }, error?: { code: string, reason?: string, message: string, warnings?: string[] } }
}

/** A node of the `lsblk -J` tree, as far as a mountpoint walk needs. */
interface LsblkNode {
  type?: string
  mountpoint?: string
  children?: LsblkNode[]
}

describe('the iSCSI mutation routes — every gate before the job', () => {
  let dir: string
  let server: ReturnType<typeof createServer> | undefined
  const savedEnv = {
    configfs: process.env.ANAS_ISCSI_CONFIGFS,
    block: process.env.ANAS_ISCSI_SYS_BLOCK,
    saveconfig: process.env.ANAS_ISCSI_SAVECONFIG,
    storage: process.env.ANAS_STORAGE_CFG,
    nodename: process.env.ANAS_NODENAME,
    initiator: process.env.ANAS_ISCSI_INITIATOR_NAME,
    fstab: process.env.ANAS_FSTAB_PATH,
    deviceStat: process.env.ANAS_ISCSI_DEVICE_STAT,
  }

  async function serve(opts: { manifest?: string, saveconfigText?: string, saveconfigFixture?: string, storageCfg?: string } = {}) {
    if (opts.manifest) {
      const root = join(dir, 'target')
      await materializeConfigfsManifest(opts.manifest, root)
      process.env.ANAS_ISCSI_CONFIGFS = root
    }
    else {
      process.env.ANAS_ISCSI_CONFIGFS = join(dir, 'absent-configfs')
    }
    if (opts.saveconfigText !== undefined) {
      const p = join(dir, 'saveconfig.json')
      await writeFile(p, opts.saveconfigText)
      process.env.ANAS_ISCSI_SAVECONFIG = p
    }
    else if (opts.saveconfigFixture) {
      process.env.ANAS_ISCSI_SAVECONFIG = join(fixturesDir, opts.saveconfigFixture)
    }
    else {
      process.env.ANAS_ISCSI_SAVECONFIG = join(dir, 'absent-saveconfig.json')
    }
    if (opts.storageCfg !== undefined) {
      const p = join(dir, 'storage.cfg')
      await writeFile(p, opts.storageCfg)
      process.env.ANAS_STORAGE_CFG = p
    }
    else {
      process.env.ANAS_STORAGE_CFG = join(dir, 'absent-storage.cfg')
    }
    process.env.ANAS_ISCSI_SYS_BLOCK = join(dir, 'block')
    // Absent by default: a test host has no open-iscsi state, and the read
    // must fail-open to null on its own. The FILE is read at request time, so
    // a test that wants a value writes this exact path before the call.
    process.env.ANAS_ISCSI_INITIATOR_NAME = join(dir, 'absent-initiatorname.iscsi')
    server = createServer({ mock: true, logger: false })
    await server.ready()
  }

  function mockOf(): MockExecutor {
    return (server as unknown as { executor: MockExecutor }).executor
  }

  async function waitForJob(id: string): Promise<Job> {
    for (let i = 0; i < 200; i++) {
      const res = await call('GET', `/v1/jobs/${id}`)
      const { job } = res.body as unknown as { job: Job }
      if (job.status === 'completed' || job.status === 'failed')
        return job
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error(`Job ${id} did not finish`)
  }

  /**
   * Answer `zfs get anas:restore` (the single and the batched form) from a map
   * the test can change mid-flight, so a mark can appear while a job waits.
   */
  function marksFollow(mock: MockExecutor): Map<string, string> {
    const marks = new Map<string, string>()
    const exec = mock.exec.bind(mock)
    mock.exec = async (command, args, o) => {
      if (command === ZFS && args[0] === 'get' && args.includes('anas:restore')) {
        mock.calls.push({ command, args })
        const datasets = args.slice(args.indexOf('--') + 1)
        const named = args.includes('name,value,source')
        const rows = datasets.map((d) => {
          const v = marks.get(d)
          const row = v === undefined ? '-\t-' : `${v}\tlocal`
          return named ? `${d}\t${row}` : row
        })
        return { stdout: `${rows.join('\n')}\n`, stderr: '', exitCode: 0 }
      }
      return exec(command, args, o)
    }
    return marks
  }

  /** Park the iSCSI mutex so a submitted job waits exactly where it re-reads. */
  async function parkRepairLock(): Promise<{ release: () => void, held: Promise<void> }> {
    let release!: () => void
    let locked!: () => void
    const isLocked = new Promise<void>((r) => {
      locked = r
    })
    const held = withIscsiLock(() => new Promise<void>((r) => {
      release = r
      locked()
    }))
    await isLocked
    return { release, held }
  }

  /** The ANAS-owned tree every mutation test runs against. */
  async function serveAnas(opts: { session?: boolean, hole?: boolean, holeDev?: string, fileLun?: string, storageCfg?: string } = {}) {
    await serve({
      manifest: anasManifest({ session: opts.session ?? false, ...(opts.fileLun ? { fileLun: opts.fileLun } : {}) }),
      saveconfigText: anasSaveconfig(opts.hole ?? false, opts.holeDev, opts.fileLun),
      ...(opts.storageCfg !== undefined ? { storageCfg: opts.storageCfg } : {}),
    })
  }

  /** The ANAS-owned EMPTY target — the only state a target delete may run on. */
  async function serveEmpty() {
    await serve({ manifest: emptyAnasManifest(), saveconfigText: emptyAnasSaveconfig() })
  }

  async function call(
    method: 'POST' | 'PUT' | 'DELETE' | 'GET',
    url: string,
    payload?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Res> {
    const res = await server!.inject({
      method,
      url,
      headers: { ...IDENTITY, ...headers },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    })
    return { statusCode: res.statusCode, headers: res.headers as Record<string, unknown>, body: res.json() }
  }

  const targetUrl = (iqn = ANAS_IQN) => `/v1/iscsi/targets/${encodeURIComponent(iqn)}`

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-iscsi-mut-'))
    await mkdir(join(dir, 'block', 'zd16'), { recursive: true })
    await writeFile(join(dir, 'block', 'zd16', 'size'), '4194304\n')
    // Pin the node name so a generated IQN matches the synthetic fixture's.
    process.env.ANAS_NODENAME = NODE_NAME
    // ident.2: the path the fixture's zvol LUN names IS the device it serves
    // (configfs says Major 230 Minor 16), and the image is a regular file. A
    // test that re-creates a volume under the LUN overrides this.
    process.env.ANAS_ISCSI_DEVICE_STAT = `${SERVED_ZVOL}=230:16;${SERVED_IMAGE}=file:2049:77`
  })

  afterEach(async () => {
    // server.close() waits for nothing, and a job still running then writes
    // into the directory this teardown removes — the rm fails ENOTEMPTY. So
    // the teardown waits ONCE, here, for every job this server accepted to
    // settle: the jobs list route through the file's own call, on
    // waitForJob's bound, and the test fails loudly if a job never does.
    if (server) {
      let pending: Job[] = []
      for (let i = 0; i < 200; i++) {
        const res = await call('GET', '/v1/jobs')
        const data = (res.body as unknown as { data: Job[] }).data
        pending = data.filter(j => j.status === 'queued' || j.status === 'running')
        if (pending.length === 0)
          break
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      await server.close()
      server = undefined
      assert.equal(pending.length, 0, `jobs still queued or running when the server closed: ${pending.map(j => `${j.operation} (${j.id}, ${j.status})`).join('; ')}`)
    }
    await rm(dir, { recursive: true, force: true })
    for (const [key, saved] of [
      ['ANAS_ISCSI_CONFIGFS', savedEnv.configfs],
      ['ANAS_ISCSI_SYS_BLOCK', savedEnv.block],
      ['ANAS_ISCSI_SAVECONFIG', savedEnv.saveconfig],
      ['ANAS_STORAGE_CFG', savedEnv.storage],
      ['ANAS_NODENAME', savedEnv.nodename],
      ['ANAS_ISCSI_INITIATOR_NAME', savedEnv.initiator],
      ['ANAS_FSTAB_PATH', savedEnv.fstab],
      ['ANAS_ISCSI_DEVICE_STAT', savedEnv.deviceStat],
    ] as const) {
      if (saved === undefined)
        delete process.env[key]
      else
        process.env[key] = saved
    }
  })

  // --- availability --------------------------------------------------------

  describe('LIO not installed — a guiding refusal, never a stack trace', () => {
    it('names the packages instead of failing obscurely', async () => {
      await serve()
      const res = await call('POST', '/v1/iscsi/targets', {
        name: 'vmstore',
        portals: [{ address: '192.168.200.50' }],
      })
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'lio-not-installed')
      assert.match(res.body.error!.message, /targetcli-fb python3-rtslib-fb/)
      // Installing them is iscsi.5's story — this only says what is missing.
      assert.ok(!res.headers['x-anas-confirm-code'], 'no confirm bypass for a missing package')
    })

    it('refuses every verb the same way, not just create', async () => {
      await serve()
      for (const [method, url, payload] of [
        ['PUT', targetUrl(), { auth: 'none' }],
        ['POST', `${targetUrl()}/state`, { action: 'disable' }],
        ['DELETE', targetUrl(), undefined],
        ['POST', `${targetUrl()}/luns`, { name: 'x', kind: 'zvol', backing: 'tank/v' }],
        ['PUT', `${targetUrl()}/luns/0`, { size: 1 }],
        ['DELETE', `${targetUrl()}/luns/0`, undefined],
      ] as const) {
        const res = await call(method, url, payload)
        assert.equal(res.statusCode, 409, `${method} ${url}`)
        assert.equal(res.body.error!.reason, 'lio-not-installed', `${method} ${url}`)
      }
    })
  })

  // --- the degraded-restore guard (GT-22) ----------------------------------

  describe('a degraded restore stops EVERY mutation (GT-22)', () => {
    it('refuses with a 409 that names the missing LUN and says what to do', async () => {
      await serveAnas({ hole: true })
      const res = await call('POST', `${targetUrl()}/luns`, {
        name: 'newdisk',
        kind: 'zvol',
        backing: 'tank/vol2',
      })
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'degraded-restore')
      assert.match(res.body.error!.message, /ghost/)
      assert.match(res.body.error!.message, /\/dev\/zvol\/tank\/gone/)
      assert.match(res.body.error!.message, /saveconfig/)
      // No confirm code: this is not a "are you sure", it is "not until it is
      // healed" — a save here would persist the hole permanently.
      assert.ok(!res.headers['x-anas-confirm-code'])
    })

    it('blocks the harmless-looking verbs too — every sequence ends in saveconfig', async () => {
      await serveAnas({ hole: true })
      const res = await call('POST', `${targetUrl()}/state`, { action: 'disable' })
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'degraded-restore')
    })

    it('a healthy tree is not blocked', async () => {
      await serveAnas()
      const res = await call('POST', `${targetUrl()}/state`, { action: 'disable' })
      assert.equal(res.statusCode, 202)
      assert.ok(res.body.job)
    })
  })

  // --- hands-off -----------------------------------------------------------

  describe('a foreign target is hands-off, and says why', () => {
    it('refuses a mutation on a target ANAS did not create', async () => {
      await serve({ manifest: readFileSync(join(fixturesDir, 'configfs-live.manifest'), 'utf-8'), saveconfigFixture: 'saveconfig-final.json' })
      const res = await call('POST', `${targetUrl(GT_IQN)}/state`, { action: 'disable' })
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'foreign-target')
      // The badge explains itself: the message carries the derivation.
      assert.match(res.body.error!.message, /not generated by ANAS/)
    })

    it('reading a foreign target is still allowed — only mutation is refused', async () => {
      await serve({ manifest: readFileSync(join(fixturesDir, 'configfs-live.manifest'), 'utf-8'), saveconfigFixture: 'saveconfig-final.json' })
      const res = await call('GET', targetUrl(GT_IQN))
      assert.equal(res.statusCode, 200)
    })
  })

  // --- create --------------------------------------------------------------

  describe('POST /v1/iscsi/targets', () => {
    it('generates the IQN and accepts the job', async () => {
      await serveAnas()
      const res = await call('POST', '/v1/iscsi/targets', {
        name: 'other',
        portals: [{ address: '192.168.200.50' }],
        // A target with no ACLs is refused — discovery is closed, so the
        // list is never optional at create.
        acls: [{ initiatorIqn: INITIATOR }],
      })
      assert.equal(res.statusCode, 202)
      assert.ok(res.body.job)
    })

    it('refuses a name whose generated IQN already exists — there is no rename', async () => {
      await serveAnas()
      const res = await call('POST', '/v1/iscsi/targets', {
        name: 'vmstore',
        portals: [{ address: '192.168.200.50' }],
      })
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'target-exists')
      assert.match(res.body.error!.message, /no rename/)
    })

    it('400s a wildcard portal — the threat model in one line', async () => {
      await serveAnas()
      const res = await call('POST', '/v1/iscsi/targets', {
        name: 'other',
        portals: [{ address: '0.0.0.0' }],
      })
      assert.equal(res.statusCode, 400)
      assert.match(res.body.error!.message, /wildcard/)
    })

    it('400s a link-local portal, which LIO would refuse opaquely (GT-25)', async () => {
      await serveAnas()
      const res = await call('POST', '/v1/iscsi/targets', {
        name: 'other',
        portals: [{ address: 'fe80::1' }],
      })
      assert.equal(res.statusCode, 400)
      assert.match(res.body.error!.message, /link-local/)
    })

    it('400s an ACL that could never log in under the chosen auth (GT-32)', async () => {
      await serveAnas()
      const res = await call('POST', '/v1/iscsi/targets', {
        name: 'other',
        portals: [{ address: '192.168.200.50' }],
        auth: 'chap',
        acls: [{ initiatorIqn: INITIATOR }],
      })
      assert.equal(res.statusCode, 400)
      assert.match(res.body.error!.message, /never be able to log in/)
    })

    it('400s a CHAP secret outside the 12–16 byte range LIO does not enforce (GT-34)', async () => {
      await serveAnas()
      const res = await call('POST', '/v1/iscsi/targets', {
        name: 'other',
        portals: [{ address: '192.168.200.50' }],
        auth: 'chap',
        acls: [{ initiatorIqn: INITIATOR, chapUserid: 'alice', chapSecret: 'short' }],
      })
      assert.equal(res.statusCode, 400)
      assert.match(res.body.error!.message, /12–16 bytes/)
    })

    it('refuses an EMPTY initiator ACL list — a target nobody is listed on is invisible to everyone', async () => {
      await serveAnas()
      // The file is read at request time, so writing the seam's path now is
      // enough: the refusal then names this node's own IQN.
      await writeFile(join(dir, 'absent-initiatorname.iscsi'), 'InitiatorName=iqn.1993-08.org.debian:01:1dd0a338f783\n')
      const res = await call('POST', '/v1/iscsi/targets', {
        name: 'other',
        portals: [{ address: '192.168.200.50' }],
        acls: [],
      })
      assert.equal(res.statusCode, 400)
      assert.equal(res.body.error!.code, 'VALIDATION_ERROR')
      assert.match(res.body.error!.message, /needs at least one initiator ACL/)
      assert.match(res.body.error!.message, /invisible to everyone/)
      assert.match(res.body.error!.message, /iqn\.1993-08\.org\.debian:01:1dd0a338f783/)
      assert.ok(!res.headers['x-anas-confirm-code'], 'a guiding 400, not a confirm gate')
    })

    it('the same refusal without the parenthetical when the node\'s own IQN is unknown', async () => {
      await serveAnas()
      // No file: open-iscsi may simply not be installed. The sentence still
      // says what to do — it just cannot name a value it does not have.
      const res = await call('POST', '/v1/iscsi/targets', {
        name: 'other',
        portals: [{ address: '192.168.200.50' }],
      })
      assert.equal(res.statusCode, 400)
      assert.match(res.body.error!.message, /needs at least one initiator ACL/)
      assert.ok(!/this node/.test(res.body.error!.message), res.body.error!.message)
    })

    it('401s without identity headers — anasd never acts for nobody', async () => {
      await serveAnas()
      const res = await server!.inject({
        method: 'POST',
        url: '/v1/iscsi/targets',
        payload: { name: 'other', portals: [{ address: '192.168.200.50' }] },
      })
      assert.equal(res.statusCode, 401)
    })
  })

  // --- edit ----------------------------------------------------------------

  describe('PUT /v1/iscsi/targets/:iqn', () => {
    it('an untouched edit is accepted and rewrites nothing', async () => {
      await serveAnas()
      const res = await call('PUT', targetUrl(), {})
      assert.equal(res.statusCode, 202)
    })

    it('confirm-gates removing an ACL that has a LIVE session (GT-36)', async () => {
      await serveAnas({ session: true })
      const res = await call('PUT', targetUrl(), { acls: [] })
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.code, 'CONFIRMATION_REQUIRED')
      assert.ok(res.headers['x-anas-confirm-code'], 'this one CAN be confirmed')
      assert.ok(res.body.error!.warnings!.some(w => w.includes(INITIATOR)))
      assert.ok(res.body.error!.warnings!.some(w => /stale/.test(w)))
    })

    it('the confirm code lets it through', async () => {
      await serveAnas({ session: true })
      const first = await call('PUT', targetUrl(), { acls: [] })
      const code = first.headers['x-anas-confirm-code'] as string
      const second = await call('PUT', targetUrl(), { acls: [] }, { 'x-anas-confirm': code })
      assert.equal(second.statusCode, 202)
    })

    it('removing an ACL with NO session needs no confirmation', async () => {
      await serveAnas()
      const res = await call('PUT', targetUrl(), { acls: [] })
      assert.equal(res.statusCode, 202)
    })

    it('removing the LAST ACL is accepted — the discovery sentence rides the job result as a warning', async () => {
      await serveAnas()
      // The generic targetcli success lets the sequence (acls delete +
      // saveconfig) complete so the job RESULT — not the 202 — can be read.
      const mock = mockOf()
      mock.addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      const res = await call('PUT', targetUrl(), { acls: [] })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(res.body.job!.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      const result = job.result as { warnings?: string[] }
      assert.ok(
        result.warnings?.some(w => /needs at least one initiator ACL/.test(w) && /invisible to everyone/.test(w)),
        JSON.stringify(result.warnings),
      )
    })

    it('an edit that KEEPS its ACLs adds no such warning', async () => {
      await serveAnas()
      const mock = mockOf()
      mock.addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      const res = await call('PUT', targetUrl(), { acls: [{ initiatorIqn: INITIATOR }] })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(res.body.job!.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      const result = job.result as { warnings?: string[] }
      assert.ok(!result.warnings?.some(w => /needs at least one initiator ACL/.test(w)), JSON.stringify(result.warnings))
    })

    it('400s turning CHAP on when a stored ACL has no credentials', async () => {
      await serveAnas()
      const res = await call('PUT', targetUrl(), {
        auth: 'chap',
        acls: [{ initiatorIqn: INITIATOR }],
      })
      assert.equal(res.statusCode, 400)
      assert.match(res.body.error!.message, /never be able to log in/)
    })

    it('400s an empty portal list — a target with no portal listens nowhere', async () => {
      await serveAnas()
      const res = await call('PUT', targetUrl(), { portals: [] })
      assert.equal(res.statusCode, 400)
      assert.match(res.body.error!.message, /at least one portal/)
    })

    // --- own.4(e): stored credentials that could not be READ -----------------
    //
    // The planted read-failure is the one the configfs tests use: a DIRECTORY
    // in place of the ACL's `password` FILE, so the read fails the way a
    // configfs attribute can fail on a live node. What must NEVER come out of
    // such a target is a decision taken from the placeholder the failed read
    // left behind — including the false "could never log in" 400.
    async function serveUnreadableStoredAuth() {
      await serveAnas()
      const password = join(dir, 'target', 'iscsi', ANAS_IQN, 'tpgt_1', 'acls', INITIATOR, 'auth', 'password')
      await rm(password)
      await mkdir(password)
    }

    it('409s turning CHAP on over unreadable stored credentials, not a false never-log-in 400', async () => {
      await serveUnreadableStoredAuth()
      const mock = mockOf()
      const res = await call('PUT', targetUrl(), { auth: 'chap', acls: [{ initiatorIqn: INITIATOR }] })
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'acl-auth-unreadable')
      assert.ok(!/never be able to log in/.test(res.body.error!.message), 'no sentence about a secret nobody read')
      assert.equal(
        res.body.error!.message,
        `The stored CHAP credentials of ${INITIATOR} could not be read just now, so nothing was changed. `
        + `Try again; if it keeps happening, check the node's kernel log.`,
      )
      assert.ok(!res.headers['x-anas-confirm-code'], 'a refusal with no confirm path: try again, not are-you-sure')
      // Nothing ran: the refusal is before any job, and the read layer itself
      // never calls targetcli.
      assert.equal(mock.calls.filter(c => c.command === TARGETCLI).length, 0, JSON.stringify(mock.calls.map(c => [c.command, c.args])))
    })

    it('409s a credential edit that leaves the secret box blank over the unreadable stored one', async () => {
      await serveUnreadableStoredAuth()
      // A panel-style edit: a new username, the secret box left blank to KEEP
      // the stored one — and the stored one was never read, so keeping it is
      // exactly the thing ANAS cannot promise.
      const res = await call('PUT', targetUrl(), { acls: [{ initiatorIqn: INITIATOR, chapUserid: 'alice' }] })
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'acl-auth-unreadable')
    })

    it('does not refuse over the mark when the request carries all four values itself', async () => {
      await serveUnreadableStoredAuth()
      // Nothing on this request needs the unreadable stored side, so the mark
      // is not its business: the edit answers for itself.
      const res = await call('PUT', targetUrl(), {
        acls: [{
          initiatorIqn: INITIATOR,
          chapUserid: 'alice',
          chapSecret: '0123456789ab',
          mutualUserid: 'bob',
          mutualSecret: '0123456789abc',
        }],
      })
      assert.equal(res.statusCode, 202, JSON.stringify(res.body))
      assert.notEqual(res.body.error?.reason, 'acl-auth-unreadable')
    })

    it('does not refuse a portal-only edit over the mark — it touches no credentials', async () => {
      await serveUnreadableStoredAuth()
      const res = await call('PUT', targetUrl(), { portals: [{ address: '192.168.200.50', port: 3260 }] })
      assert.equal(res.statusCode, 202, JSON.stringify(res.body))
    })

    it('leaves today\'s accepted edit accepted when the four files all read', async () => {
      await serveAnas()
      const mock = mockOf()
      mock.addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      // The same edit as the blank-secret case above, on a READABLE tree:
      // unchanged behaviour — accepted, and the job writes only the username.
      const res = await call('PUT', targetUrl(), { acls: [{ initiatorIqn: INITIATOR, chapUserid: 'alice' }] })
      assert.equal(res.statusCode, 202, JSON.stringify(res.body))
      const job = await waitForJob(res.body.job!.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
    })

    // --- M3 / LP6: portal removal under a live session -----------------------
    //
    // A two-portal target, A=192.168.200.50 and B=192.168.200.51, with a live
    // session whose connection came in on one of them. Removing the portal the
    // session came in on is a CONFIRM-with-warnings (LP6): the session survives
    // — LIO drops only the listener — but the initiator's next reconnect through
    // that address fails (iscsiadm error 8). It is NOT a refusal.
    const PORTAL_A = { address: '192.168.200.50', port: 3260 }
    const PORTAL_B = { address: '192.168.200.51', port: 3260 }
    async function serveTwoPortals(sessionAddress: string) {
      await serve({
        manifest: anasManifest({ session: true, portals: [PORTAL_A, PORTAL_B], sessionAddress }),
        saveconfigText: anasSaveconfig(),
      })
    }

    it('confirm-gates removing a portal a live session came in through (M3, LP6)', async () => {
      await serveTwoPortals(PORTAL_A.address)
      const res = await call('PUT', targetUrl(), { portals: [PORTAL_B] })
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.code, 'CONFIRMATION_REQUIRED')
      assert.ok(res.headers['x-anas-confirm-code'], 'a portal removal under a live connection CAN be confirmed')
      const warnings = res.body.error!.warnings!
      // The initiator is named, the removed address:port is named, and the truth
      // from LP6 is stated: session keeps running, reconnect fails with error 8.
      assert.ok(warnings.some(w => w.includes(INITIATOR)), JSON.stringify(warnings))
      assert.ok(warnings.some(w => /192\.168\.200\.50:3260/.test(w)), JSON.stringify(warnings))
      assert.ok(warnings.some(w => /keeps running/.test(w) && /error 8/.test(w)), JSON.stringify(warnings))
      // No overclaim about dropped I/O — the wording never says the session dies.
      assert.ok(!warnings.some(w => /drops the/.test(w) || /disconnect/.test(w)), JSON.stringify(warnings))
    })

    it('the confirm code applies the portal removal', async () => {
      await serveTwoPortals(PORTAL_A.address)
      const mock = mockOf()
      mock.addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      const first = await call('PUT', targetUrl(), { portals: [PORTAL_B] })
      const code = first.headers['x-anas-confirm-code'] as string
      const second = await call('PUT', targetUrl(), { portals: [PORTAL_B] }, { 'x-anas-confirm': code })
      assert.equal(second.statusCode, 202)
      const job = await waitForJob(second.body.job!.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      const result = job.result as { portalsRemoved?: number }
      assert.equal(result.portalsRemoved, 1)
    })

    it('removing a portal that carries NO live connection needs no confirmation', async () => {
      // The session came in on B; A is removed. That initiator can still re-login
      // through its own surviving portal, so there is nothing to warn about.
      await serveTwoPortals(PORTAL_B.address)
      const mock = mockOf()
      mock.addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      const res = await call('PUT', targetUrl(), { portals: [PORTAL_B] })
      assert.equal(res.statusCode, 202, JSON.stringify(res.body))
      assert.ok(!res.headers['x-anas-confirm-code'], 'no session on the removed address — no new gate')
    })

    it('adding a portal, or an untouched-portal edit, raises no portal gate', async () => {
      await serveTwoPortals(PORTAL_A.address)
      const mock = mockOf()
      mock.addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      // Keep both and add a third — nothing is removed, so nothing to confirm.
      const res = await call('PUT', targetUrl(), {
        portals: [PORTAL_A, PORTAL_B, { address: '192.168.200.52', port: 3260 }],
      })
      assert.equal(res.statusCode, 202, JSON.stringify(res.body))
      assert.ok(!res.headers['x-anas-confirm-code'])
    })

    it('a combined ACL-and-portal removal is ONE challenge carrying BOTH warnings (M3)', async () => {
      await serveTwoPortals(PORTAL_A.address)
      const res = await call('PUT', targetUrl(), { acls: [], portals: [PORTAL_B] })
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.code, 'CONFIRMATION_REQUIRED')
      const warnings = res.body.error!.warnings!
      // Both surface in the one challenge, not two sequential ones.
      assert.ok(warnings.some(w => /session drops the moment the ACL is removed/.test(w)), `ACL warning: ${JSON.stringify(warnings)}`)
      assert.ok(warnings.some(w => /error 8/.test(w)), `portal warning: ${JSON.stringify(warnings)}`)
      // The single minted code applies the whole edit — one challenge, not two.
      const code = res.headers['x-anas-confirm-code'] as string
      const mock = mockOf()
      mock.addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      const second = await call('PUT', targetUrl(), { acls: [], portals: [PORTAL_B] }, { 'x-anas-confirm': code })
      assert.equal(second.statusCode, 202, JSON.stringify(second.body))
    })
  })

  // --- state ---------------------------------------------------------------

  describe('POST /v1/iscsi/targets/:iqn/state', () => {
    it('400s a no-op rather than pretending it did something', async () => {
      await serveAnas()
      const res = await call('POST', `${targetUrl()}/state`, { action: 'enable' })
      assert.equal(res.statusCode, 400)
      assert.match(res.body.error!.message, /already enabled/)
    })

    it('404s an IQN that is not on this node', async () => {
      await serveAnas()
      const res = await call('POST', `${targetUrl('iqn.2026-08.nas.anas:nope')}/state`, { action: 'disable' })
      assert.equal(res.statusCode, 404)
    })

    it('400s a string that is not an iSCSI name at all', async () => {
      await serveAnas()
      const res = await call('POST', '/v1/iscsi/targets/not-an-iqn/state', { action: 'disable' })
      assert.equal(res.statusCode, 400)
    })
  })

  // --- target delete -------------------------------------------------------

  describe('DELETE /v1/iscsi/targets/:iqn — an empty, session-free target is the only deletable one', () => {
    it('refuses a target with a LIVE session — names the initiators, no bypass, nothing runs', async () => {
      await serveAnas({ session: true })
      const mock = mockOf()
      const res = await call('DELETE', targetUrl())
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'live-sessions')
      // No confirm code: there is no confirm path left to send one through.
      assert.ok(!res.headers['x-anas-confirm-code'])
      assert.match(res.body.error!.message, new RegExp(INITIATOR.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
      assert.match(res.body.error!.message, /Log the initiators out first/)
      // Nothing ran: the read layer never calls targetcli, so any targetcli
      // call at all would be the delete sequence — and it must not be there.
      assert.equal(
        mock.calls.filter(c => c.command === TARGETCLI).length,
        0,
        JSON.stringify(mock.calls.map(c => [c.command, c.args])),
      )
    })

    it('does not honour a confirm code — the gate is gone entirely', async () => {
      await serveAnas({ session: true })
      const res = await call('DELETE', targetUrl(), undefined, { 'x-anas-confirm': 'a-code-from-nowhere' })
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'live-sessions')
      assert.ok(!res.headers['x-anas-confirm-code'])
    })

    it('refuses a target that still has LUNs — names them and says delete them first', async () => {
      await serveAnas()
      const mock = mockOf()
      const res = await call('DELETE', targetUrl())
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'target-has-luns')
      assert.ok(!res.headers['x-anas-confirm-code'])
      assert.match(res.body.error!.message, /vmdisk1/)
      assert.match(res.body.error!.message, /Delete the LUNs first/)
      assert.match(res.body.error!.message, /destroyBacking/)
      assert.equal(mock.calls.filter(c => c.command === TARGETCLI).length, 0)
    })

    it('deletes an EMPTY, session-free target — no confirm at all, exact argv', async () => {
      await serveEmpty()
      const mock = mockOf()
      mock.addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      const res = await call('DELETE', targetUrl())
      assert.equal(res.statusCode, 202)
      assert.ok(!res.headers['x-anas-confirm-code'], 'an empty target is not data-destroying — no confirm gate')
      const job = await waitForJob(res.body.job!.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      assert.deepEqual(job.result, { iqn: ANAS_IQN })
      // The whole sequence, nothing more: delete the target, save. An empty
      // target has no backstores of its own, so there is no cleanup to assert.
      assert.deepEqual(
        mock.calls.filter(c => c.command === TARGETCLI).map(c => c.args),
        [
          ['/iscsi', 'delete', ANAS_IQN],
          ['saveconfig'],
        ],
      )
    })
  })

  // --- LUN add -------------------------------------------------------------

  describe('POST /v1/iscsi/targets/:iqn/luns', () => {
    it('refuses a duplicate LUN name — it is the SCSI model string (GT-15)', async () => {
      await serveAnas()
      const res = await call('POST', `${targetUrl()}/luns`, {
        name: 'vmdisk1',
        kind: 'zvol',
        backing: 'tank/vol2',
      })
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'name-taken')
      assert.match(res.body.error!.message, /SCSI model string/)
    })

    it('refuses exporting the SAME zvol through a second LUN', async () => {
      await serveAnas()
      const res = await call('POST', `${targetUrl()}/luns`, {
        name: 'vmdisk9',
        kind: 'zvol',
        backing: 'tank/vol1',
      })
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'backing-already-mapped')
      assert.match(res.body.error!.message, /two initiators to write to it at once/)
    })

    it('refuses a PVE guest volume (pvepool.1)', async () => {
      // The naming rule is scoped to PVE's storage: `tank` as the configured
      // pool of a zfspool storage makes `tank/vm-101-disk-0` a guest disk.
      await serveAnas({ storageCfg: 'zfspool: local-zfs\n\tpool tank\n\tcontent images,rootdir\n' })
      const res = await call('POST', `${targetUrl()}/luns`, {
        name: 'guestdisk',
        kind: 'zvol',
        backing: 'tank/vm-101-disk-0',
      })
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'pve-guest-volume')
    })

    it('ACCEPTS a guest-LOOKING zvol on a pool PVE has no storage for (pvepool.1)', async () => {
      await serveAnas()
      const res = await call('POST', `${targetUrl()}/luns`, {
        name: 'guestdisk',
        kind: 'zvol',
        backing: 'tank/vm-101-disk-0',
      })
      // It reaches the job queue — every preflight passed.
      assert.equal(res.statusCode, 202)
    })

    it('refuses a backing dataset inside PVE\'s footprint and ALLOWS its sibling (pvepool.1)', async () => {
      await serveAnas({ storageCfg: 'zfspool: local-zfs\n\tpool tank/media\n\tcontent images,rootdir\n' })
      const owned = await call('POST', `${targetUrl()}/luns`, {
        name: 'rootlun',
        kind: 'zvol',
        backing: 'tank/media',
      })
      assert.equal(owned.statusCode, 409)
      assert.equal(owned.body.error!.reason, 'pve-owned-backing')
      assert.match(owned.body.error!.message, /tank\/media as a storage root/)
      const sibling = await call('POST', `${targetUrl()}/luns`, {
        name: 'siblun',
        kind: 'zvol',
        backing: 'tank/other/lun0',
      })
      assert.equal(sibling.statusCode, 202)
    })

    it('400s a file LUN with no size — a fileio size is fixed at creation', async () => {
      await serveAnas()
      const res = await call('POST', `${targetUrl()}/luns`, {
        name: 'image1',
        kind: 'file',
        backing: 'tank/images',
      })
      assert.equal(res.statusCode, 400)
      assert.match(res.body.error!.message, /fixed at creation/)
    })

    it('400s a zvol LUN that carries a size — the volume already has one', async () => {
      await serveAnas()
      const res = await call('POST', `${targetUrl()}/luns`, {
        name: 'image1',
        kind: 'zvol',
        backing: 'tank/vol2',
        size: 4096,
      })
      assert.equal(res.statusCode, 400)
      assert.match(res.body.error!.message, /grow the volume/)
    })

    it('400s a block size LIO does not accept', async () => {
      await serveAnas()
      const res = await call('POST', `${targetUrl()}/luns`, {
        name: 'image1',
        kind: 'zvol',
        backing: 'tank/vol2',
        blockSize: 3000,
      })
      assert.equal(res.statusCode, 400)
    })

    it('accepts a zvol the read layer has never seen', async () => {
      await serveAnas()
      const res = await call('POST', `${targetUrl()}/luns`, {
        name: 'vmdisk2',
        kind: 'zvol',
        backing: 'tank/vol2',
      })
      assert.equal(res.statusCode, 202)
    })

    // M4: a POOL is not a volume. `/dev/zvol/tank` is not a device node, so the
    // old code answered 202 and the job died inside `targetcli` with an opaque
    // message. The refusal has to happen at the door, and say what to type.
    it('refuses a POOL name as a zvol backing — no job, and it names the <pool>/<volume> form', async () => {
      await serveAnas()
      const res = await call('POST', `${targetUrl()}/luns`, {
        name: 'pooldisk',
        kind: 'zvol',
        backing: 'tank',
      })
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'not-a-volume')
      assert.match(res.body.error!.message, /<pool>\/<volume>/)
      assert.ok(!res.body.job, 'nothing may be queued for a backing that cannot exist')
      assert.equal(mockOf().calls.filter(c => c.command === TARGETCLI).length, 0, JSON.stringify(mockOf().calls))
    })

    it('refuses the spelled-out /dev/zvol/<pool> form too — same door, same answer', async () => {
      await serveAnas()
      const res = await call('POST', `${targetUrl()}/luns`, {
        name: 'pooldisk',
        kind: 'zvol',
        backing: '/dev/zvol/tank',
      })
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'not-a-volume')
    })

    it('accepts an AHR pool NAME as a file backing — the image lands under the pool\'s mountpoint', async () => {
      // The pool's "mountpoint" is a real temp directory: the job's
      // createSparseImage is real file I/O, and the point of the test is that
      // the NAME resolved onto it. fstab is pointed at a temp file so the
      // boot-ordering step (iscsi.8) the same job runs never touches the host's.
      const mountDir = join(dir, 'ahr0')
      await mkdir(mountDir, { recursive: true })
      process.env.ANAS_FSTAB_PATH = join(dir, 'fstab')
      await writeFile(join(dir, 'fstab'), '')
      await serveAnas()
      const mock = mockOf()
      // The MockExecutor is first-match, and serveAnas() already registered the
      // fixture pool MOUNTED at /mnt/anas-ahr/ahr0 — both as the findmnt entry
      // and as the LVM nodes' mountpoints, the two sources the topology reader
      // consults for a pool's mount. Those would shadow everything added here
      // and the image would land under /mnt/anas-ahr/ahr0, not the temp dir
      // this test points the name at. Clear the defaults and re-register the
      // AHR reads with BOTH sources agreeing on the temp mountpoint.
      mock.clearFixtures()
      const lsblk = JSON.parse(mockFixtures.ahrLsblk().stdout) as { blockdevices: LsblkNode[] }
      const pointMounts = (nodes: LsblkNode[]): void => {
        for (const n of nodes) {
          if (n.type === 'lvm')
            n.mountpoint = mountDir
          if (n.children)
            pointMounts(n.children)
        }
      }
      pointMounts(lsblk.blockdevices)
      mock.addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      mock.addFixture({ command: '/usr/bin/cat', args: MDSTAT_CAT_ARGS, result: mockFixtures.ahrMdstat() })
      mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md127'), result: mockFixtures.ahrMdadmExportR1() })
      mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md126'), result: mockFixtures.ahrMdadmExportR2() })
      mock.addFixture({ command: '/usr/bin/lsblk', args: AHR_LSBLK_ARGS, result: { stdout: JSON.stringify(lsblk), stderr: '', exitCode: 0 } })
      mock.addFixture({ command: '/usr/bin/ls', args: ['-la', '/dev/disk/by-id/'], result: mockFixtures.diskByIdListing() })
      mock.addFixture({ command: '/usr/sbin/vgs', args: VGS_ARGS, result: mockFixtures.ahrVgs() })
      mock.addFixture({ command: '/usr/sbin/lvs', args: LVS_ARGS, result: mockFixtures.ahrLvs() })
      mock.addFixture({ command: '/usr/sbin/pvs', args: PVS_ARGS, result: mockFixtures.ahrPvs() })
      mock.addFixture({ command: '/usr/bin/findmnt', args: AHR_FINDMNT_ARGS, result: {
        stdout: JSON.stringify({ filesystems: [{ target: mountDir, source: '/dev/mapper/ahr0-ahr0--vol', fstype: 'btrfs', options: 'rw,relatime,subvolid=5,subvol=/' }] }),
        stderr: '',
        exitCode: 0,
      } })
      // cr.64b1 (B): the LUN add's backing keys resolve the image directory
      // through the WHOLE mount table (`findmnt --json`), and inside a guard
      // door an unreadable table now refuses 503 instead of locking nothing —
      // so the cleared mock answers it too, with the same pool row.
      mock.addFixture({ command: '/usr/bin/findmnt', args: ['--json'], result: {
        stdout: JSON.stringify({ filesystems: [{ target: mountDir, source: '/dev/mapper/ahr0-ahr0--vol', fstype: 'btrfs', options: 'rw,relatime,subvolid=5,subvol=/' }] }),
        stderr: '',
        exitCode: 0,
      } })

      const res = await call('POST', `${targetUrl()}/luns`, {
        name: 'ahrimg',
        kind: 'file',
        backing: 'ahr0',
        size: 1024 * 1024,
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(res.body.job!.id)
      assert.equal(job.status, 'completed')

      // The image exists under the pool's MOUNTPOINT — the name resolved there.
      const img = await stat(join(mountDir, 'ahrimg.raw'))
      assert.equal(img.size, 1024 * 1024)
      // …and the backstore LIO was told about points at that same path.
      const create = mock.calls.find(c => c.command === TARGETCLI
        && c.args.includes('/backstores/fileio')
        && c.args.join(' ').includes('name=ahrimg'))
      assert.ok(create, 'the fileio backstore create was issued')
      assert.ok(create!.args.join(' ').includes(`file_or_dev=${join(mountDir, 'ahrimg.raw')}`))
    })

    it('an ordering write that cannot happen is a WARNING in the job result, never silent (own.9 b)', async () => {
      // Same world as the AHR file-backing test above: the pool's mountpoint is
      // a real temp directory, the fstab a temp file the job may edit.
      const mountDir = join(dir, 'ahr0warn')
      await mkdir(mountDir, { recursive: true })
      const warnFstab = join(dir, 'fstab-warn')
      process.env.ANAS_FSTAB_PATH = warnFstab
      const seed = `/dev/ahr0/ahr0-vol ${mountDir} btrfs nofail 0 0\n`
      await writeFile(warnFstab, seed)
      // `.bak` a DIRECTORY: the fstab writer's recovery copy cannot be written,
      // so the ordering edit is refused before a byte changes — the failure the
      // old boolean answer swallowed as "nothing needed".
      await mkdir(`${warnFstab}.bak`)
      await serveAnas()
      const mock = mockOf()
      mock.clearFixtures()
      const lsblk = JSON.parse(mockFixtures.ahrLsblk().stdout) as { blockdevices: LsblkNode[] }
      const pointMounts = (nodes: LsblkNode[]): void => {
        for (const n of nodes) {
          if (n.type === 'lvm')
            n.mountpoint = mountDir
          if (n.children)
            pointMounts(n.children)
        }
      }
      pointMounts(lsblk.blockdevices)
      mock.addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      mock.addFixture({ command: '/usr/bin/cat', args: MDSTAT_CAT_ARGS, result: mockFixtures.ahrMdstat() })
      mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md127'), result: mockFixtures.ahrMdadmExportR1() })
      mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md126'), result: mockFixtures.ahrMdadmExportR2() })
      mock.addFixture({ command: '/usr/bin/lsblk', args: AHR_LSBLK_ARGS, result: { stdout: JSON.stringify(lsblk), stderr: '', exitCode: 0 } })
      mock.addFixture({ command: '/usr/bin/ls', args: ['-la', '/dev/disk/by-id/'], result: mockFixtures.diskByIdListing() })
      mock.addFixture({ command: '/usr/sbin/vgs', args: VGS_ARGS, result: mockFixtures.ahrVgs() })
      mock.addFixture({ command: '/usr/sbin/lvs', args: LVS_ARGS, result: mockFixtures.ahrLvs() })
      mock.addFixture({ command: '/usr/sbin/pvs', args: PVS_ARGS, result: mockFixtures.ahrPvs() })
      mock.addFixture({ command: '/usr/bin/findmnt', args: AHR_FINDMNT_ARGS, result: {
        stdout: JSON.stringify({ filesystems: [{ target: mountDir, source: '/dev/mapper/ahr0-ahr0--vol', fstype: 'btrfs', options: 'rw,relatime,subvolid=5,subvol=/' }] }),
        stderr: '',
        exitCode: 0,
      } })
      mock.addFixture({ command: '/usr/bin/findmnt', args: ['--json'], result: {
        stdout: JSON.stringify({ filesystems: [{ target: mountDir, source: '/dev/mapper/ahr0-ahr0--vol', fstype: 'btrfs', options: 'rw,relatime,subvolid=5,subvol=/' }] }),
        stderr: '',
        exitCode: 0,
      } })

      const res = await call('POST', `${targetUrl()}/luns`, {
        name: 'ahrwarn',
        kind: 'file',
        backing: 'ahr0',
        size: 1024 * 1024,
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(res.body.job!.id)
      // The ordering is never fatal to the caller's job: the image is made.
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      assert.equal((await stat(join(mountDir, 'ahrwarn.raw'))).size, 1024 * 1024)
      // The failure reaches the job result, in the ruled words.
      const warnings = (job.result as { warnings?: string[] }).warnings ?? []
      assert.ok(
        warnings.some(w => w.startsWith(`The boot-ordering options for pool 'ahr0' could not be written to its /etc/fstab line (`)
          && w.endsWith(`) — the iSCSI target may start before the pool is mounted after a reboot`)),
        JSON.stringify(warnings),
      )
      // The refusal happened before the edit: the line is byte-identical.
      assert.equal(readFileSync(warnFstab, 'utf8'), seed)
    })

    it('refuses an UNMOUNTED AHR pool name before the job — naming it, saying to mount it', async () => {
      process.env.ANAS_FSTAB_PATH = join(dir, 'fstab')
      await writeFile(join(dir, 'fstab'), '')
      await serveAnas()
      const mock = mockOf()
      // First-match again: without the clear the server-registered findmnt
      // still shows the pool mounted and the refusal below never fires. Both
      // sources the reader consults for a mount must agree on "none" — the
      // findmnt list is empty AND no lsblk LVM node carries a mountpoint.
      mock.clearFixtures()
      mock.addFixture({ command: '/usr/bin/cat', args: MDSTAT_CAT_ARGS, result: mockFixtures.ahrMdstat() })
      mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md127'), result: mockFixtures.ahrMdadmExportR1() })
      mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md126'), result: mockFixtures.ahrMdadmExportR2() })
      const lsblk = JSON.parse(mockFixtures.ahrLsblk().stdout) as { blockdevices: LsblkNode[] }
      const clearMounts = (nodes: LsblkNode[]): void => {
        for (const n of nodes) {
          if (n.type === 'lvm')
            n.mountpoint = undefined
          if (n.children)
            clearMounts(n.children)
        }
      }
      clearMounts(lsblk.blockdevices)
      mock.addFixture({ command: '/usr/bin/lsblk', args: AHR_LSBLK_ARGS, result: { stdout: JSON.stringify(lsblk), stderr: '', exitCode: 0 } })
      mock.addFixture({ command: '/usr/bin/ls', args: ['-la', '/dev/disk/by-id/'], result: mockFixtures.diskByIdListing() })
      mock.addFixture({ command: '/usr/sbin/vgs', args: VGS_ARGS, result: mockFixtures.ahrVgs() })
      mock.addFixture({ command: '/usr/sbin/lvs', args: LVS_ARGS, result: mockFixtures.ahrLvs() })
      mock.addFixture({ command: '/usr/sbin/pvs', args: PVS_ARGS, result: mockFixtures.ahrPvs() })
      mock.addFixture({ command: '/usr/bin/findmnt', args: AHR_FINDMNT_ARGS, result: { stdout: JSON.stringify({ filesystems: [] }), stderr: '', exitCode: 0 } })

      const res = await call('POST', `${targetUrl()}/luns`, {
        name: 'ahrimg',
        kind: 'file',
        backing: 'ahr0',
        size: 1024 * 1024,
      })
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'ahr-pool-unmounted')
      assert.match(res.body.error!.message, /'ahr0' is an AHR pool, but it is not mounted — mount it first, then place the image/)
    })
  })

  // --- LUN resize ----------------------------------------------------------

  describe('PUT /v1/iscsi/targets/:iqn/luns/:n', () => {
    // Live-proof F13: the two doors used to disagree about the SAME safe
    // operation. `PUT /pools/:pool/datasets/:name {volsize}` accepted a grow of a
    // held zvol (iscsi.3 allows it, and it is live end to end — measured), while
    // this door refused every resize under a session. A user who met the iSCSI
    // refusal first concluded it could not be done.
    it('ALLOWS growing a zvol LUN under a live session — it is live, and the other door already allows it', async () => {
      await serveAnas({ session: true })
      const res = await call('PUT', `${targetUrl()}/luns/0`, { size: 4294967296 })
      assert.equal(res.statusCode, 202)
    })

    it('still refuses a FILE-backed resize under a live session — it is a recreate, not a grow', async () => {
      await serveAnas({ session: true, fileLun: '/tank/images/imgdisk.raw' })
      const res = await call('PUT', `${targetUrl()}/luns/1`, { size: 4294967296 })
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'session-open')
      assert.match(res.body.error!.message, /size is fixed at creation/)
      assert.match(res.body.error!.message, /no confirm bypass/)
      assert.ok(!res.headers['x-anas-confirm-code'], 'there is no way to confirm past this')
      assert.match(res.body.error!.message, new RegExp(INITIATOR.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    })

    it('still refuses a WRITE-CACHE change under a live session (GT-42)', async () => {
      await serveAnas({ session: true })
      const res = await call('PUT', `${targetUrl()}/luns/0`, { writeBack: true })
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'session-open')
      assert.match(res.body.error!.message, /write cache/i)
      // The zvol clause says WHEN the new size is seen, never WHO rescans: a
      // PVE 9.3 initiator no longer rescans an existing LUN by itself.
      assert.ok(res.body.error!.message.endsWith(' (GROWING a zvol-backed LUN is allowed under a live session: it is live end to end; the initiator sees the new size after a rescan.)'), res.body.error!.message)
    })

    /**
     * The same ANAS target, but the zvol's sysfs size file is gone — the exact
     * shape of M2 (#53): `lun.size` reads back null, and no gate below may take
     * that as "therefore a grow".
     */
    async function serveAnasUnreadableSize(opts: { session?: boolean } = {}) {
      await serveAnas(opts)
      await rm(join(dir, 'block', 'zd16', 'size'))
    }

    it('refuses ANY size change when the current size could not be read — it cannot be proven a grow (M2 #53)', async () => {
      await serveAnasUnreadableSize()
      const mock = mockOf()
      const res = await call('PUT', `${targetUrl()}/luns/0`, { size: 1048576 })
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'size-unknown')
      assert.match(res.body.error!.message, /cannot prove/)
      assert.match(res.body.error!.message, /no confirm bypass/)
      assert.ok(!res.headers['x-anas-confirm-code'], 'there is no way to confirm past this')
      // The old code took the null size as a grow and ran a direction-blind
      // `zfs set volsize=` — a silent truncation. Nothing may have run.
      assert.equal(
        // (cr.35: the read context's `zfs list -H -o name,mountpoint` now runs
        // through the executor too — a read, so it is not counted here.)
        mock.calls.filter(c => c.command === TARGETCLI || (c.command === ZFS && c.args[0] !== 'list')).length,
        0,
        JSON.stringify(mock.calls.map(c => [c.command, c.args])),
      )
    })

    it('refuses a size change on an unreadable-size LUN even UNDER a live session — the zvol exemption cannot vouch for it (M2 #53)', async () => {
      await serveAnasUnreadableSize({ session: true })
      const res = await call('PUT', `${targetUrl()}/luns/0`, { size: 4294967296 })
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'size-unknown')
      assert.ok(!res.headers['x-anas-confirm-code'])
    })

    it('a combined {size, writeBack} on a zvol runs BOTH the grow and the cache change (M1)', async () => {
      await serveAnas()
      const mock = mockOf()
      mock.addFixture({ command: ZFS, result: { stdout: '', stderr: '', exitCode: 0 } })
      mock.addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      const res = await call('PUT', `${targetUrl()}/luns/0`, { size: 4294967296, writeBack: true })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(res.body.job!.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      // The grow ran…
      assert.ok(
        mock.calls.some(c => c.command === ZFS && c.args.join(' ').includes('volsize=4294967296')),
        JSON.stringify(mock.calls.map(c => [c.command, c.args])),
      )
      // …AND the emulate_write_cache change the audit params and the ON warning
      // both claim — the old code ran the grow only.
      assert.ok(
        mock.calls.some(c => c.command === TARGETCLI && c.args.includes('emulate_write_cache=1')),
        JSON.stringify(mock.calls.map(c => [c.command, c.args])),
      )
      const result = job.result as { warnings?: string[] }
      assert.ok(result.warnings?.some(w => /Write-back caching is ON/.test(w)), JSON.stringify(result.warnings))
      // A combined request is still a grow, so it carries the guest guidance too.
      assert.ok(result.warnings?.includes(lunGrowGuidance(4294967296)), JSON.stringify(result.warnings))
    })

    it('refuses a SHRINK, with NO bypass (GT-40)', async () => {
      await serveAnas()
      const res = await call('PUT', `${targetUrl()}/luns/0`, { size: 1048576 })
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'shrink')
      assert.match(res.body.error!.message, /no confirm bypass/)
      assert.ok(!res.headers['x-anas-confirm-code'])
    })

    it('accepts a grow when nobody is logged in', async () => {
      await serveAnas()
      const res = await call('PUT', `${targetUrl()}/luns/0`, { size: 4294967296 })
      assert.equal(res.statusCode, 202)
    })

    /** Let a resize job run to completion so its RESULT can be read. */
    async function finishedResizeJob(opts: { session?: boolean } = {}) {
      await serveAnas(opts)
      const mock = mockOf()
      mock.addFixture({ command: ZFS, result: { stdout: '', stderr: '', exitCode: 0 } })
      mock.addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      const res = await call('PUT', `${targetUrl()}/luns/0`, { size: 4294967296 })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(res.body.job!.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      return job.result as { warnings?: string[] }
    }

    it('a zvol grow carries the guest guidance as a warning — even when nobody is logged in', async () => {
      const result = await finishedResizeJob()
      assert.ok(result.warnings?.includes(lunGrowGuidance(4294967296)), JSON.stringify(result.warnings))
      // Plain ASCII on purpose: it rides job results, logs and notifications.
      assert.ok(!/[^\x20-\x7E]/.test(lunGrowGuidance(4294967296)))
    })

    it('under a live session it carries the SAME sentence — the old rescan warning is gone (one source)', async () => {
      const result = await finishedResizeJob({ session: true })
      assert.ok(result.warnings?.includes(lunGrowGuidance(4294967296)), JSON.stringify(result.warnings))
      assert.ok(
        !result.warnings?.some(w => /rescans|OLD size/.test(w)),
        `the pre-guidance rescan sentence must not ride the result: ${JSON.stringify(result.warnings)}`,
      )
    })

    it('a write-cache change carries no grow guidance — it is not a grow', async () => {
      await serveAnas()
      const mock = mockOf()
      mock.addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      const res = await call('PUT', `${targetUrl()}/luns/0`, { writeBack: true })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(res.body.job!.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      const result = job.result as { warnings?: string[] }
      assert.ok(!result.warnings?.includes(lunGrowGuidance(4294967296)), JSON.stringify(result.warnings))
      // The write-back caveat still rides — only the grow sentence does not.
      assert.ok(result.warnings?.some(w => /Write-back caching is ON/.test(w)), JSON.stringify(result.warnings))
    })

    it('400s an empty body — nothing to change is not a change', async () => {
      await serveAnas()
      const res = await call('PUT', `${targetUrl()}/luns/0`, {})
      assert.equal(res.statusCode, 400)
      assert.match(res.body.error!.message, /Nothing to change/)
    })

    it('404s a LUN index the target does not have', async () => {
      await serveAnas()
      const res = await call('PUT', `${targetUrl()}/luns/7`, { size: 4294967296 })
      assert.equal(res.statusCode, 404)
    })

    it('400s a LUN index that is not a non-negative integer', async () => {
      await serveAnas()
      const res = await call('PUT', `${targetUrl()}/luns/abc`, { size: 1 })
      assert.equal(res.statusCode, 400)
    })
  })

  /** The mount table that resolves the image LUN onto a dataset (kind `file`). */
  const TANK_TABLE = 'tank\t/tank\ntank/images\t/tank/images\n'

  /**
   * The seeded mount tree plus `/tank` as a live ZFS mount — the
   * serving-filesystem proof (#85) `matchMountpoint` demands before it will
   * claim a dataset for a file path at all.
   */
  function findmntWithTank(): string {
    const tree = JSON.parse(readFileSync(join(__dirname, '../../fixtures/mounts/findmnt-full.json'), 'utf8')) as
      { filesystems: Record<string, unknown>[] }
    tree.filesystems.push({ target: '/tank', source: 'tank', fstype: 'zfs' })
    return JSON.stringify(tree)
  }

  /** Answer the two reads that resolve the image LUN onto tank (kind `file`). */
  function resolveImageOnTank(mock: MockExecutor): void {
    mock.prependFixture({ command: '/usr/bin/findmnt', args: ['--json'], result: { stdout: findmntWithTank(), stderr: '', exitCode: 0 } })
    // prepend: the dev seed answers the mountpoint read too, and the
    // exact-args lane answers with the FIRST match.
    mock.prependFixture({ command: ZFS, args: ['list', '-H', '-o', 'name,mountpoint'], result: { stdout: TANK_TABLE, stderr: '', exitCode: 0 } })
  }

  /** The mount table that resolves the image LUN onto a dataset (kind `file`). */
  const TANKLESS_TABLE = 'testpool\t/testpool\ntestpool/media\t/testpool/media\n'

  /**
   * Answer the ZFS mountpoint read and the mdstat read from values the test
   * flips AFTER the 202 — the way to move a file LUN's owner or kind between
   * the request and the job without touching the served device or the unit
   * serial (which would fail the identity check instead of the gates).
   * `table: null` / `mdstatFails: false` keep the fixtures answering.
   */
  function mountReadsFollow(mock: MockExecutor): {
    table: { stdout: string, exitCode: number } | null
    mdstatFails: boolean
  } {
    const state = { table: null as { stdout: string, exitCode: number } | null, mdstatFails: false }
    const exec = mock.exec.bind(mock)
    mock.exec = async (command, args, o) => {
      if (state.table !== null && command === ZFS && args.join(' ') === 'list -H -o name,mountpoint') {
        mock.calls.push({ command, args })
        return { stdout: state.table.stdout, stderr: '', exitCode: state.table.exitCode }
      }
      if (state.mdstatFails && command === '/usr/bin/cat' && args.join(' ') === MDSTAT_CAT_ARGS.join(' ')) {
        mock.calls.push({ command, args })
        return { stdout: '', stderr: 'mock: mdstat unreadable', exitCode: 1 }
      }
      return exec(command, args, o)
    }
    return state
  }

  /** Anything that would change the node — the read-side `zfs list` excluded. */
  const mutations = () => mockOf().calls.filter(c => c.command === TARGETCLI || (c.command === ZFS && c.args[0] !== 'list'))

  /** Let today's job run its sequence if no gate stops it, so a red is a MISSING refusal. */
  function letItRun() {
    const mock = mockOf()
    mock.addFixture({ command: ZFS, result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
  }

  // --- own.4f: the update door's refusals are ONE gate list, asked twice ----

  describe('PUT luns/:n — every gate the request asked is asked again inside the job', () => {
    const aclDir = () => join(dir, 'target', 'iscsi', ANAS_IQN, 'tpgt_1', 'acls', INITIATOR)

    /** A logged-in session block, as the kernel's ACL `info` reports one (GT-38). */
    const SESSION_ON = `InitiatorName: ${INITIATOR}\nInitiatorAlias: anas-pve\nLIO Session ID: 1   ISID: 0x00 02 3d 00 00 02  TSIH: 1  SessionType: Normal\nSession State: TARG_SESS_STATE_LOGGED_IN\n----------------------[iSCSI Session Values]-----------------------\n----------------------[iSCSI Connections]-------------------------\nCID: 0  Connection State: TARG_CONN_STATE_LOGGED_IN\n   Address 192.168.200.60 TCP  StatSN: 0x6916c3e9\n`

    // A red test that throws before its release must not leave the iSCSI mutex
    // held forever — that would stall every later job in this file.
    const parked: { release: () => void }[] = []
    afterEach(() => {
      for (const lock of parked.splice(0))
        lock.release()
    })

    /** Send the update with the mutex parked: the job waits exactly where it re-reads. */
    async function queuedUpdate(index: number, payload: Record<string, unknown>) {
      const lock = await parkRepairLock()
      parked.push(lock)
      const res = await call('PUT', `${targetUrl()}/luns/${index}`, payload)
      const reads = mockOf().calls.filter(c => c.command === ZFS || c.command === '/usr/bin/findmnt').map(c => `${c.command} ${c.args.join(' ')}`)
      assert.equal(res.statusCode, 202, `${JSON.stringify(res.body)} ${JSON.stringify(reads)}`)
      return { lock, id: res.body.job!.id }
    }

    async function refusedJob(id: string, sentence: RegExp) {
      const job = await waitForJob(id)
      assert.equal(job.status, 'failed')
      // A gate refusal rides the job as CONFLICT — the request's reason, not a
      // bare internal error (the whole point of one gate list asked twice).
      assert.equal(job.error!.code, 'CONFLICT', JSON.stringify(job.error))
      assert.match(job.error!.message, sentence)
      assert.equal(mutations().length, 0, JSON.stringify(mutations().map(c => [c.command, c.args])))
    }

    it('the size becomes unreadable while the job waits — the request\'s size-unknown sentence, no zfs set', async () => {
      await serveAnas()
      letItRun()
      const { lock, id } = await queuedUpdate(0, { size: 4294967296 })
      await rm(join(dir, 'block', 'zd16', 'size'))
      lock.release()
      await lock.held
      // The route's sentence (moved, not retyped): it names the refresh and the
      // no-bypass, where the job-time check used to say "re-read inside the job".
      await refusedJob(id, /cannot prove/)
      await refusedJob(id, /no confirm bypass/)
    })

    it('the volume grows past the request while the job waits — the grow is now a shrink: the request\'s shrink sentence', async () => {
      await serveAnas()
      mockOf().addFixture({ command: ZFS, result: { stdout: '', stderr: '', exitCode: 0 } })
      const { lock, id } = await queuedUpdate(0, { size: 4294967296 })
      // The volume grew to 8 GiB while the job waited; 4 GiB is a shrink now.
      await writeFile(join(dir, 'block', 'zd16', 'size'), '16777216\n')
      lock.release()
      await lock.held
      // The route's shrink sentence, with the data-loss explanation — not the
      // job's own shorter one (both say "would SHRINK it"; only one says why).
      await refusedJob(id, /Anything written past the new end/)
    })

    it('the backing owner becomes unknown while the job waits — the request\'s backing-ownership-unknown sentence', async () => {
      await serveAnas({ fileLun: SERVED_IMAGE })
      letItRun()
      const mounts = mountReadsFollow(mockOf())
      const { lock, id } = await queuedUpdate(1, { size: 4294967296 })
      // `zfs list` starts failing: the file backing's dataset — and whether PVE
      // owns it — is unknown, which the door would refuse and the job must too.
      mounts.table = { stdout: '', exitCode: 1 }
      lock.release()
      await lock.held
      await refusedJob(id, /could not read the ZFS mountpoint table/)
    })

    it('an unsafe initiator ACL name appears while the job waits — the request\'s acl-name-unsafe sentence, no targetcli', async () => {
      await serveAnas({ fileLun: SERVED_IMAGE })
      resolveImageOnTank(mockOf())
      letItRun()
      const { lock, id } = await queuedUpdate(1, { size: 4294967296 })
      // A hand-made ACL whose name targetcli would re-read as a keyword argument.
      await mkdir(join(dir, 'target', 'iscsi', ANAS_IQN, 'tpgt_1', 'acls', 'iqn.2003-01.org.evil=name'), { recursive: true })
      lock.release()
      await lock.held
      await refusedJob(id, /not an iSCSI name ANAS can/)
    })

    it('the backing resolves onto foreign storage while the job waits — the request\'s foreign-backing sentence', async () => {
      const savedPresent = process.env.ANAS_ISCSI_BACKING_PRESENT
      process.env.ANAS_ISCSI_BACKING_PRESENT = SERVED_IMAGE
      try {
        await serveAnas({ fileLun: SERVED_IMAGE })
        const mock = mockOf()
        resolveImageOnTank(mock)
        letItRun()
        const mounts = mountReadsFollow(mock)
        const { lock, id } = await queuedUpdate(1, { size: 4294967296 })
        // The dataset's mount goes (a readable table without tank) AND the AHR
        // topology read starts failing: the image resolves onto no storage ANAS
        // can name — the door's `foreign-backing` case, arriving mid-job.
        mounts.table = { stdout: TANKLESS_TABLE, exitCode: 0 }
        mounts.mdstatFails = true
        lock.release()
        await lock.held
        await refusedJob(id, /which is not storage ANAS manages/)
      }
      finally {
        if (savedPresent === undefined)
          delete process.env.ANAS_ISCSI_BACKING_PRESENT
        else
          process.env.ANAS_ISCSI_BACKING_PRESENT = savedPresent
      }
    })

    it('an initiator logs in while a FILE resize waits — the request\'s session sentence, not a second one', async () => {
      await serveAnas({ fileLun: SERVED_IMAGE })
      letItRun()
      const { lock, id } = await queuedUpdate(1, { size: 4294967296 })
      await writeFile(join(aclDir(), 'info'), SESSION_ON)
      lock.release()
      await lock.held
      // The door's sentence (the recreate reason); the job used to answer its own
      // "an initiator logged in after the request was accepted" wording instead.
      await refusedJob(id, /recreating its backstore/)
    })

    it('an initiator logs in while a write-cache change waits — the request\'s session sentence', async () => {
      await serveAnas()
      letItRun()
      const { lock, id } = await queuedUpdate(0, { writeBack: false })
      await writeFile(join(aclDir(), 'info'), SESSION_ON)
      lock.release()
      await lock.held
      await refusedJob(id, /ANAS refuses to change the write cache under a live session/)
    })

    it('the session state becomes unreadable while the job waits — refused fail closed with the request\'s sentence', async () => {
      await serveAnas()
      letItRun()
      const { lock, id } = await queuedUpdate(0, { writeBack: false })
      // Neither a session nor "no session": an `info` read the parser cannot
      // vouch for is unknown, and a change to the live backstore is refused.
      await writeFile(join(aclDir(), 'info'), 'Session state unavailable\n')
      lock.release()
      await lock.held
      await refusedJob(id, /configfs 'info' was unreadable/)
    })

    it('a FILE resize replays the attributes of the LUN the job re-read — one set while it waited is carried', async () => {
      // A REAL image file under a directory the mount table serves as a
      // dataset: the fileio resize truncates the file, so it cannot be the
      // workstation's idea of /tank.
      const mount = join(dir, 'images')
      await mkdir(mount, { recursive: true })
      const image = join(mount, 'imgdisk.raw')
      // The size the saved record has (1 GiB, sparse): a 0-byte file is the
      // restore service's placeholder, which every mutation refuses (iscsi.8).
      await writeFile(image, '')
      await truncate(image, 1073741824)
      await serveAnas({ fileLun: image })
      const mock = mockOf()
      const tree = JSON.parse(readFileSync(join(__dirname, '../../fixtures/mounts/findmnt-full.json'), 'utf8')) as
        { filesystems: Record<string, unknown>[] }
      tree.filesystems.push({ target: '/tank', source: 'tank', fstype: 'zfs' })
      tree.filesystems.push({ target: mount, source: 'tank/images', fstype: 'zfs' })
      mock.prependFixture({ command: '/usr/bin/findmnt', args: ['--json'], result: { stdout: JSON.stringify(tree), stderr: '', exitCode: 0 } })
      mock.prependFixture({ command: ZFS, args: ['list', '-H', '-o', 'name,mountpoint'], result: { stdout: `tank\t/tank\ntank/images\t${mount}\n`, stderr: '', exitCode: 0 } })
      letItRun()
      const { lock, id } = await queuedUpdate(1, { size: 4294967296 })
      // emulate_tpu goes OFF while the job waits: the recreate replays the
      // attributes the job READS, never the request-time ones (GT-18 — what is
      // not replayed is silently lost).
      await writeFile(join(dir, 'target', 'core', 'fileio_1', 'imgdisk', 'attrib', 'emulate_tpu'), '0\n')
      lock.release()
      await lock.held
      const job = await waitForJob(id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      const replays = mockOf().calls.filter(c => c.command === TARGETCLI && c.args.includes('emulate_tpu=0'))
      assert.ok(replays.length > 0, JSON.stringify(mockOf().calls.map(c => [c.command, c.args])))
    })

    it('an initiator logs in while a PURE ZVOL GROW waits — the job runs it (GT-28, allowed end to end)', async () => {
      await serveAnas()
      letItRun()
      const { lock, id } = await queuedUpdate(0, { size: 4294967296 })
      await writeFile(join(aclDir(), 'info'), SESSION_ON)
      lock.release()
      await lock.held
      const job = await waitForJob(id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      assert.ok(
        mockOf().calls.some(c => c.command === ZFS && c.args.join(' ').includes('volsize=4294967296')),
        JSON.stringify(mockOf().calls.map(c => [c.command, c.args])),
      )
    })
  })

  // --- own.4f: the update door's gate list, and the order it asks ----------

  describe('lunUpdateSpec — one list, and the order the door asks it in', () => {
    /** The same paths the server builds from this test's env (see server.ts). */
    function iscsiPaths(): IscsiPaths {
      const deviceStat = deviceStatSeamFromEnv(process.env.ANAS_ISCSI_DEVICE_STAT)
      return {
        configfsRoot: process.env.ANAS_ISCSI_CONFIGFS,
        blockRoot: process.env.ANAS_ISCSI_SYS_BLOCK,
        saveconfigPath: process.env.ANAS_ISCSI_SAVECONFIG,
        pveStorageCfg: process.env.ANAS_STORAGE_CFG,
        initiatorNamePath: process.env.ANAS_ISCSI_INITIATOR_NAME,
        ...(deviceStat ? { deviceStat } : {}),
      }
    }

    /** The state the door itself would read — a seed a test can bend before the run. */
    async function seeded(index: number) {
      const paths = iscsiPaths()
      const state = await readIscsiState(mockOf(), paths)
      const target = state.targets.find(t => t.iqn === ANAS_IQN)!
      return { paths, state, target, lun: target.luns.find(l => l.index === index)! }
    }

    type Seeded = Awaited<ReturnType<typeof seeded>>

    /** 8 GiB — a grow on the 2 GiB fixture volume. */
    const GROW = { size: 8 * 1024 ** 3 }

    /**
     * Run the spec's OWN list over a state a test has bent — the route door's
     * run, gates in order, the FIRST refusal the answer. A bend changes the LUN
     * (or the target, or the live tree) the way a hand edit would between the
     * request and the queued job.
     */
    async function refusalFor(bend: (s: Seeded) => void, req: { size?: number, writeBack?: boolean } = GROW, index = 0) {
      const s = await seeded(index)
      bend(s)
      const spec = lunUpdateSpec({ executor: mockOf(), paths: s.paths }, ANAS_IQN, index, req, { seed: s.state, locks: async () => [] })
      const pre = await guardCheck(spec)
      return 'refusal' in pre ? pre.refusal : null
    }

    /** The reason code a test keys on; a 404 has none. */
    const code = (r: { code?: string, reason?: string } | null) => r?.reason ?? r?.code

    it('the list is the door\'s order, every gate once — and the size gates only when a size is asked', async () => {
      await serveAnas()
      const s = await seeded(0)
      const spec = lunUpdateSpec({ executor: mockOf(), paths: s.paths }, ANAS_IQN, 0, GROW, { seed: s.state, locks: async () => [] })
      // The array order IS the order the guard runs at both doors; the gate's
      // own name is what the spec declares it as.
      assert.deepEqual(spec.gates.map(g => g.name), [
        'saveableGate',
        'foreignGate',
        'exists',
        'sizeKnown',
        'notShrink',
        'safeNames',
        'managedBacking',
        'served',
        'sessions',
      ])
      // A write-cache change asks no size question at all.
      const cache = lunUpdateSpec({ executor: mockOf(), paths: s.paths }, ANAS_IQN, 0, { writeBack: false }, { seed: s.state, locks: async () => [] })
      assert.deepEqual(cache.gates.map(g => g.name), ['saveableGate', 'foreignGate', 'exists', 'sessions'])
    })

    /** One fact a test can plant, and the gate that owns it (its reason). */
    const trips: Record<string, { want: string, bend: (s: Seeded) => void }> = {
      saveable: {
        want: 'lio-not-installed',
        bend: (s) => {
          s.state.ctx.live.present = false
          s.state.ctx.persisted = null
        },
      },
      foreign: {
        want: 'foreign-target',
        bend: (s) => {
          s.target.ownership = 'foreign'
          s.target.ownershipDetail = 'a hand-built target'
        },
      },
      exists: {
        want: 'NOT_FOUND',
        bend: (s) => {
          s.target.luns.length = 0
        },
      },
      managed: {
        want: 'foreign-backing',
        bend: (s) => {
          s.lun.kind = 'foreign'
        },
      },
      served: {
        want: 'served-device-mismatch',
        bend: (s) => {
          s.state.ctx.live.backstores[0]!.devMinor = 32
        },
      },
      sessions: {
        want: 'session-open',
        bend: (s) => {
          s.lun.connectedInitiators.push(INITIATOR)
        },
      },
    }

    // The adjacent pairs where BOTH facts can hold at once. Each case proves
    // the later gate refuses on its own, and that with both planted the earlier
    // gate is the one that answers. The (served, sessions) pair needs a request
    // that is not a pure zvol grow — a live session is the one thing a pure
    // grow may ride over (GT-28) — so it carries a writeBack beside the size.
    const pairs: { earlier: string, later: string, req?: { size?: number, writeBack?: boolean } }[] = [
      { earlier: 'saveable', later: 'foreign' },
      { earlier: 'foreign', later: 'exists' },
      { earlier: 'managed', later: 'served' },
      { earlier: 'served', later: 'sessions', req: { size: GROW.size, writeBack: false } },
    ]
    for (const { earlier, later, req } of pairs) {
      it(`a LUN tripping ${earlier} and ${later} is refused by ${earlier} — the earlier gate answers`, async () => {
        await serveAnas()
        const a = trips[earlier]
        const b = trips[later]
        assert.equal(code(await refusalFor(a.bend, req)), a.want, `${earlier} alone`)
        assert.equal(code(await refusalFor(b.bend, req)), b.want, `${later} alone`)
        const both = (s: Seeded) => {
          a.bend(s)
          b.bend(s)
        }
        assert.equal(code(await refusalFor(both, req)), a.want, `${earlier} first`)
      })
    }

    /**
     * The adjacent pairs that CANNOT both be true of one LUN, and why — the
     * list keeps them so both doors ask the same questions, but no LUN can
     * exercise the pair as a pair:
     *
     *  - exists / sizeKnown — no LUN at the index leaves no size to read;
     *  - sizeKnown / notShrink — a null size has nothing to compare;
     *  - safeNames / managedBacking — one is a FILE LUN's question, the other a
     *    FOREIGN one's (mutually exclusive kinds).
     *
     * `backingOwnershipUnknown` is no gate of its own: the target-wide arm of
     * `foreignGate` (`handsOffRefusal`) refuses it, in this spec and the delete
     * door's, so the ownership-unknown sentence always comes from there.
     */
    it('the pairs no single LUN can trip are named — and the shadowing fact still refuses', async () => {
      await serveAnas({ fileLun: SERVED_IMAGE })
      // Resolve the image LUN onto tank FIRST: only a `file` kind is a
      // recreate, and only a recreate asks the path/ACL-name question.
      resolveImageOnTank(mockOf())
      const noSize = (s: Seeded) => {
        s.lun.size = null
      }
      const bigger = (s: Seeded) => {
        s.lun.size = 16 * 1024 ** 3
      }
      assert.equal(code(await refusalFor(noSize)), 'size-unknown')
      assert.equal(code(await refusalFor(bigger)), 'shrink')
      assert.equal(
        code(await refusalFor((s) => {
          s.target.acls.push({ ...s.target.acls[0]!, initiatorIqn: 'iqn.2003-01.org.evil=name' })
        }, GROW, 1)),
        'acl-name-unsafe',
        'a file LUN\'s unsafe ACL name refuses',
      )
      assert.equal(
        code(await refusalFor((s) => {
          s.lun.kind = 'foreign'
        }, GROW, 1)),
        'foreign-backing',
      )
      // The owner-unknown fact, with a shrink asked beside it: the sentence is
      // the ownership one — asked at foreignGate, which is why ownerKnown can
      // never be the first refusal.
      const owned = await refusalFor((s) => {
        s.lun.backingOwnershipUnknown = true
        s.lun.size = 16 * 1024 ** 3
      })
      assert.equal(code(owned), 'backing-ownership-unknown')
      assert.doesNotMatch(owned!.message, /SHRINK/)
    })
  })

  // --- LUN delete ----------------------------------------------------------

  describe('DELETE /v1/iscsi/targets/:iqn/luns/:n', () => {
    it('refuses a delete under a LIVE session, with NO bypass (GT-42)', async () => {
      await serveAnas({ session: true })
      const res = await call('DELETE', `${targetUrl()}/luns/0`)
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'session-open')
      assert.ok(!res.headers['x-anas-confirm-code'])
      // The refusal explains that LIO itself would NOT have refused.
      assert.match(res.body.error!.message, /LIO would delete it anyway/)
    })

    // U1 (#47): the confirmation protects "delete this LUN" — EVERY delete is
    // gated, not just the one that also destroys the backing.
    it('confirm-gates EVERY delete — even with the backing kept, nothing runs yet', async () => {
      await serveAnas()
      const res = await call('DELETE', `${targetUrl()}/luns/0`)
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.code, 'CONFIRMATION_REQUIRED')
      assert.ok(res.headers['x-anas-confirm-code'])
      // The warnings describe BOTH outcomes: the flag is chosen on the resend,
      // so the challenge has to disclose what each choice does.
      assert.ok(res.body.error!.warnings!.some(w => /9bc6e907-6015-4267-be4f-5a0617cb3d71/.test(w)), JSON.stringify(res.body.error!.warnings))
      assert.ok(res.body.error!.warnings!.some(w => /kept/.test(w) && /tank\/vol1/.test(w)), JSON.stringify(res.body.error!.warnings))
      assert.ok(res.body.error!.warnings!.some(w => /If the backing is destroyed/.test(w)), JSON.stringify(res.body.error!.warnings))
      // No job submitted, and no targetcli reached the executor.
      assert.ok(!res.body.job)
      assert.equal(mockOf().calls.filter(c => c.command === TARGETCLI).length, 0, JSON.stringify(mockOf().calls))
    })

    it('goes through with the code and keeps the backing', async () => {
      await serveAnas()
      mockOf().addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      const first = await call('DELETE', `${targetUrl()}/luns/0`)
      const code = first.headers['x-anas-confirm-code'] as string
      // No ?destroyBacking on the resend: the code minted for {target, lun}
      // must verify WITHOUT the flag being part of anything.
      const second = await call('DELETE', `${targetUrl()}/luns/0`, undefined, { 'x-anas-confirm': code })
      assert.equal(second.statusCode, 202)
      const job = await waitForJob(second.body.job!.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      assert.equal((job.result as { backingDestroyed?: string | null }).backingDestroyed, null)
      assert.ok(!mockOf().calls.some(c => c.command === ZFS && c.args[0] !== 'list'), 'no zfs destroy when the backing is kept')
    })

    // cr.40 (M3): destroyBacking is BOUND — the confirm window re-challenges
    // when the box is ticked (cr.44 confirmBind), so a code minted for the
    // plain delete no longer verifies the destroying one.
    it('a code minted WITHOUT destroyBacking does not verify ?destroyBacking=true — 409 CONFIRM_SCOPE_CHANGED naming it; the re-challenged code destroys', async () => {
      await serveAnas()
      mockOf().addFixture({ command: ZFS, args: zfsSnapshotListArgs('tank/vol1'), result: { stdout: snapshotListJson('tank/vol1', []), stderr: '', exitCode: 0 } })
      mockOf().addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      mockOf().addFixture({ command: ZFS, result: { stdout: '', stderr: '', exitCode: 0 } })
      const first = await call('DELETE', `${targetUrl()}/luns/0`)
      const code = first.headers['x-anas-confirm-code'] as string
      const scoped = await call('DELETE', `${targetUrl()}/luns/0?destroyBacking=true`, undefined, { 'x-anas-confirm': code })
      assert.equal(scoped.statusCode, 409)
      assert.equal(scoped.body.error!.code, 'CONFIRM_SCOPE_CHANGED')
      assert.equal(scoped.body.error!.message, 'You confirmed with destroyBacking off; this request has destroyBacking on — confirm again')
      // The re-challenge says what THIS request destroys.
      assert.ok(scoped.body.error!.warnings!.some(w => /The volume tank\/vol1 WILL be destroyed/.test(w)), JSON.stringify(scoped.body.error!.warnings))
      assert.ok(!mockOf().calls.some(c => c.command === TARGETCLI), 'nothing ran')
      const second = await call('DELETE', `${targetUrl()}/luns/0?destroyBacking=true`, undefined, { 'x-anas-confirm': scoped.headers['x-anas-confirm-code'] as string })
      assert.equal(second.statusCode, 202, JSON.stringify(second.body))
      const job = await waitForJob(second.body.job!.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      assert.equal((job.result as { backingDestroyed?: string | null }).backingDestroyed, 'tank/vol1')
      assert.ok(mockOf().calls.some(c => c.command === ZFS && c.args[0] === 'destroy' && c.args.at(-1) === 'tank/vol1'), JSON.stringify(mockOf().calls))
    })

    // M5: the job runs a PLAIN `zfs destroy` (no `-r`), which refuses a volume
    // that still has snapshots — and it refuses AFTER the LUN is unmapped and
    // its backstore deleted, before `saveconfig`: config drift with an opaque
    // error attached. The snapshots are checked at the door instead.
    it('refuses ?destroyBacking=true on a zvol that has snapshots, NAMING them, before the confirm gate', async () => {
      await serveAnas()
      const mock = mockOf()
      mock.addFixture({
        command: ZFS,
        args: zfsSnapshotListArgs('tank/vol1'),
        result: { stdout: snapshotListJson('tank/vol1', ['daily-2026-09-01', 'daily-2026-09-02']), stderr: '', exitCode: 0 },
      })
      mock.addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      const res = await call('DELETE', `${targetUrl()}/luns/0?destroyBacking=true`)
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'zvol-has-snapshots')
      assert.match(res.body.error!.message, /tank\/vol1@daily-2026-09-01/)
      assert.match(res.body.error!.message, /tank\/vol1@daily-2026-09-02/)
      assert.match(res.body.error!.message, /Datasets screen/)
      // Not a confirm challenge, and not a job: nothing may be unmapped for a
      // destroy that cannot finish.
      assert.notEqual(res.body.error!.code, 'CONFIRMATION_REQUIRED')
      assert.ok(!res.headers['x-anas-confirm-code'], 'there is no way to confirm past this')
      assert.ok(!res.body.job)
      assert.equal(mock.calls.filter(c => c.command === TARGETCLI).length, 0, JSON.stringify(mock.calls))
      assert.ok(!mock.calls.some(c => c.command === ZFS && c.args[0] === 'destroy'), JSON.stringify(mock.calls))
    })

    it('the confirm warning promises the VOLUME only — never "every snapshot under it"', async () => {
      await serveAnas()
      const res = await call('DELETE', `${targetUrl()}/luns/0`)
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.code, 'CONFIRMATION_REQUIRED')
      const warnings = res.body.error!.warnings!
      assert.ok(
        !warnings.some(w => /every snapshot under it will be destroyed/.test(w)),
        `the job runs a plain zfs destroy — the warning must not promise a recursive one: ${JSON.stringify(warnings)}`,
      )
      assert.ok(
        warnings.some(w => /snapshots are NOT destroyed with it/.test(w)),
        JSON.stringify(warnings),
      )
    })

    it('a snapshot-free zvol still destroys — the pre-check is a gate, not a wall', async () => {
      await serveAnas()
      const mock = mockOf()
      mock.addFixture({ command: ZFS, args: zfsSnapshotListArgs('tank/vol1'), result: { stdout: snapshotListJson('tank/vol1', []), stderr: '', exitCode: 0 } })
      mock.addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      mock.addFixture({ command: ZFS, result: { stdout: '', stderr: '', exitCode: 0 } })
      const first = await call('DELETE', `${targetUrl()}/luns/0?destroyBacking=true`)
      assert.equal(first.body.error!.code, 'CONFIRMATION_REQUIRED')
      const code = first.headers['x-anas-confirm-code'] as string
      const second = await call('DELETE', `${targetUrl()}/luns/0?destroyBacking=true`, undefined, { 'x-anas-confirm': code })
      assert.equal(second.statusCode, 202)
      const job = await waitForJob(second.body.job!.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      // Still a PLAIN destroy: the fix is a pre-check, NOT a silent `-r`.
      const destroy = mock.calls.find(c => c.command === ZFS && c.args[0] === 'destroy')
      assert.deepEqual(destroy?.args, ['destroy', '--', 'tank/vol1'])
    })

    it('a wrong code 409s again — a fresh challenge, and nothing has run', async () => {
      await serveAnas()
      const first = await call('DELETE', `${targetUrl()}/luns/0`)
      assert.equal(first.statusCode, 409)
      const second = await call('DELETE', `${targetUrl()}/luns/0`, undefined, { 'x-anas-confirm': 'not-a-code' })
      assert.equal(second.statusCode, 409)
      assert.equal(second.body.error!.code, 'CONFIRMATION_REQUIRED')
      assert.ok(second.headers['x-anas-confirm-code'])
      assert.notEqual(second.headers['x-anas-confirm-code'], 'not-a-code')
      assert.ok(!second.body.job)
      assert.equal(mockOf().calls.filter(c => c.command === TARGETCLI).length, 0, JSON.stringify(mockOf().calls))
    })
  })

  // --- the iscsi.6 seam ----------------------------------------------------

  // --- the repair door (story iscsi.5) -------------------------------------

  // --- ident.2 (audit #8 #9): the served device and the serial are the identity ---

  describe('ident.2 — LUN verbs act only on the device and the LUN they were accepted for', () => {
    const vmdisk = () => join(dir, 'target', 'core', 'iblock_0', 'vmdisk1')
    const NEW_SERIAL = 'T10 VPD Unit Serial Number: 11111111-2222-3333-4444-555555555555\n'

    /** Park the iSCSI mutex so a submitted job waits exactly where it re-reads. */
    async function parkLock(): Promise<{ release: () => void, held: Promise<void> }> {
      let release!: () => void
      let locked!: () => void
      const isLocked = new Promise<void>((r) => {
        locked = r
      })
      const held = withIscsiLock(() => new Promise<void>((r) => {
        release = r
        locked()
      }))
      await isLocked
      return { release, held }
    }

    const argv = () => mockOf().calls.map(c => `${c.command} ${c.args.join(' ')}`)

    it('a grow is refused when the path names a different device than the LUN serves (rename + re-create)', async () => {
      process.env.ANAS_ISCSI_DEVICE_STAT = `${SERVED_ZVOL}=230:32`
      await serveAnas()
      const res = await call('PUT', `${targetUrl()}/luns/0`, { size: 4294967296 })
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'served-device-mismatch')
      assert.match(res.body.error!.message, /LUN serves a different device than its path names/)
      assert.match(res.body.error!.message, /serves device 230:16 \(zd16\), but \/dev\/zvol\/tank\/vol1 is device 230:32/)
      assert.equal(argv().some(a => a.includes('volsize=')), false)
    })

    it('a grow is refused when the path no longer resolves at all', async () => {
      process.env.ANAS_ISCSI_DEVICE_STAT = '/elsewhere=1:1'
      await serveAnas()
      const res = await call('PUT', `${targetUrl()}/luns/0`, { size: 4294967296 })
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'served-device-mismatch')
      assert.match(res.body.error!.message, /no longer resolves/)
    })

    it('"Also destroy" on an image that no longer resolves names the way out; a grow of the same LUN does not borrow it', async () => {
      // Only the zvol is listed, so the image's path gets the real stat: nothing there.
      process.env.ANAS_ISCSI_DEVICE_STAT = `${SERVED_ZVOL}=230:16`
      const savedPresent = process.env.ANAS_ISCSI_BACKING_PRESENT
      process.env.ANAS_ISCSI_BACKING_PRESENT = SERVED_IMAGE
      try {
        await serveAnas({ fileLun: SERVED_IMAGE })
        resolveImageOnTank(mockOf())
        const wayOut = ' Delete the LUN without "Also destroy" to drop it; that leaves whatever is at that path untouched.'
        const res = await call('DELETE', `${targetUrl()}/luns/1?destroyBacking=true`)
        assert.equal(res.statusCode, 409, JSON.stringify(res.body))
        assert.equal(res.body.error!.reason, 'served-device-unknown')
        assert.match(res.body.error!.message, /no longer resolves/)
        assert.ok(res.body.error!.message.endsWith(wayOut), res.body.error!.message)
        assert.equal(res.headers['x-anas-confirm-code'], undefined)
        const grow = await call('PUT', `${targetUrl()}/luns/1`, { size: 8589934592 })
        assert.equal(grow.body.error!.reason, 'served-device-unknown')
        assert.ok(!grow.body.error!.message.includes('Also destroy'), grow.body.error!.message)
      }
      finally {
        if (savedPresent === undefined)
          delete process.env.ANAS_ISCSI_BACKING_PRESENT
        else
          process.env.ANAS_ISCSI_BACKING_PRESENT = savedPresent
      }
    })

    it('a write-cache change alone does not need the backing — it is not refused on a mismatch', async () => {
      process.env.ANAS_ISCSI_DEVICE_STAT = `${SERVED_ZVOL}=230:32`
      await serveAnas()
      const res = await call('PUT', `${targetUrl()}/luns/0`, { writeBack: false })
      assert.equal(res.statusCode, 202, JSON.stringify(res.body))
    })

    it('delete with destroyBacking is refused on a mismatch — no code, before the confirm gate', async () => {
      process.env.ANAS_ISCSI_DEVICE_STAT = `${SERVED_ZVOL}=230:32`
      await serveAnas()
      const res = await call('DELETE', `${targetUrl()}/luns/0?destroyBacking=true`)
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'served-device-mismatch')
      assert.equal(res.headers['x-anas-confirm-code'], undefined)
      // A plain delete only unmaps — the right way to drop that LUN — so it
      // still reaches its confirm.
      const plain = await call('DELETE', `${targetUrl()}/luns/0`)
      assert.equal(plain.statusCode, 409)
      assert.equal(plain.body.error!.code, 'CONFIRMATION_REQUIRED')
    })

    it('the delete code binds serial + backstore: a LUN re-created at the index inside the TTL gets a NEW challenge', async () => {
      await serveAnas()
      const first = await call('DELETE', `${targetUrl()}/luns/0`)
      const code = String(first.headers['x-anas-confirm-code'])
      await writeFile(join(vmdisk(), 'wwn', 'vpd_unit_serial'), NEW_SERIAL)
      const res = await call('DELETE', `${targetUrl()}/luns/0`, undefined, { 'x-anas-confirm': code })
      assert.equal(res.statusCode, 409)
      // cr.40: the guard names it — a different LUN under the confirmed address.
      assert.equal(res.body.error!.code, 'IDENTITY_MISMATCH')
      assert.match(res.body.error!.message, /serial 9bc6e907-6015-4267-be4f-5a0617cb3d71.*at the confirmation, serial 11111111-2222-3333-4444-555555555555/)
      assert.ok(res.headers['x-anas-confirm-code'])
      assert.notEqual(res.headers['x-anas-confirm-code'], code)
      assert.equal(argv().some(a => a.startsWith(TARGETCLI)), false)
    })

    it('a queued delete whose index now holds a different LUN fails — nothing unmapped', async () => {
      await serveAnas()
      mockOf().addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      const code = String((await call('DELETE', `${targetUrl()}/luns/0`)).headers['x-anas-confirm-code'])
      const lock = await parkLock()
      const res = await call('DELETE', `${targetUrl()}/luns/0`, undefined, { 'x-anas-confirm': code })
      assert.equal(res.statusCode, 202, JSON.stringify(res.body))
      await writeFile(join(vmdisk(), 'wwn', 'vpd_unit_serial'), NEW_SERIAL)
      lock.release()
      await lock.held
      const job = await waitForJob(res.body.job!.id)
      assert.equal(job.status, 'failed')
      assert.equal(job.error!.code, 'IDENTITY_MISMATCH')
      assert.match(job.error!.message, /^LUN 0 of '.+' is not the one that was confirmed/)
      assert.equal(argv().some(a => a.startsWith(TARGETCLI)), false)
    })

    it('a queued destroyBacking whose served device changed fails — no zfs destroy', async () => {
      await serveAnas()
      mockOf().addFixture({ command: ZFS, args: zfsSnapshotListArgs('tank/vol1'), result: { stdout: snapshotListJson('tank/vol1', []), stderr: '', exitCode: 0 } })
      mockOf().addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      // cr.40: the code is minted for the destroying request (destroyBacking is bound).
      const code = String((await call('DELETE', `${targetUrl()}/luns/0?destroyBacking=true`)).headers['x-anas-confirm-code'])
      const lock = await parkLock()
      const res = await call('DELETE', `${targetUrl()}/luns/0?destroyBacking=true`, undefined, { 'x-anas-confirm': code })
      assert.equal(res.statusCode, 202, JSON.stringify(res.body))
      await writeFile(join(vmdisk(), 'info'), 'Status: ACTIVATED  Max Queue Depth: 128  SectorSize: 512  HwMaxSectors: 32768\n        iBlock device: zd32  UDEV PATH: /dev/zvol/tank/vol1  readonly: 0\n        Major: 230 Minor: 32  CLAIMED: IBLOCK\n')
      lock.release()
      await lock.held
      const job = await waitForJob(res.body.job!.id)
      assert.equal(job.status, 'failed')
      // cr.40: the served device is the bound scope of a destroying delete.
      assert.equal(job.error!.code, 'STATE_CHANGED')
      assert.match(job.error!.message, /was: block:230:16; now: unreadable\)/)
      assert.equal(argv().some(a => a.startsWith(`${ZFS} destroy`)), false)
      assert.equal(argv().some(a => a.startsWith(TARGETCLI)), false)
    })

    it('a queued grow re-reads the served size: one that would now SHRINK fails with the route\'s shrink refusal — no zfs set', async () => {
      await serveAnas()
      mockOf().addFixture({ command: ZFS, result: { stdout: '', stderr: '', exitCode: 0 } })
      const lock = await parkLock()
      const res = await call('PUT', `${targetUrl()}/luns/0`, { size: 4294967296 })
      assert.equal(res.statusCode, 202, JSON.stringify(res.body))
      // The volume grew to 8 GiB while the job waited; 4 GiB is a shrink now.
      await writeFile(join(dir, 'block', 'zd16', 'size'), '16777216\n')
      lock.release()
      await lock.held
      const job = await waitForJob(res.body.job!.id)
      assert.equal(job.status, 'failed')
      // own.4 (f): the job's reason and sentence are the route's — the data-loss
      // explanation the job-time check used to leave out.
      assert.equal(job.error!.code, 'CONFLICT')
      assert.match(job.error!.message, /^LUN 0 is 8589934592 bytes; 4294967296 bytes would SHRINK it\. Anything written past the new end/)
      assert.equal(argv().some(a => a.includes('volsize=')), false)
    })

    it('repair blocks a hole whose path names a device another backstore already serves', async () => {
      const savedPresent = process.env.ANAS_ISCSI_BACKING_PRESENT
      process.env.ANAS_ISCSI_BACKING_PRESENT = '/dev/zvol/tank/gone'
      process.env.ANAS_ISCSI_DEVICE_STAT = `${SERVED_ZVOL}=230:16;/dev/zvol/tank/gone=230:16`
      try {
        await serveAnas({ hole: true })
        const res = await call('POST', '/v1/iscsi/health/repair')
        assert.equal(res.statusCode, 409)
        assert.equal(res.body.error!.reason, 'served-device-mismatch')
        assert.match(res.body.error!.message, /already serves as backstore 'vmdisk1'/)
        assert.ok(!res.headers['x-anas-confirm-code'])
      }
      finally {
        if (savedPresent === undefined)
          delete process.env.ANAS_ISCSI_BACKING_PRESENT
        else
          process.env.ANAS_ISCSI_BACKING_PRESENT = savedPresent
      }
    })
  })

  describe('POST /v1/iscsi/health/repair — the way OUT of a degraded restore', () => {
    it('is the one mutation NOT blocked by the degraded gate', async () => {
      // Every other verb answers `degraded-restore` here. This one has to get
      // past that, or the node is stuck: the gate exists because a save over an
      // incomplete restore is permanent, and repair is what makes it complete.
      // cr3 (ISCSI-L7): the hole's backing is a zvol on ANAS storage, reported
      // present. It used to be a file in the test's temp directory — storage
      // ANAS does not manage, which since the L7 ruling makes the target
      // foreign and its hole never Repair's (the next test).
      const savedPresent = process.env.ANAS_ISCSI_BACKING_PRESENT
      process.env.ANAS_ISCSI_BACKING_PRESENT = HOLE_PATH
      // The device the path names, so the verdict reaches `ready`: a block hole
      // whose stat fails is `backing-unreadable`, never repairable.
      process.env.ANAS_ISCSI_DEVICE_STAT = `${SERVED_ZVOL}=230:16;${HOLE_PATH}=230:32`
      try {
        await serveAnas({ hole: true })
        const res = await call('POST', '/v1/iscsi/health/repair')
        assert.equal(res.statusCode, 202, JSON.stringify(res.body))
        assert.ok(res.body.job)
      }
      finally {
        if (savedPresent === undefined)
          delete process.env.ANAS_ISCSI_BACKING_PRESENT
        else
          process.env.ANAS_ISCSI_BACKING_PRESENT = savedPresent
      }
    })

    it('cr3 ISCSI-L7: a hole in a FOREIGN target is never repaired — the 409 names it and the hand restore', async () => {
      // The hole's backing is a present file on storage ANAS does not manage,
      // so the target is foreign (a positive verdict). RED before: 202, and
      // the job recreated the LUN on the hands-off target.
      await serveAnas({ hole: true, holeDev: join(dir, 'backing-present.img') })
      await writeFile(join(dir, 'backing-present.img'), 'x')
      const res = await call('POST', '/v1/iscsi/health/repair')
      assert.equal(res.statusCode, 409, JSON.stringify(res.body))
      assert.equal(res.body.error!.reason, 'foreign-holes-only')
      assert.match(res.body.error!.message, /LUN 1 of .+ \(backstore 'ghost'/)
      assert.match(res.body.error!.message, /ANAS never writes to a target it does not own/)
      assert.match(res.body.error!.message, /systemctl restart rtslib-fb-targetctl' in a maintenance window/)
      assert.match(res.body.error!.message, /stays degraded/)
      assert.equal(mockOf().calls.filter(c => c.command === TARGETCLI).length, 0)
      // Every other change names the foreign target as the reason — never
      // "use Repair", which would only send the operator round again.
      const other = await call('POST', '/v1/iscsi/targets', { name: 'other', portals: [{ address: '192.168.200.50' }], acls: [{ initiatorIqn: INITIATOR }] })
      assert.equal(other.statusCode, 409)
      assert.match(other.body.error!.message, /missing from a target ANAS does not manage/)
      assert.doesNotMatch(other.body.error!.message, /use Repair/)
    })

    it('refuses with a 409 NAMING the paths while the backing is still absent', async () => {
      await serveAnas({ hole: true })
      const res = await call('POST', '/v1/iscsi/health/repair')
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'backing-absent')
      assert.match(res.body.error!.message, /ghost/)
      assert.match(res.body.error!.message, /\/dev\/zvol\/tank\/gone/)
      assert.match(res.body.error!.message, /import the pool, restore the image/)
      // Recreating over an absent device is how the hole was made: no bypass.
      assert.ok(!res.headers['x-anas-confirm-code'])
    })

    it('refuses with a 409 when there is no hole at all', async () => {
      await serveAnas()
      const res = await call('POST', '/v1/iscsi/health/repair')
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'nothing-to-repair')
      assert.match(res.body.error!.message, /already matches the saved one/)
    })

    it('refuses like everything else when LIO is not installed', async () => {
      await serve()
      const res = await call('POST', '/v1/iscsi/health/repair')
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error!.reason, 'lio-not-installed')
    })

    it('needs an identity, like every other mutation', async () => {
      await serveAnas({ hole: true })
      const res = await server!.inject({ method: 'POST', url: '/v1/iscsi/health/repair' })
      assert.equal(res.statusCode, 401)
    })

    // --- C10: a hole whose backstore is STILL LIVE is backstore-live --------
    //
    // A saved LUN can find a live backstore of its own name and plugin: the
    // restore recreated the backstore and left the LUN unmapped. `create` would
    // collide with it. The verdict says so, before any targetcli word.

    it('C10: a fileio hole whose backstore is still live is refused as backstore-live — nothing is created', async () => {
      process.env.ANAS_ISCSI_BACKING_PRESENT = HOLE_PATH
      await serve({
        manifest: `${anasManifest()}\n${liveBackstore('ghost', 'fileio', HOLE_PATH)}\n`,
        saveconfigText: saveconfigWithHole('fileio', 'ghost', HOLE_PATH, 268435456),
      })
      const res = await call('POST', '/v1/iscsi/health/repair')
      assert.equal(res.statusCode, 409, JSON.stringify(res.body))
      assert.equal(res.body.error!.reason, 'backstore-live')
      assert.match(res.body.error!.message, /backstore 'ghost' \(fileio, \/dev\/zvol\/tank\/gone\) is still live/)
      assert.equal(mockOf().calls.filter(c => c.command === TARGETCLI).length, 0)
    })

    it('C10: a block hole whose live backstore IS the saved one is mapped back — one luns create, nothing created', async () => {
      process.env.ANAS_ISCSI_BACKING_PRESENT = HOLE_PATH
      // ghost's OWN device, not the other LUN's 230:16: LIO claims a device
      // exclusively, so two backstores cannot hold one.
      process.env.ANAS_ISCSI_DEVICE_STAT = `${SERVED_ZVOL}=230:16;${HOLE_PATH}=230:48`
      await serve({
        manifest: `${anasManifest()}\n${liveBackstore('ghost', 'block', HOLE_PATH, '230:48')}\n`,
        saveconfigText: saveconfigWithHole('block', 'ghost', HOLE_PATH),
      })
      mockOf().addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      const res = await call('POST', '/v1/iscsi/health/repair')
      assert.equal(res.statusCode, 202, JSON.stringify(res.body))
      const job = await waitForJob(res.body.job!.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      assert.deepEqual(mockOf().calls.filter(c => c.command === TARGETCLI).map(c => c.args.join(' ')), [
        `/iscsi/${ANAS_IQN}/tpg1/luns create storage_object=/backstores/block/ghost lun=1`,
        'saveconfig',
      ])
      const result = job.result as { repaired: { serial?: string }[], saved: boolean }
      assert.equal(result.repaired.length, 1)
      assert.equal(result.repaired[0].serial, 'kept')
      assert.equal(result.saved, true)
    })

    it('C10: a fileio hole whose live backstore IS the saved one is mapped back (the file: stat seam)', async () => {
      process.env.ANAS_ISCSI_BACKING_PRESENT = HOLE_PATH
      process.env.ANAS_ISCSI_DEVICE_STAT = `${SERVED_ZVOL}=230:16;${HOLE_PATH}=file:2049:77:268435456`
      await serve({
        manifest: `${anasManifest()}\n${liveBackstore('ghost', 'fileio', HOLE_PATH)}\n`,
        saveconfigText: saveconfigWithHole('fileio', 'ghost', HOLE_PATH, 268435456),
      })
      mockOf().addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      const res = await call('POST', '/v1/iscsi/health/repair')
      assert.equal(res.statusCode, 202, JSON.stringify(res.body))
      const job = await waitForJob(res.body.job!.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      assert.deepEqual(mockOf().calls.filter(c => c.command === TARGETCLI).map(c => c.args.join(' ')), [
        `/iscsi/${ANAS_IQN}/tpg1/luns create storage_object=/backstores/fileio/ghost lun=1`,
        'saveconfig',
      ])
      const result = job.result as { repaired: { serial?: string }[] }
      assert.equal(result.repaired[0].serial, 'kept')
    })

    it('R3: a block hole whose device stat fails is backing-unreadable, never repairable', async () => {
      process.env.ANAS_ISCSI_BACKING_PRESENT = HOLE_PATH
      // The path is not in the seam, so it falls through to a real stat, which
      // fails: the device is not on this node and ANAS cannot name it.
      process.env.ANAS_ISCSI_DEVICE_STAT = `${SERVED_ZVOL}=230:16`
      await serveAnas({ hole: true })
      const res = await call('POST', '/v1/iscsi/health/repair')
      assert.equal(res.statusCode, 409, JSON.stringify(res.body))
      assert.equal(res.body.error!.reason, 'backing-unreadable')
      assert.match(res.body.error!.message, /could not stat \/dev\/zvol\/tank\/gone/)
      assert.equal(mockOf().calls.filter(c => c.command === TARGETCLI).length, 0)
    })

    it('a restore mark that appears between the request and the job is seen and reported by the job', async () => {
      process.env.ANAS_ISCSI_BACKING_PRESENT = HOLE_PATH
      process.env.ANAS_ISCSI_DEVICE_STAT = `${SERVED_ZVOL}=230:16;${HOLE_PATH}=230:32`
      await serveAnas({ hole: true })
      mockOf().addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      const marks = marksFollow(mockOf())
      const lock = await parkRepairLock()
      const res = await call('POST', '/v1/iscsi/health/repair')
      assert.equal(res.statusCode, 202, JSON.stringify(res.body))
      // A whole-image restore starts writing the backing while the job waits.
      marks.set('tank/gone', JSON.stringify({ v: 1, repo: 'pbs-main', snapshot: 'host/x/2026-11-17T10:00:00Z', archive: 'vol.img', started: '2026-11-17T10:00:00.000Z', state: 'writing' }))
      lock.release()
      await lock.held
      const job = await waitForJob(res.body.job!.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      const result = job.result as { repaired: unknown[], stillMissing: unknown[], saved: boolean, stillDegraded?: string }
      assert.equal(result.repaired.length, 0)
      assert.equal(result.saved, false)
      // The job read the mark under the lock and said what held the hole back.
      assert.match(result.stillDegraded ?? '', /held back by a restore mark on the backing/)
      assert.equal(mockOf().calls.some(c => c.command === TARGETCLI), false)
    })

    it('a hole that becomes backstore-live between the request and the job is blocked by the job', async () => {
      process.env.ANAS_ISCSI_BACKING_PRESENT = HOLE_PATH
      process.env.ANAS_ISCSI_DEVICE_STAT = `${SERVED_ZVOL}=230:16;${HOLE_PATH}=230:48`
      await serveAnas({ hole: true })
      mockOf().addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      const lock = await parkRepairLock()
      const res = await call('POST', '/v1/iscsi/health/repair')
      assert.equal(res.statusCode, 202, JSON.stringify(res.body))
      // The restore put the backstore back while the job waited. Its device is
      // the one the OTHER LUN serves, so the old device rung saw nothing.
      await materializeConfigfsManifest(liveBackstore('ghost', 'block', HOLE_PATH, '230:16'), join(dir, 'target'))
      lock.release()
      await lock.held
      const job = await waitForJob(res.body.job!.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      const result = job.result as { repaired: unknown[], stillMissing: unknown[], saved: boolean }
      assert.equal(result.repaired.length, 0)
      assert.equal(result.stillMissing.length, 1)
      assert.equal(result.saved, false)
      assert.equal(mockOf().calls.some(c => c.command === TARGETCLI && c.args.includes('name=ghost')), false)
    })
  })

  describe('GET /v1/iscsi/claims — the cross-feature seam', () => {
    it('answers "is this object held by a LUN?" in one call', async () => {
      await serveAnas()
      const res = await call('GET', '/v1/iscsi/claims')
      assert.equal(res.statusCode, 200)
      const data = res.body.data as IscsiClaimList
      assert.equal(data.installed, true)
      assert.equal(data.claims.length, 1)
      assert.equal(data.claims[0].backingPath, '/dev/zvol/tank/vol1')
      assert.equal(data.claims[0].kind, 'zvol')
      assert.equal(data.claims[0].dataset, 'tank/vol1')
      assert.equal(data.claims[0].targetIqn, ANAS_IQN)
      assert.equal(data.claims[0].lunIndex, 0)
      assert.match(data.claims[0].detail, /held by iSCSI LUN 0 '.+' of target/)
    })

    it('reports live sessions on the claim, which is what gates a rollback', async () => {
      await serveAnas({ session: true })
      const res = await call('GET', '/v1/iscsi/claims')
      const data = res.body.data as IscsiClaimList
      assert.deepEqual(data.claims[0].connectedInitiators, [INITIATOR])
    })

    it('is a 200 with installed:false on a node with no LIO, never a 5xx', async () => {
      await serve()
      const res = await call('GET', '/v1/iscsi/claims')
      assert.equal(res.statusCode, 200)
      const data = res.body.data as IscsiClaimList
      assert.equal(data.installed, false)
      assert.deepEqual(data.claims, [])
    })
  })

  // --- cr3.iscsi (the 2026-11-14 review) -----------------------------------

  describe('cr3 ISCSI-M4 — the "could never log in" check runs on the merged ACL set', () => {
    it('PUT {auth: chap} alone, with an ACL that has no credentials, is refused — it used to lock every initiator out', async () => {
      // RED before: 202 and `authentication=1` set — the check ran only when
      // the PUT carried `acls` (the panel's auth switch sends `{auth}` alone).
      await serveAnas()
      const res = await call('PUT', targetUrl(), { auth: 'chap' })
      assert.equal(res.statusCode, 400, JSON.stringify(res.body))
      assert.match(res.body.error!.message, new RegExp(`Initiator ${INITIATOR.replaceAll('.', '\\.')} would never be able to log in`))
      assert.equal(mockOf().calls.filter(c => c.command === TARGETCLI).length, 0)
    })

    it('PUT {auth: chap} on an ACL that keeps a mutual credential is refused with how to turn mutual off', async () => {
      // RED before: 202 and a silent no-op — the TPG flag was already on, and
      // the mutual secret kept LIO authenticating the target.
      const manifest = anasManifest()
        .replace(/(auth\/userid = )\n/, '$1alice\n')
        .replace(/(auth\/password = )\n/, '$1correcthorseba\n')
        .replace(/(auth\/userid_mutual = )\n/, '$1target1\n')
        .replace(/(auth\/password_mutual = )\n/, '$1batterystaple1\n')
        .replace(/(tpgt_1\/attrib\/authentication = )0/, '$11')
      await serve({ manifest, saveconfigText: anasSaveconfig() })
      const bare = await call('PUT', targetUrl(), { auth: 'chap' })
      assert.equal(bare.statusCode, 400, JSON.stringify(bare.body))
      assert.match(bare.body.error!.message, /would still use mutual CHAP/)
      // Clearing the mutual pair in the same edit is the way through.
      const cleared = await call('PUT', targetUrl(), { auth: 'chap', acls: [{ initiatorIqn: INITIATOR, mutualUserid: null, mutualSecret: null }] })
      assert.equal(cleared.statusCode, 202, JSON.stringify(cleared.body))
    })

    it('a mutual USERID alone (no mutual secret) does not refuse one-way CHAP — GT-32: only the secret turns it on (review)', async () => {
      // RED before: 400 "would still use mutual CHAP".
      const manifest = anasManifest()
        .replace(/(auth\/userid = )\n/, '$1alice\n')
        .replace(/(auth\/password = )\n/, '$1correcthorseba\n')
        .replace(/(auth\/userid_mutual = )\n/, '$1target1\n')
      await serve({ manifest, saveconfigText: anasSaveconfig() })
      const res = await call('PUT', targetUrl(), { auth: 'chap' })
      assert.equal(res.statusCode, 202, JSON.stringify(res.body))
    })

    it('a portal-only edit is not refused over the stored credentials', async () => {
      await serveAnas()
      const res = await call('PUT', targetUrl(), { portals: [{ address: '192.168.200.50', port: 3261 }] })
      assert.notEqual(res.statusCode, 400, JSON.stringify(res.body))
    })
  })

  describe('cr3 ISCSI-M5 — the add-LUN undo acts only on what the job made', () => {
    it('refuses a name an UNMAPPED live backstore already has, before any job', async () => {
      // RED before: 202 — the gate looked at LUN names only, the create failed
      // "exists", and the undo then deleted the namesake (the probe).
      const manifest = `${anasManifest()}D core/iblock_7\nD core/iblock_7/vmdisk9\nF core/iblock_7/vmdisk9/udev_path = /dev/sdz\nD core/iblock_7/vmdisk9/wwn\n`
      await serve({ manifest, saveconfigText: anasSaveconfig() })
      const res = await call('POST', `${targetUrl()}/luns`, { name: 'vmdisk9', kind: 'zvol', backing: 'tank/vol2' })
      assert.equal(res.statusCode, 409, JSON.stringify(res.body))
      assert.equal(res.body.error!.reason, 'name-taken')
      assert.match(res.body.error!.message, /A backstore named 'vmdisk9' exists on this node and no LUN maps it\. .*: pick another name, or remove that backstore with targetcli\.$/)
    })

    it('refuses a name only the SAVED configuration has (it comes back at the next boot)', async () => {
      const saved = JSON.parse(anasSaveconfig()) as { storage_objects: unknown[] }
      saved.storage_objects.push({ name: 'vmdisk9', plugin: 'block', dev: '/dev/sdz', wwn: 'x', readonly: false, write_back: false, attributes: {}, alua_tpgs: [] })
      await serve({ manifest: anasManifest(), saveconfigText: JSON.stringify(saved) })
      const res = await call('POST', `${targetUrl()}/luns`, { name: 'vmdisk9', kind: 'zvol', backing: 'tank/vol2' })
      assert.equal(res.statusCode, 409, JSON.stringify(res.body))
      assert.match(res.body.error!.message, /in the saved configuration/)
    })

    /** The AHR file-LUN add of the test above, with targetcli's answers scripted. */
    async function ahrFileAdd(failing: (args: string[]) => boolean): Promise<{ job: Job, mountDir: string, mock: MockExecutor }> {
      const mountDir = join(dir, 'ahr0')
      await mkdir(mountDir, { recursive: true })
      process.env.ANAS_FSTAB_PATH = join(dir, 'fstab')
      await writeFile(join(dir, 'fstab'), '')
      await serveAnas()
      const mock = mockOf()
      mock.clearFixtures()
      const lsblk = JSON.parse(mockFixtures.ahrLsblk().stdout) as { blockdevices: LsblkNode[] }
      const pointMounts = (nodes: LsblkNode[]): void => {
        for (const n of nodes) {
          if (n.type === 'lvm')
            n.mountpoint = mountDir
          if (n.children)
            pointMounts(n.children)
        }
      }
      pointMounts(lsblk.blockdevices)
      const table = { stdout: JSON.stringify({ filesystems: [{ target: mountDir, source: '/dev/mapper/ahr0-ahr0--vol', fstype: 'btrfs', options: 'rw,relatime,subvolid=5,subvol=/' }] }), stderr: '', exitCode: 0 }
      mock.addFixture({ command: TARGETCLI, argsMatch: failing, result: { stdout: '', stderr: 'scripted failure', exitCode: 1 } })
      mock.addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      mock.addFixture({ command: '/usr/bin/cat', args: MDSTAT_CAT_ARGS, result: mockFixtures.ahrMdstat() })
      mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md127'), result: mockFixtures.ahrMdadmExportR1() })
      mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md126'), result: mockFixtures.ahrMdadmExportR2() })
      mock.addFixture({ command: '/usr/bin/lsblk', args: AHR_LSBLK_ARGS, result: { stdout: JSON.stringify(lsblk), stderr: '', exitCode: 0 } })
      mock.addFixture({ command: '/usr/bin/ls', args: ['-la', '/dev/disk/by-id/'], result: mockFixtures.diskByIdListing() })
      mock.addFixture({ command: '/usr/sbin/vgs', args: VGS_ARGS, result: mockFixtures.ahrVgs() })
      mock.addFixture({ command: '/usr/sbin/lvs', args: LVS_ARGS, result: mockFixtures.ahrLvs() })
      mock.addFixture({ command: '/usr/sbin/pvs', args: PVS_ARGS, result: mockFixtures.ahrPvs() })
      mock.addFixture({ command: '/usr/bin/findmnt', args: AHR_FINDMNT_ARGS, result: table })
      mock.addFixture({ command: '/usr/bin/findmnt', args: ['--json'], result: table })
      const res = await call('POST', `${targetUrl()}/luns`, { name: 'ahrimg', kind: 'file', backing: 'ahr0', size: 1024 * 1024 })
      assert.equal(res.statusCode, 202, JSON.stringify(res.body))
      return { job: await waitForJob(res.body.job!.id), mountDir, mock }
    }

    it('a backstore create that fails: no undo delete at all, and the image the job created is removed', async () => {
      // RED before: the flag rose before the create, so the undo deleted
      // `/backstores/fileio/ahrimg` (a namesake, had there been one), and the
      // sparse image was created before the try and left behind.
      const { job, mountDir, mock } = await ahrFileAdd(a => a[0] === '/backstores/fileio' && a[1] === 'create')
      assert.equal(job.status, 'failed')
      assert.match(job.error!.message, /removed the image file .*ahrimg\.raw it had created/)
      const argv = mock.calls.filter(c => c.command === TARGETCLI).map(c => c.args.join(' '))
      assert.deepEqual(argv.filter(a => a.includes(' delete')), [], argv.join('\n'))
      await assert.rejects(() => stat(join(mountDir, 'ahrimg.raw')))
    })

    it('a map that fails after the create: the parent-form delete of what it made, then the image', async () => {
      const { job, mountDir, mock } = await ahrFileAdd(a => a[1] === 'create' && a[0].endsWith('/luns'))
      assert.equal(job.status, 'failed')
      const argv = mock.calls.filter(c => c.command === TARGETCLI).map(c => c.args.join(' '))
      assert.ok(argv.includes('/backstores/fileio delete ahrimg'), argv.join('\n'))
      assert.ok(!argv.includes('saveconfig'), argv.join('\n'))
      assert.match(job.error!.message, /deleted the half-created backstore 'ahrimg'; removed the image file/)
      await assert.rejects(() => stat(join(mountDir, 'ahrimg.raw')))
    })
  })

  describe('cr3 ISCSI-L9 — a target name is taken whatever month its IQN was minted in', () => {
    it('refuses a create whose name an ANAS target from another month already has', async () => {
      // RED before: 202 — the guard compared the whole IQN, `yyyy-mm` included.
      const older = ANAS_IQN.replace(/^iqn\.\d{4}-\d{2}\./, 'iqn.2020-01.')
      assert.notEqual(older, ANAS_IQN)
      await serve({ manifest: anasManifest().split(ANAS_IQN).join(older), saveconfigText: anasSaveconfig().split(ANAS_IQN).join(older) })
      const res = await call('POST', '/v1/iscsi/targets', { name: 'vmstore', portals: [{ address: '192.168.200.50' }], acls: [{ initiatorIqn: INITIATOR }] })
      assert.equal(res.statusCode, 409, JSON.stringify(res.body))
      assert.equal(res.body.error!.reason, 'target-exists')
    })
  })

  describe('cr3 ISCSI-L14 — only plain decimal digits address a LUN', () => {
    it('400s an index Number() would have read as 0 or 1', async () => {
      // RED before: '0x0' and '0e0' reached LUN 0 (the confirm challenge, 409).
      await serveAnas()
      for (const raw of ['0x0', '0e0', '%20', '00', '-0', '+0', '1.0']) {
        const res = await call('DELETE', `${targetUrl()}/luns/${raw}`)
        assert.equal(res.statusCode, 400, `${raw}: ${JSON.stringify(res.body)}`)
      }
      const ok = await call('DELETE', `${targetUrl()}/luns/0`)
      assert.equal(ok.statusCode, 409)
      assert.equal(ok.body.error!.code, 'CONFIRMATION_REQUIRED')
    })
  })

  describe('cr3 ISCSI-L15 — an unreadable saveconfig.json refuses every change and Repair', () => {
    it('a create and a Repair are refused with the reason, nothing runs', async () => {
      // RED before: the garbled file read as "nothing persisted", the create
      // was accepted and its saveconfig would have overwritten the file.
      await serve({ manifest: anasManifest(), saveconfigText: '{"storage_objects": [' })
      const create = await call('POST', '/v1/iscsi/targets', { name: 'other', portals: [{ address: '192.168.200.50' }], acls: [{ initiatorIqn: INITIATOR }] })
      assert.equal(create.statusCode, 409, JSON.stringify(create.body))
      assert.equal(create.body.error!.reason, 'saveconfig-unreadable')
      const repair = await call('POST', '/v1/iscsi/health/repair')
      assert.equal(repair.statusCode, 409, JSON.stringify(repair.body))
      assert.equal(repair.body.error!.reason, 'saveconfig-unreadable')
      assert.equal(mockOf().calls.filter(c => c.command === TARGETCLI).length, 0)
    })
  })

  describe('cr3 ISCSI-L10 follow-up — a backing path targetcli would re-split is refused at the door', () => {
    it('a zvol whose name has a space: 409 before any job', async () => {
      await serveAnas()
      const res = await call('POST', `${targetUrl()}/luns`, { name: 'spaced', kind: 'zvol', backing: 'tank/my vol' })
      assert.equal(res.statusCode, 409, JSON.stringify(res.body))
      assert.equal(res.body.error!.reason, 'backing-path-unsafe')
      assert.ok(!res.body.job)
    })
  })

  describe('cr3 ISCSI-H2 (review) — the already-exported gate walks every TPG', () => {
    it('a zvol a FOREIGN target exports only through its second TPG cannot be exported again', async () => {
      // RED before: 202 — the gate read `t.luns`, the first TPG only.
      const F = 'iqn.2003-01.org.linux-iscsi.pve.x8664:sn.0123456789ab'
      const extra = [
        'D core/iblock_1',
        'D core/iblock_1/foreignvol',
        'F core/iblock_1/foreignvol/udev_path = /dev/zvol/tank/vol2',
        'D core/iblock_1/foreignvol/wwn',
        `D iscsi/${F}`,
        `D iscsi/${F}/tpgt_1`,
        `F iscsi/${F}/tpgt_1/enable = 1`,
        `D iscsi/${F}/tpgt_2`,
        `F iscsi/${F}/tpgt_2/enable = 1`,
        `D iscsi/${F}/tpgt_2/lun/lun_0`,
        `L iscsi/${F}/tpgt_2/lun/lun_0/aaaaaaaaaa -> ../../../../../../target/core/iblock_1/foreignvol`,
      ].join('\n')
      await serve({ manifest: `${anasManifest()}${extra}\n`, saveconfigText: anasSaveconfig() })
      const res = await call('POST', `${targetUrl()}/luns`, { name: 'vmdisk9', kind: 'zvol', backing: 'tank/vol2' })
      assert.equal(res.statusCode, 409, JSON.stringify(res.body))
      assert.equal(res.body.error!.reason, 'backing-already-mapped')
    })
  })

  // --- own.4 (f): the create door is a guard door too ----------------------

  describe('POST /v1/iscsi/targets — the create door asks its gate list again inside the job', () => {
    // A red test that throws before its release must not leave the iSCSI mutex
    // held forever — that would stall every later job in this file.
    const parked: { release: () => void }[] = []
    afterEach(() => {
      for (const lock of parked.splice(0))
        lock.release()
    })

    const createBody = (name: string) => ({
      name,
      portals: [{ address: '192.168.200.50' }],
      acls: [{ initiatorIqn: INITIATOR }],
    })

    /**
     * Pin the no-argument `new Date()` — what `newTargetIqn` reads for the
     * `yyyy-mm` — to `ms` while `fn` runs; every other Date use passes through.
     */
    async function withFrozenDate<T>(ms: number, fn: () => Promise<T>): Promise<T> {
      const RealDate = globalThis.Date
      globalThis.Date = new Proxy(RealDate, {
        construct(target, args) {
          return Reflect.construct(target, args.length === 0 ? [ms] : args, target)
        },
      })
      try {
        return await fn()
      }
      finally {
        globalThis.Date = RealDate
      }
    }

    /** SYNTHETIC: an empty ANAS target under `iqn` — what a landed `/iscsi create` leaves. */
    function landedTargetManifest(iqn: string): string {
      const tpg = `iscsi/${iqn}/tpgt_1`
      return [
        `D iscsi/${iqn}`,
        `D ${tpg}`,
        `F ${tpg}/enable = 1`,
        `D ${tpg}/attrib`,
        `F ${tpg}/attrib/authentication = 0`,
        `F ${tpg}/attrib/generate_node_acls = 0`,
        `F ${tpg}/attrib/demo_mode_discovery = 0`,
        `F ${tpg}/dynamic_sessions = `,
        `D ${tpg}/np`,
        `D ${tpg}/lun`,
        `D ${tpg}/acls`,
      ].join('\n')
    }

    /** Make the mock land a `/iscsi create <iqn>` in the tree the way LIO does. */
    function createLands(): void {
      const mock = mockOf()
      const exec = mock.exec.bind(mock)
      mock.exec = async (command, args, o) => {
        if (command === TARGETCLI && args[0] === '/iscsi' && args[1] === 'create') {
          mock.calls.push({ command, args })
          await materializeConfigfsManifest(landedTargetManifest(args[2]), join(dir, 'target'))
          return { stdout: '', stderr: '', exitCode: 0 }
        }
        return exec(command, args, o)
      }
    }

    it('the tree becomes an incomplete restore while the job waits — the job refuses with the degraded sentence and runs no targetcli', async () => {
      // RED before: the job asked nothing again — it created and saved the
      // truncated tree over saveconfig.json, the exact permanent loss GT-22 exists to stop.
      await serveAnas()
      letItRun()
      const lock = await parkRepairLock()
      parked.push(lock)
      const res = await call('POST', '/v1/iscsi/targets', createBody('other'))
      assert.equal(res.statusCode, 202, JSON.stringify(res.body))
      await writeFile(join(dir, 'saveconfig.json'), anasSaveconfig(true))
      lock.release()
      await lock.held
      const job = await waitForJob(res.body.job!.id)
      assert.equal(job.status, 'failed', JSON.stringify(job.error))
      assert.equal(job.error!.code, 'CONFLICT', JSON.stringify(job.error))
      assert.match(job.error!.message, /INCOMPLETE restore/)
      assert.match(job.error!.message, /ghost/)
      assert.deepEqual(mutations(), [], JSON.stringify(mutations().map(c => [c.command, c.args])))
    })

    it('two creates of one name mint different IQNs — the second job fails on the name gate and runs no targetcli', async () => {
      // RED before: the job asked nothing again — the second create ran its whole
      // sequence and LIO happily made a SECOND target carrying the same name:
      // the IQN carries this month's `yyyy-mm`, and the lock key is the whole IQN.
      await serveAnas()
      letItRun()
      createLands()
      const lock = await parkRepairLock()
      parked.push(lock)
      const first = await call('POST', '/v1/iscsi/targets', createBody('dupname'))
      assert.equal(first.statusCode, 202, JSON.stringify(first.body))
      const thisMonth = anasIqn('dupname', { nodeName: NODE_NAME })
      const older = anasIqn('dupname', { nodeName: NODE_NAME, date: new Date(Date.UTC(2020, 0, 15)) })
      const second = await withFrozenDate(Date.UTC(2020, 0, 15), () => call('POST', '/v1/iscsi/targets', createBody('dupname')))
      assert.equal(second.statusCode, 202, JSON.stringify(second.body))
      lock.release()
      await lock.held
      const job1 = await waitForJob(first.body.job!.id)
      assert.equal(job1.status, 'completed', JSON.stringify(job1.error))
      const job2 = await waitForJob(second.body.job!.id)
      assert.equal(job2.status, 'failed')
      assert.equal(job2.error!.code, 'CONFLICT', JSON.stringify(job2.error))
      // The request's sentence, naming the target that got there first.
      assert.equal(
        job2.error!.message,
        `A target named 'dupname' already exists on this node (${thisMonth}). There is no rename in LIO — pick another name.`,
      )
      assert.deepEqual(
        mockOf().calls.filter(c => c.command === TARGETCLI && c.args.join(' ').includes(older)),
        [],
        JSON.stringify(mutations().map(c => [c.command, c.args])),
      )
    })

    it('the request-time refusal is byte-identical — LIO not installed', async () => {
      await serve()
      const res = await call('POST', '/v1/iscsi/targets', createBody('other'))
      assert.equal(res.statusCode, 409)
      assert.deepEqual(res.body.error, {
        code: 'CONFLICT',
        reason: 'lio-not-installed',
        message: `The LIO iSCSI target stack is not present on this node, so nothing can be created: `
          + `install 'targetcli-fb python3-rtslib-fb' first. The packages enable and start the restore service themselves, `
          + `and the kernel modules load on the first targetcli call — nothing else has to be arranged.`,
      })
    })

    it('the request-time refusal is byte-identical — degraded restore', async () => {
      await serveAnas({ hole: true })
      const res = await call('POST', '/v1/iscsi/targets', createBody('other'))
      assert.equal(res.statusCode, 409)
      assert.deepEqual(res.body.error, {
        code: 'CONFLICT',
        reason: 'degraded-restore',
        message: `The live iSCSI configuration is an INCOMPLETE restore — the saved configuration has `
          + `1 LUN the kernel does not: LUN 1 of ${ANAS_IQN} (backstore 'ghost', ${HOLE_PATH}). `
          + `Every mutation ends in 'targetcli saveconfig', and saving now would write the hole into `
          + `/etc/rtslib-fb-target/saveconfig.json permanently. Bring the backing storage back (import the pool, `
          + `restore the image), then use Repair on the iSCSI screen, and retry.`,
      })
    })

    it('the request-time refusal is byte-identical — namesake under the generated IQN', async () => {
      await serveAnas()
      const res = await call('POST', '/v1/iscsi/targets', createBody('vmstore'))
      assert.equal(res.statusCode, 409)
      assert.deepEqual(res.body.error, {
        code: 'CONFLICT',
        reason: 'target-exists',
        message: `A target named 'vmstore' already exists on this node (${ANAS_IQN}). There is no rename in LIO — pick another name.`,
      })
    })

    it('the request-time refusal is byte-identical — zero ACLs stays an inline 400', async () => {
      await serveAnas()
      const res = await call('POST', '/v1/iscsi/targets', { name: 'other', portals: [{ address: '192.168.200.50' }], acls: [] })
      assert.equal(res.statusCode, 400)
      assert.deepEqual(res.body.error, {
        code: 'VALIDATION_ERROR',
        message: `A target needs at least one initiator ACL — discovery is closed to initiators not listed here `
          + `(demo mode is off), so a target with no ACLs is invisible to everyone; add the initiator IQN of each `
          + `host that should see it`,
      })
    })
  })

  // --- own.4 (f): "Also destroy" refuses a backing ANAS cannot destroy ------

  describe('DELETE luns/:n?destroyBacking=true — a backing ANAS cannot destroy is refused before any confirm', () => {
    // The foreign kind that KEEPS the target ANAS's (cr4 D-11: the image matches
    // no ZFS dataset and the AHR topology read failed, so the owner is unknown,
    // never a positive hands-off) — the state where `foreignGate` passes and
    // only the backing-kind answer stands between the door and a delete that
    // promises a removal `deleteIscsiLun` would not perform.
    const refusalSentence = `LUN 1 of '${ANAS_IQN}' is backed by ${SERVED_IMAGE}, which ANAS reports as 'foreign': `
      + `it is not a volume or an image file that ANAS can destroy. Delete the LUN without "Also destroy"; `
      + `that removes the LUN and leaves whatever is at that path untouched. This refusal has no confirm bypass.`

    // The image's existence check answers "there" — the foreignness comes from
    // WHERE it sits, not from it being missing (an absent file would read
    // `unresolved`, and the degraded guard would refuse for another reason).
    let savedBackingPresent: string | undefined
    beforeEach(() => {
      savedBackingPresent = process.env.ANAS_ISCSI_BACKING_PRESENT
      process.env.ANAS_ISCSI_BACKING_PRESENT = SERVED_IMAGE
    })
    afterEach(() => {
      if (savedBackingPresent === undefined)
        delete process.env.ANAS_ISCSI_BACKING_PRESENT
      else
        process.env.ANAS_ISCSI_BACKING_PRESENT = savedBackingPresent
    })

    // A red test that throws before its release must not leave the iSCSI mutex
    // held forever — that would stall every later job in this file.
    const parked: { release: () => void }[] = []
    afterEach(() => {
      for (const lock of parked.splice(0))
        lock.release()
    })

    /** The image LUN now resolves onto no ZFS dataset, and the AHR read fails: kind `foreign`. */
    function foreignOwnerReads(mocks: ReturnType<typeof mountReadsFollow>): void {
      mocks.table = { stdout: TANKLESS_TABLE, exitCode: 0 }
      mocks.mdstatFails = true
    }

    it('a foreign LUN with "Also destroy" — refused with the one sentence; no confirm code is minted', async () => {
      // RED before: a CONFIRMATION_REQUIRED challenge whose warning promised
      // "The image file /tank/images/imgdisk.raw WILL be removed." — and the
      // confirmed job deleted the LUN and the backstore, saved, and silently
      // kept the image: `deleteIscsiLun` destroys only a zvol or a file.
      await serveAnas({ fileLun: SERVED_IMAGE })
      foreignOwnerReads(mountReadsFollow(mockOf()))
      const res = await call('DELETE', `${targetUrl()}/luns/1?destroyBacking=true`)
      assert.equal(res.statusCode, 409, JSON.stringify(res.body))
      assert.equal(res.body.error!.code, 'CONFLICT')
      assert.equal(res.body.error!.reason, 'backing-not-destroyable')
      assert.equal(res.body.error!.message, refusalSentence)
      assert.ok(!res.headers['x-anas-confirm-code'], 'no confirm for a removal the door will not perform')
      assert.deepEqual(mutations(), [], JSON.stringify(mutations().map(c => [c.command, c.args])))
    })

    it('the same foreign LUN WITHOUT "Also destroy" — unchanged: the confirm challenge still comes', async () => {
      // Green before AND after: removing the LUN and keeping the backing is
      // exactly what the refusal sentence tells the operator to do.
      await serveAnas({ fileLun: SERVED_IMAGE })
      foreignOwnerReads(mountReadsFollow(mockOf()))
      const res = await call('DELETE', `${targetUrl()}/luns/1`)
      assert.equal(res.statusCode, 409, JSON.stringify(res.body))
      assert.equal(res.body.error!.code, 'CONFIRMATION_REQUIRED')
      assert.ok(res.headers['x-anas-confirm-code'])
      assert.ok(res.body.error!.warnings!.some(w => /is kept/.test(w)), JSON.stringify(res.body.error!.warnings))
    })

    it('a file LUN whose kind turns foreign while the job waits — the job fails with the sentence and removes nothing', async () => {
      // RED before: the job unmapped, deleted the backstore, saved, and kept
      // the image the confirm it honoured had promised to remove.
      await serveAnas({ fileLun: SERVED_IMAGE })
      const mock = mockOf()
      resolveImageOnTank(mock)
      const mounts = mountReadsFollow(mock)
      letItRun()
      const challenge = await call('DELETE', `${targetUrl()}/luns/1?destroyBacking=true`)
      assert.equal(challenge.body.error!.code, 'CONFIRMATION_REQUIRED', JSON.stringify(challenge.body))
      const code = String(challenge.headers['x-anas-confirm-code'])
      const lock = await parkRepairLock()
      parked.push(lock)
      const res = await call('DELETE', `${targetUrl()}/luns/1?destroyBacking=true`, undefined, { 'x-anas-confirm': code })
      assert.equal(res.statusCode, 202, JSON.stringify(res.body))
      // While the job waited, `tank` unmounted and the AHR topology stopped
      // reading: the same LUN at the same path now reports kind `foreign`.
      foreignOwnerReads(mounts)
      lock.release()
      await lock.held
      const job = await waitForJob(res.body.job!.id)
      assert.equal(job.status, 'failed', JSON.stringify(job.error))
      assert.equal(job.error!.code, 'CONFLICT', JSON.stringify(job.error))
      assert.equal(job.error!.message, refusalSentence)
      assert.deepEqual(mutations(), [], JSON.stringify(mutations().map(c => [c.command, c.args])))
    })
  })
})
