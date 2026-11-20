/**
 * own.4 (N4) — a backstore is named by its plugin AND its name.
 *
 * Ground truth (stunt node, 2026-11-19, `saveconfig-twin-names.json`): LIO
 * allows the SAME backstore name under TWO plugins — `core/fileio_0/gtdup`
 * (the image /var/tmp/gtdup-file.img) and `core/iblock_1/gtdup` (/dev/loop2) —
 * mapped as LUN 0 (block) and LUN 1 (fileio) of one target. Every join that
 * keys a backstore by NAME alone hands one twin's path, size, serial and
 * attributes to BOTH rows (the plugin directory that sorts later wins the
 * map), and the row's plugin can be wrong with it.
 *
 * These tests read the twin world through the real readers: the configfs tree
 * is materialised into a temp directory exactly the way
 * `iscsi-configfs.test.ts` materialises its captured manifests, and the
 * saveconfig is the captured fixture, loaded end to end.
 */
import type { IscsiTargetDetail } from '@anas/shared'
import type { CommandExecutor, ExecResult, ExecStreamResult, PipelineResult } from '../../executor/types.js'
import type { IscsiPaths, IscsiReadContext } from '../iscsi.js'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { materializeConfigfsManifest } from '../../fixtures/configfs-manifest.js'
import { lunNameFreeGate } from '../iscsi-guard.js'
import { computeIscsiHealth, unmappedLiveBackstores } from '../iscsi-health.js'
import { claimsFromState } from '../iscsi-mutate.js'
import { buildIscsiTargets, readIscsiContext } from '../iscsi.js'
import { contextOf } from './lio-model.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const fixturesDir = join(__dirname, '../../fixtures/iscsi')

const IQN = 'iqn.2026-11.test.gtdup:t1'
const IMG = '/var/tmp/gtdup-file.img'
const DEV = '/dev/loop2'
const FILEIO_WWN = '386ad660-18a8-4dc6-b0ff-eb9da4b4475c'
const BLOCK_WWN = '09b8ef0c-beec-421b-8bfa-4993a095166e'
// The block twin's size comes from /sys/class/block/loop2/size: 2097152
// 512-byte sectors = 1 GiB — nothing to do with the file twin's 16 MiB.
const BLOCK_SIZE = 2097152 * 512
const FILEIO_SIZE = 16777216

/**
 * The captured configfs shape (GT 2026-11-19), condensed to what the readers
 * touch: both twin cores, both LUN links VERBATIM from the capture (the
 * alias names `b24745a504`/`018019800d` and the escaping relative targets),
 * and the target/tpg/np scaffolding. `fileioCore: false` deletes the whole
 * `core/fileio_0` subtree (only the block twin is live); `lun1: false`
 * deletes `lun/lun_1` (only the block twin is mapped).
 */
