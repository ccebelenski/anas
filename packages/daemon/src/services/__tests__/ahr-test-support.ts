import type { AhrPool } from '@anas/shared'
import type { AhrTopology } from '../ahr-topology.js'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MockExecutor } from '../../executor/mock.js'
import { btrfsUsageArgs } from '../../parsers/btrfs-usage.js'
import { LVS_ARGS, PVS_ARGS, VGS_ARGS } from '../../parsers/lvm-report.js'
import { mdadmDetailExportArgs } from '../../parsers/mdadm-detail.js'
import { MDSTAT_CAT_ARGS } from '../../parsers/mdstat.js'
import { AHR_FINDMNT_ARGS, AHR_LSBLK_ARGS } from '../ahr-topology.js'

/**
 * Shared AHR test worlds (ahr.r1): the healthy `ahr0` executor and the
 * two-pool world built as its child — `ahr0` plus `bulk` (one band md125 =
 * bulk-r1, one PV, one LV, mounted) and a foreign md40 beside them. The
 * topology suite and the route suite both read these same bytes, so the two
 * cannot describe the same node differently.
 *
 * NOT a `*.test.ts` file: the test glob ignores it; it is a helper module.
 */

const __dirname = dirname(fileURLToPath(import.meta.url))
const fixturesDir = join(__dirname, '../../fixtures/ahr')

export function loadFixture(name: string): string {
  return readFileSync(join(fixturesDir, name), 'utf-8')
}

export function ok(stdout: string) {
  return { stdout, stderr: '', exitCode: 0 }
}

/** A minimal READABLE AHR topology carrying just the pools a classification asks about (ahr.r1 step 3 — the iSCSI ownership input is the topology). */
export function ahrTopologyOf(pools: [name: string, mountpoint: string][]): AhrTopology {
  return {
    pools: pools.map(([name, mountpoint]) => ({ name, mountpoint } as unknown as AhrPool)),
    unreadable: [],
    strays: [],
    mountsKnown: true,
    notAssembled: [],
  }
}

/** The stage-0 phase-A pool `ahr0`, healthy and mounted. */
export function healthyExecutor(overrides?: { mdstat?: string, findmnt?: string, lsblk?: string, byId?: string }): MockExecutor {
  const mock = new MockExecutor()
  mock.addFixture({ command: '/usr/bin/cat', args: MDSTAT_CAT_ARGS, result: ok(overrides?.mdstat ?? loadFixture('mdstat-clean.txt')) })
  mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md127'), result: ok(loadFixture('mdadm-export-r1.txt')) })
  mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md126'), result: ok(loadFixture('mdadm-export-r2.txt')) })
  mock.addFixture({ command: '/usr/bin/lsblk', args: AHR_LSBLK_ARGS, result: ok(overrides?.lsblk ?? loadFixture('lsblk-ahr0.json')) })
  mock.addFixture({ command: '/usr/bin/ls', args: ['-la', '/dev/disk/by-id/'], result: ok(overrides?.byId ?? loadFixture('disk-by-id-ahr.txt')) })
  mock.addFixture({ command: '/usr/sbin/vgs', args: VGS_ARGS, result: ok(loadFixture('lvm-vgs.json')) })
  // cr3 AHR-CORE-M5: pvs answers (no rows, what an unanswered pvs used to read as) — an unanswered one now makes the AHR topology unreadable.
  mock.addFixture({ command: '/usr/sbin/pvs', result: { stdout: JSON.stringify({ report: [{ pv: [] }] }), stderr: '', exitCode: 0 } })
  mock.addFixture({ command: '/usr/sbin/lvs', args: LVS_ARGS, result: ok(loadFixture('lvm-lvs.json')) })
  mock.addFixture({ command: '/usr/bin/findmnt', args: AHR_FINDMNT_ARGS, result: ok(overrides?.findmnt ?? loadFixture('findmnt-ahr0.json')) })
  mock.addFixture({ command: '/usr/bin/btrfs', args: btrfsUsageArgs('/mnt/anas-ahr/ahr0'), result: ok(loadFixture('btrfs-usage.txt')) })
  return mock
}

// ---- the two-pool world ----------------------------------------------------

export const BULK_UUID = '11111111:22222222:33333333:44444444'
export const FOREIGN_UUID = '99999999:88888888:77777777:66666666'
export const TWO_POOL_INJECTED = 'injected by the w2b node pass'

/** ANAS's own record says `bulk` has a band; the pin makes its unread band a KNOWN pool's. */
export const TWO_POOL_CONF = `ARRAY /dev/md/bulk-r1 metadata=1.2 UUID=${BULK_UUID}\n`

/** mdstat-clean + bulk's band md125 + the foreign md40. */
const TWO_POOL_MDSTAT = loadFixture('mdstat-clean.txt').replace('unused devices: <none>', [
  'md125 : active raid1 sdf1[1] sde1[0]',
  '      1048576 blocks super 1.2 [2/2] [UU]',
  '',
  'md40 : active raid1 sdy1[1] sdx1[0]',
  '      1048576 blocks super 1.2 [2/2] [UU]',
  '',
  'unused devices: <none>',
].join('\n'))

function exportOf(devName: string, uuid: string): string {
  return `MD_LEVEL=raid1\nMD_DEVICES=2\nMD_METADATA=1.2\nMD_UUID=${uuid}\nMD_DEVNAME=${devName}\n`
}