function twinManifest(opts: { fileioCore: boolean, lun1: boolean }): string {
  const core = (dir: string, lines: string[]): string[] => [
    `D core/${dir}`,
    `D core/${dir}/gtdup`,
    ...lines.map(l => l.replace('%', dir)),
  ]
  const lines: string[] = [
    'D core',
    ...core('iblock_1', [
      `F core/%/gtdup/udev_path = ${DEV}`,
      'F core/%/gtdup/info = Status: ACTIVATED  Max Queue Depth: 128  SectorSize: 512  HwMaxSectors: 32768\\n        iBlock device: loop2  UDEV PATH: /dev/loop2  readonly: 0\\n  exclusive: 1\\n        Major: 7 Minor: 2  CLAIMED: IBLOCK',
      'F core/%/gtdup/enable = 1',
      `F core/%/gtdup/wwn/vpd_unit_serial = T10 VPD Unit Serial Number: ${BLOCK_WWN}`,
      'F core/%/gtdup/wwn/product_id = gtdup',
      'F core/%/gtdup/wwn/vendor_id = LIO-ORG',
      'D core/%/gtdup/wwn',
      'D core/%/gtdup/attrib',
      'F core/%/gtdup/attrib/block_size = 512',
      'F core/%/gtdup/attrib/emulate_tpu = 0',
      'F core/%/gtdup/attrib/emulate_tpws = 0',
      'F core/%/gtdup/attrib/emulate_write_cache = 0',
      'F core/%/gtdup/attrib/max_unmap_lba_count = 8388607',
    ]),
    `D iscsi`,
    `D iscsi/${IQN}`,
    `D iscsi/${IQN}/tpgt_1`,
    `F iscsi/${IQN}/tpgt_1/enable = 1`,
    `D iscsi/${IQN}/tpgt_1/acls`,
    `D iscsi/${IQN}/tpgt_1/np`,
    `D iscsi/${IQN}/tpgt_1/np/0.0.0.0:3260`,
    `D iscsi/${IQN}/tpgt_1/lun`,
    `D iscsi/${IQN}/tpgt_1/lun/lun_0`,
    `L iscsi/${IQN}/tpgt_1/lun/lun_0/b24745a504 -> ../../../../../../target/core/iblock_1/gtdup`,
  ]
  if (opts.fileioCore) {
    lines.push(...core('fileio_0', [
      `F core/%/gtdup/udev_path = ${IMG}`,
      'F core/%/gtdup/info = Status: ACTIVATED  Max Queue Depth: 128  SectorSize: 512  HwMaxSectors: 32768\\n        TCM FILEIO ID: 0        File: /var/tmp/gtdup-file.img  Size: 16777216  Mode: O_DSYNC Async: 0',
      'F core/%/gtdup/enable = 1',
      `F core/%/gtdup/wwn/vpd_unit_serial = T10 VPD Unit Serial Number: ${FILEIO_WWN}`,
      'F core/%/gtdup/wwn/product_id = gtdup',
      'F core/%/gtdup/wwn/vendor_id = LIO-ORG',
      'D core/%/gtdup/wwn',
      'D core/%/gtdup/attrib',
      'F core/%/gtdup/attrib/block_size = 512',
      'F core/%/gtdup/attrib/emulate_tpu = 0',
      'F core/%/gtdup/attrib/emulate_tpws = 0',
      'F core/%/gtdup/attrib/emulate_write_cache = 1',
      'F core/%/gtdup/attrib/max_unmap_lba_count = 8192',
    ]))
  }
  if (opts.lun1) {
    lines.push(
      `D iscsi/${IQN}/tpgt_1/lun/lun_1`,
      `L iscsi/${IQN}/tpgt_1/lun/lun_1/018019800d -> ../../../../../../target/core/fileio_0/gtdup`,
    )
  }
  return lines.join('\n')
}

/**
 * A minimal executor: only `ip -j addr` is consulted by the iSCSI read layer
 * on this state (the file backing resolves onto no ZFS dataset, so the AHR
 * topology read is attempted and fails — the fail-open path).
 */
function executor(): CommandExecutor {
  return {
    async exec(command: string): Promise<ExecResult> {
      if (command === '/usr/bin/ip') {
        return {
          stdout: JSON.stringify([{ ifname: 'vmbr0', addr_info: [{ family: 'inet', local: '10.0.0.100' }] }]),
          stderr: '',
          exitCode: 0,
        }
      }
      return { stdout: '', stderr: '', exitCode: 1 }
    },
    async pipeline(): Promise<PipelineResult> {
      return { leftExitCode: 1, rightExitCode: 1, leftStderr: '', rightStderr: '', stdout: '' }
    },
    async execToStream(): Promise<ExecStreamResult> {
      return { stderr: '', exitCode: 1, bytesWritten: 0 }
    },
  }
}

interface Materialized { root: string, blockRoot: string, dir: string }

async function materialize(manifest: string): Promise<Materialized> {
  const dir = await mkdtemp(join(tmpdir(), 'anas-twin-'))
  const root = join(dir, 'target')
  await materializeConfigfsManifest(manifest, root)
  const blockRoot = join(dir, 'block')
  await mkdir(join(blockRoot, 'loop2'), { recursive: true })
  await writeFile(join(blockRoot, 'loop2', 'size'), `${2097152}\n`)
  return { root, blockRoot, dir }
}

async function context(m: Materialized): Promise<IscsiReadContext> {
  const paths: IscsiPaths = {
    configfsRoot: m.root,
    blockRoot: m.blockRoot,
    saveconfigPath: join(fixturesDir, 'saveconfig-twin-names.json'),
    // No storage.cfg here — same deterministic fail-open the health tests use.
    pveStorageCfg: join(fixturesDir, 'no-such-storage.cfg'),
  }
  return readIscsiContext(executor(), paths)
}

describe('the twin join — LUN rows carry THEIR OWN twin (GT 2026-11-19 saveconfig-twin-names)', () => {
  let m: Materialized
  let ctx: IscsiReadContext

  before(async () => {
    m = await materialize(twinManifest({ fileioCore: true, lun1: true }))
    ctx = await context(m)
  })

  after(async () => {
    await rm(m.dir, { recursive: true, force: true })
  })

  it('LUN 0 carries the BLOCK twin and LUN 1 the FILEIO twin — path, serial, size and attributes apart', async () => {
    const targets = await buildIscsiTargets(ctx)
    assert.equal(targets.length, 1)
    const [lun0, lun1] = targets[0]!.luns
    assert.equal(lun0.index, 0)
    assert.equal(lun0.name, 'gtdup')
    assert.equal(lun0.plugin, 'block')
    assert.equal(lun0.backingPath, DEV)
    assert.equal(lun0.serial, BLOCK_WWN)
    assert.equal(lun0.size, BLOCK_SIZE)
    assert.equal(lun0.attributes.writeBack, false)
    assert.equal(lun0.attributes.maxUnmapLbaCount, 8388607)
    assert.equal(lun0.present, true)

    assert.equal(lun1.index, 1)
    assert.equal(lun1.name, 'gtdup')
    assert.equal(lun1.plugin, 'fileio')
    assert.equal(lun1.backingPath, IMG)
    assert.equal(lun1.serial, FILEIO_WWN)
    assert.equal(lun1.size, FILEIO_SIZE)
    assert.equal(lun1.attributes.writeBack, true)
    assert.equal(lun1.attributes.maxUnmapLbaCount, 8192)
    assert.equal(lun1.present, true)
  })
})

describe('twins live with only the block one mapped — the stray is the FILEIO twin', () => {
  let m: Materialized
  let ctx: IscsiReadContext

  before(async () => {
    // Both backstores live; only the block twin is mapped (the captured
    // world minus LUN 1). The fileio twin holds its image with no LUN on it.
    m = await materialize(twinManifest({ fileioCore: true, lun1: false }))
    ctx = await context(m)
  })

  after(async () => {
    await rm(m.dir, { recursive: true, force: true })
  })

  // The stray list is `unmappedLiveBackstores` itself. The health record then
  // drops from it any backstore a hole already names (one backing, one
  // statement), so with the saved side loaded — which names the fileio LUN —
  // the fileio twin is told once, as the hole. Asserting the source list pins
  // the twin answer without depending on that pairing.
  it('the stray-backstore list names the FILEIO twin only, at the image path', async () => {
    const strays = unmappedLiveBackstores(ctx)
    assert.equal(strays.length, 1, JSON.stringify(strays))
    assert.equal(strays[0]!.name, 'gtdup')
    assert.equal(strays[0]!.plugin, 'fileio')
    assert.equal(strays[0]!.backingPath, IMG)
    assert.equal(strays[0]!.persisted, true)
  })

  it('the saved-only LUN is a hole with the FILEIO twin path and plugin', async () => {
    const targets = await buildIscsiTargets(ctx)
    const health = computeIscsiHealth(ctx, targets)
    const holes = health.missingLuns
    assert.equal(holes.length, 1, JSON.stringify(holes))
    assert.equal(holes[0]!.lunIndex, 1)
    assert.equal(holes[0]!.plugin, 'fileio')
    assert.equal(holes[0]!.backingPath, IMG)
  })
})