export function detailFails(dev: string) {
  return { stdout: '', stderr: `mdadm: cannot open /dev/${dev}: ${TWO_POOL_INJECTED}`, exitCode: 1 }
}

/** One raw row of a captured report, spread into a fixture — never re-typed. */
export function rawRows(fixture: string, key: 'vg' | 'lv' | 'pv'): Record<string, string>[] {
  return JSON.parse(loadFixture(fixture)).report[0][key] as Record<string, string>[]
}

export function twoPoolFindmnt(): string {
  const table = JSON.parse(loadFixture('findmnt-ahr0.json')) as { filesystems: Record<string, string>[] }
  const poolFs = table.filesystems.find(fs => fs.target.startsWith('/mnt/anas-ahr/'))
  if (poolFs === undefined)
    throw new Error('findmnt-ahr0.json carries no pool filesystem')
  return JSON.stringify({
    filesystems: [...table.filesystems, { ...poolFs, target: '/mnt/anas-ahr/bulk', source: '/dev/mapper/bulk-bulk--vol' }],
  })
}

/** The two-pool world with `broken` (or neither) failing its --detail. */
export function twoPoolExecutor(broken: 'md125' | 'md40' | ''): MockExecutor {
  const mock = healthyExecutor({ mdstat: TWO_POOL_MDSTAT, findmnt: twoPoolFindmnt() })
  mock.addFixture({
    command: '/usr/sbin/mdadm',
    args: mdadmDetailExportArgs('/dev/md125'),
    result: broken === 'md125' ? detailFails('md125') : ok(exportOf('bulk-r1', BULK_UUID)),
  })
  mock.addFixture({
    command: '/usr/sbin/mdadm',
    args: mdadmDetailExportArgs('/dev/md40'),
    result: broken === 'md40' ? detailFails('md40') : ok(exportOf('backup40', FOREIGN_UUID)),
  })
  mock.prependFixture({
    command: '/usr/sbin/vgs',
    args: VGS_ARGS,
    result: ok(JSON.stringify({ report: [{ vg: [...rawRows('lvm-vgs.json', 'vg'), { ...rawRows('lvm-vgs.json', 'vg')[0], vg_name: 'bulk', pv_count: '1' }] }], log: [] })),
  })
  mock.prependFixture({
    command: '/usr/sbin/lvs',
    args: LVS_ARGS,
    result: ok(JSON.stringify({ report: [{ lv: [...rawRows('lvm-lvs.json', 'lv'), { ...rawRows('lvm-lvs.json', 'lv')[0], lv_name: 'bulk-vol', vg_name: 'bulk' }] }], log: [] })),
  })
  // The parent answers pvs with NO rows (the cr3 M5 shape); the two-pool
  // world answers with the captured ahr0 rows plus bulk's band PV — and
  // passing PVS_ARGS makes the exact-args match win over the parent's
  // command-only fixture.
  mock.prependFixture({
    command: '/usr/sbin/pvs',
    args: [...PVS_ARGS],
    result: ok(JSON.stringify({ report: [{ pv: [...rawRows('lvm-pvs.json', 'pv'), { ...rawRows('lvm-pvs.json', 'pv')[0], pv_name: '/dev/md125', vg_name: 'bulk' }] }], log: [] })),
  })
  return mock
}

/**
 * No AHR array readable at all: a readable foreign md33 beside an unread
 * md40, an empty LVM and no mounts — the world in which rows 6-9 still need
 * the shared reads (a pinned pool could be the only name it can answer).
 */
export function noAhrArrayExecutor(): MockExecutor {
  const mock = new MockExecutor()
  mock.addFixture({
    command: '/usr/bin/cat',
    args: MDSTAT_CAT_ARGS,
    result: ok([
      'Personalities : [raid1] ',
      'md33 : active raid1 sdy1[1] sdx1[0]',
      '      1048576 blocks super 1.2 [2/2] [UU]',
      '',
      'md40 : active raid1 sdz1[1] sdw1[0]',
      '      1048576 blocks super 1.2 [2/2] [UU]',
      '',
      'unused devices: <none>',
    ].join('\n')),
  })
  mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md33'), result: ok(exportOf('backup33', FOREIGN_UUID)) })
  mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md40'), result: detailFails('md40') })
  mock.addFixture({ command: '/usr/bin/lsblk', args: AHR_LSBLK_ARGS, result: ok('{"blockdevices":[]}') })
  mock.addFixture({ command: '/usr/bin/ls', args: ['-la', '/dev/disk/by-id/'], result: ok('') })
  mock.addFixture({ command: '/usr/sbin/vgs', args: VGS_ARGS, result: ok('{"report":[{"vg":[]}],"log":[]}') })
  mock.addFixture({ command: '/usr/sbin/lvs', args: LVS_ARGS, result: ok('{"report":[{"lv":[]}],"log":[]}') })
  mock.addFixture({ command: '/usr/sbin/pvs', args: PVS_ARGS, result: ok('{"report":[{"pv":[]}],"log":[]}') })
  mock.addFixture({ command: '/usr/bin/findmnt', args: AHR_FINDMNT_ARGS, result: ok('{"filesystems":[]}') })
  return mock
}