describe('twins saved with only one live — the hole is the FILEIO twin, not whatever the map kept', () => {
  let m: Materialized
  let ctx: IscsiReadContext

  before(async () => {
    // The live tree lost the fileio twin AND its LUN: LUN 1 (saved
    // `/backstores/fileio/gtdup`) is the restore hole; LUN 0 is live.
    m = await materialize(twinManifest({ fileioCore: false, lun1: false }))
    ctx = await context(m)
  })

  after(async () => {
    await rm(m.dir, { recursive: true, force: true })
  })

  it('the missing LUN row names the fileio twin it was saved with', async () => {
    const targets = await buildIscsiTargets(ctx)
    const [lun0, lun1] = targets[0]!.luns
    assert.equal(lun0.present, true)
    assert.equal(lun0.plugin, 'block')

    assert.equal(lun1.savedOnly, true)
    assert.equal(lun1.plugin, 'fileio')
    assert.equal(lun1.backingPath, IMG)
    assert.equal(lun1.serial, FILEIO_WWN)
    assert.equal(lun1.size, FILEIO_SIZE)
    assert.equal(lun1.present, false)
  })

  it('the restore hole is LUN 1 with the fileio twin path, and only LUN 1', async () => {
    const targets = await buildIscsiTargets(ctx)
    const health = computeIscsiHealth(ctx, targets)
    assert.equal(health.missingLuns.length, 1, JSON.stringify(health.missingLuns))
    assert.equal(health.missingLuns[0]!.lunIndex, 1)
    assert.equal(health.missingLuns[0]!.backstoreName, 'gtdup')
    assert.equal(health.missingLuns[0]!.plugin, 'fileio')
    assert.equal(health.missingLuns[0]!.backingPath, IMG)
  })
})

describe('claims and the name gate — the claim carries the identity, the gate stays name-wide', () => {
  // The model world (the same twin pair the capture showed): BOTH twins are
  // saved and mapped; ONLY the fileio twin is live, mapped as nothing.
  const MODEL_IQN = 'iqn.2026-11.test.gtdup:claims'
  const twinFileio = { name: 'gtdup', plugin: 'fileio', dev: IMG, wwn: FILEIO_WWN }
  const twinBlock = { name: 'gtdup', plugin: 'block', dev: DEV, wwn: BLOCK_WWN }
  const base = { iqn: MODEL_IQN, tag: 1, backstores: [], luns: [] }
  const savedBoth = {
    backstores: [twinFileio, twinBlock],
    luns: [
      { iqn: MODEL_IQN, tag: 1, index: 0, backstore: 'gtdup', plugin: 'block' },
      { iqn: MODEL_IQN, tag: 1, index: 1, backstore: 'gtdup', plugin: 'fileio' },
    ],
  }

  it('twin saved-LUNs with only the FILEIO twin live: the BLOCK claim says its backstore is missing — the fileio twin is not it', async () => {
    const ctx = contextOf({ backstores: [twinFileio], luns: [] }, savedBoth, base)
    const claims = claimsFromState(ctx, await buildIscsiTargets(ctx))
    const block = claims.find(c => c.lunMissing === true && c.plugin === 'block')
    assert.ok(block, JSON.stringify(claims.map(c => ({ p: c.plugin, m: c.lunMissing, b: c.backstoreMissing }))))
    assert.equal(block.backstoreMissing, true)
    const fileio = claims.find(c => c.lunMissing === true && c.plugin === 'fileio')
    assert.ok(fileio)
    assert.equal(fileio.backstoreMissing, undefined)
  })

  // The gate is the ONE place the identity rule does NOT apply, on purpose:
  // ANAS never creates a second backstore under a name some other plugin
  // already holds, so "is this name free" stays a name-wide question
  // (services/iscsi-guard.ts:240-241, routes/backup.ts:2845). Pinned here so
  // a future keyed-lookup sweep cannot narrow it.
  it('add-LUN refuses a name that exists under ANOTHER plugin — name uniqueness stays node-wide', async () => {
    const ctx = contextOf({ backstores: [twinFileio], luns: [] }, null, base)
    const refused = await lunNameFreeGate('gtdup')(
      // This branch reads only `state`; the target being added is not its subject.
      { target: { iqn: MODEL_IQN, luns: [] } as unknown as IscsiTargetDetail, state: { ctx, targets: [] } },
      undefined as never,
    )
    assert.ok(refused)
    assert.equal(refused.reason, 'name-taken')
    assert.match(refused.message, /A backstore named 'gtdup' exists on this node and no LUN maps it/)
  })
})

describe('each side of the join looks its backstore up with its OWN reference (review of own.4 N4)', () => {
  const E_IQN = 'iqn.2026-11.test.gtdup:sides'
  const base = { iqn: E_IQN, tag: 1, backstores: [], luns: [] }
  const LOOP = '/dev/loop7'
  const SIDE_IMG = '/var/tmp/review-x.img'

  // No name sits under two plugins here. The backstore `x` was re-created
  // under the other plugin after the last save: live it is a block device,
  // the saved file still maps LUN 0 to the fileio object of that name.
  it('a live block LUN whose saved LUN names the fileio object of the same name: the path change is still reported', async () => {
    const ctx = contextOf(
      { backstores: [{ name: 'x', plugin: 'block', dev: LOOP, wwn: BLOCK_WWN }], luns: [{ iqn: E_IQN, tag: 1, index: 0, backstore: 'x', plugin: 'block' }] },
      { backstores: [{ name: 'x', plugin: 'fileio', dev: SIDE_IMG, wwn: FILEIO_WWN }], luns: [{ iqn: E_IQN, tag: 1, index: 0, backstore: 'x', plugin: 'fileio' }] },
      base,
    )
    const targets = await buildIscsiTargets(ctx)
    const lun = targets[0]!.luns[0]!
    assert.equal(lun.present, true)
    assert.equal(lun.backingPath, LOOP)
    const changed = computeIscsiHealth(ctx, targets).foreignChanges.filter(c => c.kind === 'backing-path-changed')
    assert.equal(changed.length, 1, JSON.stringify(changed))
    assert.match(changed[0]!.detail, /is serving \/dev\/loop7 but the saved configuration says \/var\/tmp\/review-x\.img/)
  })

  // A live LUN whose link could not name its backstore (both parts null, as
  // `parseLunSymlinkTarget` answers a malformed target). ONE live backstore
  // carries the name the saved LUN gives, so that one is the LUN's: the saved
  // LUN's plugin says which SAVED object is meant, never which live one.
  it('a live LUN with an unreadable link and ONE live backstore of the saved name: the row is that live backstore, not a missing one', async () => {
    const ctx = contextOf(
      { backstores: [{ name: 'gtdup', plugin: 'block', dev: DEV, wwn: BLOCK_WWN }], luns: [{ iqn: E_IQN, tag: 1, index: 0, backstore: 'gtdup', plugin: 'block' }] },
      { backstores: [{ name: 'gtdup', plugin: 'fileio', dev: IMG, wwn: FILEIO_WWN }], luns: [{ iqn: E_IQN, tag: 1, index: 0, backstore: 'gtdup', plugin: 'fileio' }] },
      base,
    )
    const liveLun = ctx.live.targets[0]!.tpgs[0]!.luns[0]!
    liveLun.backstoreName = null
    liveLun.plugin = null
    const lun = (await buildIscsiTargets(ctx))[0]!.luns[0]!
    assert.equal(lun.present, true)
    assert.equal(lun.plugin, 'block')
    assert.equal(lun.backingPath, DEV)
    assert.equal(lun.serial, BLOCK_WWN)
  })

  it('the same unreadable link with TWIN live backstores: not resolved, nothing picked', async () => {
    const ctx = contextOf(
      {
        backstores: [{ name: 'gtdup', plugin: 'block', dev: DEV, wwn: BLOCK_WWN }, { name: 'gtdup', plugin: 'fileio', dev: IMG, wwn: FILEIO_WWN }],
        luns: [{ iqn: E_IQN, tag: 1, index: 0, backstore: 'gtdup', plugin: 'block' }],
      },
      null,
      base,
    )
    const liveLun = ctx.live.targets[0]!.tpgs[0]!.luns[0]!
    liveLun.backstoreName = null
    liveLun.plugin = null
    const lun = (await buildIscsiTargets(ctx))[0]!.luns[0]!
    assert.equal(lun.backingPath, '')
    assert.equal(lun.serial, null)
  })
})
