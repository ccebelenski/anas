import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { isVdevRefusal } from '../../services/zfs-vdev-leaf.js'
import { resolveVdev } from '../../services/zfs-vdev-remove.js'
import { lastScrubFromScan, parseLastScrubs, parseScrubScans, parseZpoolStatus, scrubRunningFromScan } from '../zpool-status.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const fixturesDir = join(__dirname, '../../fixtures/zfs')

function loadFixture(name: string) {
  return JSON.parse(readFileSync(join(fixturesDir, name), 'utf-8'))
}

describe('parseZpoolStatus', () => {
  it('parses ONLINE mirror pool with spare', () => {
    const result = parseZpoolStatus(loadFixture('zpool-status-online.json'))
    assert.equal(result.length, 1)
    const pool = result[0]
    assert.equal(pool.name, 'testpool')
    assert.equal(pool.state, 'ONLINE')
    assert.equal(pool.errorCount, 0)
    assert.equal(pool.health, undefined)

    // Data group — two mirrors
    const dataGroup = pool.vdevGroups.find(g => g.role === 'data')
    assert.ok(dataGroup)
    assert.equal(dataGroup.vdevs.length, 2)

    const mirror0 = dataGroup.vdevs[0]
    assert.equal(mirror0.name, 'mirror-0')
    assert.equal(mirror0.type, 'mirror')
    assert.equal(mirror0.state, 'ONLINE')
    assert.equal(mirror0.disks.length, 2)

    const mirror1 = dataGroup.vdevs[1]
    assert.equal(mirror1.name, 'mirror-1')
    assert.equal(mirror1.disks.length, 2)

    // Spare group
    const spareGroup = pool.vdevGroups.find(g => g.role === 'spare')
    assert.ok(spareGroup)
    assert.equal(spareGroup.vdevs[0].disks.length, 1)
    assert.equal(spareGroup.vdevs[0].disks[0].state, 'AVAIL')
  })

  it('parses ONLINE pool with finished scrub', () => {
    const result = parseZpoolStatus(loadFixture('zpool-status-online.json'))
    const pool = result[0]
    assert.ok(pool.scan)
    assert.equal(pool.scan.function, 'SCRUB')
    assert.equal(pool.scan.state, 'FINISHED')
    assert.ok(pool.scan.finishedAt)
    assert.ok(pool.scan.startedAt)
    assert.equal(pool.scan.errors, 0)
    assert.equal(pool.scan.percentComplete, 100)
  })

  it('parses fresh ONLINE pool (no scan)', () => {
    const result = parseZpoolStatus(loadFixture('zpool-status-online-fresh.json'))
    const pool = result[0]
    assert.equal(pool.scan, null)
  })

  it('parses DEGRADED pool with OFFLINE disk', () => {
    const result = parseZpoolStatus(loadFixture('zpool-status-degraded.json'))
    const pool = result[0]
    assert.equal(pool.state, 'DEGRADED')
    assert.ok(pool.health)
    assert.ok(pool.health.status.includes('taken offline'))

    const mirror = pool.vdevGroups[0].vdevs[0]
    assert.equal(mirror.state, 'DEGRADED')

    const offlineDisk = mirror.disks.find(d => d.state === 'OFFLINE')
    assert.ok(offlineDisk)
    assert.equal(offlineDisk.id, 'scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT2')
  })

  it('parses DEGRADED pool with REMOVED disk', () => {
    const result = parseZpoolStatus(loadFixture('zpool-status-degraded-removed.json'))
    const pool = result[0]
    assert.equal(pool.state, 'DEGRADED')

    const removedDisk = pool.vdevGroups[0].vdevs[0].disks.find(d => d.state === 'REMOVED')
    assert.ok(removedDisk)
  })

  it('parses SUSPENDED pool with errors', () => {
    const result = parseZpoolStatus(loadFixture('zpool-status-suspended.json'))
    const pool = result[0]
    assert.equal(pool.state, 'SUSPENDED')
    assert.equal(pool.errorCount, 4)
    assert.ok(pool.health)
    assert.ok(pool.health.msgId)
    assert.ok(pool.health.moreInfo)

    // Verify non-zero error counts on disks
    const mirror = pool.vdevGroups[0].vdevs[0]
    assert.ok(mirror.writeErrors > 0)
    const disk1 = mirror.disks.find(d => d.id === 'scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT1')
    assert.ok(disk1)
    assert.ok(disk1.readErrors > 0 || disk1.writeErrors > 0)
  })

  it('parses pool with standing-by spare', () => {
    const result = parseZpoolStatus(loadFixture('zpool-status-with-spare.json'))
    const pool = result[0]
    assert.equal(pool.state, 'ONLINE')

    // Should have data group + spare group
    const dataGroup = pool.vdevGroups.find(g => g.role === 'data')
    const spareGroup = pool.vdevGroups.find(g => g.role === 'spare')
    assert.ok(dataGroup)
    assert.ok(spareGroup)
    assert.equal(spareGroup.vdevs[0].disks.length, 1)
    assert.equal(spareGroup.vdevs[0].disks[0].id, 'scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT3')
  })

  it('parses pool with activated spare', () => {
    const result = parseZpoolStatus(loadFixture('zpool-status-spare-active.json'))
    const pool = result[0]
    assert.equal(pool.state, 'DEGRADED')

    // Spare group should show INUSE
    const spareGroup = pool.vdevGroups.find(g => g.role === 'spare')
    assert.ok(spareGroup)
    const spareDisk = spareGroup.vdevs[0].disks[0]
    assert.equal(spareDisk.state, 'INUSE')

    // Data group should have the spare-1 virtual vdev
    const dataGroup = pool.vdevGroups.find(g => g.role === 'data')
    assert.ok(dataGroup)
    const mirror = dataGroup.vdevs[0]
    // Mirror contains spare-1 vdev which has the replaced + spare disks
    assert.ok(mirror.disks.length >= 2)
  })

  it('parses verbose (-v) error details', () => {
    const result = parseZpoolStatus(loadFixture('zpool-status-suspended-verbose.json'))
    const pool = result[0]
    assert.equal(pool.errorCount, 4)
    // A suspended pool's `errlist` is the errno STRING, not a list (cr5.zv):
    // the model says the list could not be read, and carries ZFS's reason.
    assert.deepEqual(pool.errorList, { kind: 'unavailable', reason: 'Resource temporarily unavailable' })
  })

  it('parses ONLINE raidz pool', () => {
    const result = parseZpoolStatus(loadFixture('zpool-status-raidz.json'))
    const pool = result[0]
    assert.equal(pool.name, 'testpool-rz')
    assert.equal(pool.state, 'ONLINE')

    const raidz = pool.vdevGroups[0].vdevs[0]
    assert.equal(raidz.type, 'raidz')
    assert.equal(raidz.disks.length, 3)
  })

  it('parses DEGRADED raidz pool', () => {
    const result = parseZpoolStatus(loadFixture('zpool-status-raidz-degraded.json'))
    const pool = result[0]
    assert.equal(pool.state, 'DEGRADED')

    const raidz = pool.vdevGroups[0].vdevs[0]
    assert.equal(raidz.state, 'DEGRADED')
    const removedDisk = raidz.disks.find(d => d.state === 'REMOVED')
    assert.ok(removedDisk)
  })

  it('parses pool with in-progress scrub', () => {
    const result = parseZpoolStatus(loadFixture('zpool-status-scrubbing.json'))
    const pool = result[0]
    assert.ok(pool.scan)
    assert.equal(pool.scan.function, 'SCRUB')
    assert.equal(pool.scan.state, 'SCANNING')
    assert.equal(pool.scan.finishedAt, null)
    assert.ok(pool.scan.totalBytes > 0)
  })

  it('parses pool with finished resilver', () => {
    const result = parseZpoolStatus(loadFixture('zpool-status-resilvering.json'))
    const pool = result[0]
    assert.ok(pool.scan)
    assert.equal(pool.scan.function, 'RESILVER')
    assert.equal(pool.scan.state, 'FINISHED')
  })

  it('outputs validate against PoolDetail schema (structural spot-check)', () => {
    // Verify key fields match the expected types from PoolDetail
    const fixtures = [
      'zpool-status-online.json',
      'zpool-status-degraded.json',
      'zpool-status-suspended.json',
      'zpool-status-raidz.json',
    ]
    for (const f of fixtures) {
      const pools = parseZpoolStatus(loadFixture(f))
      for (const pool of pools) {
        assert.equal(typeof pool.name, 'string')
        assert.ok(pool.name.length > 0)
        assert.equal(typeof pool.state, 'string')
        assert.equal(typeof pool.guid, 'string')
        assert.equal(typeof pool.errorCount, 'number')
        assert.ok(Array.isArray(pool.vdevGroups))
        for (const group of pool.vdevGroups) {
          assert.equal(typeof group.role, 'string')
          for (const vdev of group.vdevs) {
            assert.equal(typeof vdev.name, 'string')
            assert.equal(typeof vdev.type, 'string')
            for (const disk of vdev.disks) {
              assert.equal(typeof disk.id, 'string')
              assert.equal(typeof disk.readErrors, 'number')
            }
          }
        }
      }
    }
  })

  // GitHub #66: ZFS 2.x reports logs, l2cache, spares, special and dedup as
  // POOL-LEVEL sections beside the vdev tree. The parser read only l2cache
  // (and declared spares), so log, special and dedup vdevs never reached
  // vdevGroups. Ground truth captured on the stunt node (ZFS 2.4.4): one
  // pool, six classes, one partition each.
  it('parses all six vdev classes from the pool-level sections, in fixed order', () => {
    const result = parseZpoolStatus(loadFixture('zpool-status-all-vdev-classes-2.4.4.json'))
    assert.equal(result.length, 1)
    const pool = result[0]
    assert.equal(pool.name, 'gt66')

    // Fixed group order whatever the JSON key order: data, log, cache,
    // spare, special, dedup.
    assert.deepEqual(
      pool.vdevGroups.map(g => g.role),
      ['data', 'log', 'cache', 'spare', 'special', 'dedup'],
    )

    // One single-disk vdev per section, leaf names straight from the capture.
    const leafOf = (role: string) => pool.vdevGroups.find(g => g.role === role)!.vdevs[0].disks[0]
    assert.equal(leafOf('data').id, 'sdb1')
    assert.equal(leafOf('log').id, 'sdb2')
    assert.equal(leafOf('cache').id, 'sdb3')
    assert.equal(leafOf('spare').id, 'sdb4')
    assert.equal(leafOf('special').id, 'sdb5')
    assert.equal(leafOf('dedup').id, 'sdb6')

    // The vdev carries the entry's own state — a bare kernel name is listed
    // as-is (no by-id to cross-reference), the spare's state is what the JSON
    // says (AVAIL), not a normalised ONLINE.
    assert.equal(pool.vdevGroups.find(g => g.role === 'log')!.vdevs[0].state, 'ONLINE')
    assert.equal(leafOf('log').state, 'ONLINE')
    assert.equal(pool.vdevGroups.find(g => g.role === 'spare')!.vdevs[0].state, 'AVAIL')
    assert.equal(leafOf('spare').state, 'AVAIL')
  })

  it('parses a mirrored log section as one mirror vdev with its leaves', () => {
    const result = parseZpoolStatus(loadFixture('zpool-status-mirrored-log-partitions-2.4.4.json'))
    assert.equal(result.length, 1)
    const pool = result[0]
    assert.equal(pool.name, 'gtbackup')

    // data + log + cache — no spares/special/dedup sections in this capture.
    assert.deepEqual(
      pool.vdevGroups.map(g => g.role),
      ['data', 'log', 'cache'],
    )

    // The mirror-N entry is ONE vdev of that type, its children as disks.
    const logGroup = pool.vdevGroups.find(g => g.role === 'log')!
    assert.equal(logGroup.vdevs.length, 1)
    const logVdev = logGroup.vdevs[0]
    assert.equal(logVdev.name, 'mirror-4')
    assert.equal(logVdev.type, 'mirror')
    assert.equal(logVdev.state, 'ONLINE')
    assert.deepEqual(logVdev.disks.map(d => d.id), ['sdb1', 'sdb2'])

    // The bare cache leaf keeps the single-disk vdev shape.
    const cacheGroup = pool.vdevGroups.find(g => g.role === 'cache')!
    assert.equal(cacheGroup.vdevs.length, 1)
    assert.equal(cacheGroup.vdevs[0].disks[0].id, 'sdb3')
    assert.equal(cacheGroup.vdevs[0].disks[0].state, 'ONLINE')
  })

  // THE SHAPE of a section holding more than one bare leaf. Every consumer
  // keys a vdev by `v.name` (the pool-detail bays, the attach/replace map, the
  // remove dialog), so N leaves must not become N vdevs all called `cache` —
  // they fold into ONE container vdev named after the section, the shape 0.3.4
  // produced. Ground truth: the stunt-node fixture's `up-multi` shape (ZFS
  // 2.4.4 / PVE 9.2.20, 2026-09-24) — one data leaf, two cache leaves, two
  // spares, all of them by-id PARTITIONS of one disk.
  it('folds a section\'s bare leaves into ONE container vdev named after the section', () => {
    const result = parseZpoolStatus(loadFixture('zpool-status-multi-cache-spare-2.4.4.json'))
    const pool = result[0]
    assert.equal(pool.name, 'gtvdev')
    assert.deepEqual(pool.vdevGroups.map(g => g.role), ['data', 'log', 'cache', 'spare'])

    const cache = pool.vdevGroups.find(g => g.role === 'cache')!
    assert.equal(cache.vdevs.length, 1)
    assert.equal(cache.vdevs[0].name, 'cache')
    assert.deepEqual(
      cache.vdevs[0].disks.map(d => d.path),
      [
        '/dev/disk/by-id/scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT9-part3',
        '/dev/disk/by-id/scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT9-part6',
      ],
    )

    const spare = pool.vdevGroups.find(g => g.role === 'spare')!
    assert.equal(spare.vdevs.length, 1)
    assert.equal(spare.vdevs[0].name, 'spares')
    assert.equal(spare.vdevs[0].disks.length, 2)
    // A container reports the worst state of its leaves; both spares are AVAIL.
    assert.equal(spare.vdevs[0].state, 'AVAIL')

    // The single log leaf takes the same container shape — one entry, one
    // container, so the single- and multi-leaf cases never diverge.
    const log = pool.vdevGroups.find(g => g.role === 'log')!
    assert.equal(log.vdevs.length, 1)
    assert.equal(log.vdevs[0].name, 'logs')
    assert.equal(log.vdevs[0].disks.length, 1)

    // Every leaf is a PARTITION of the same disk, so the whole-disk identity
    // the parser derives is the same string for all of them — the layout that
    // makes `disk.id` an ambiguous way to name a leaf (GitHub #66).
    const ids = new Set(pool.vdevGroups.flatMap(g => g.vdevs.flatMap(v => v.disks.map(d => d.id))))
    assert.deepEqual([...ids], ['scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT9'])
  })

  // A leaf ZFS can no longer open reports NEITHER `devid` NOR a by-id `path` —
  // only the name `zpool status` prints. The identity (`id`) has its `-partN`
  // stripped to name the DISK, so synthesizing the fallback path from it gave
  // every partition of one device the SAME path: `zpool status`'s own
  // `ata-SSD-part1` matched nothing, and a remove/replace token would have
  // named the whole disk (vdevs.1 fix batch 2).
  it('an UNAVAIL leaf with only a name keeps the partition in its fallback path', () => {
    const status = {
      pools: {
        tank: {
          name: 'tank',
          pool_guid: '1',
          state: 'DEGRADED',
          error_count: '0',
          vdevs: {
            tank: {
              name: 'tank',
              vdev_type: 'root',
              state: 'DEGRADED',
              vdevs: {
                'ata-SSD-part1': { name: 'ata-SSD-part1', vdev_type: 'disk', state: 'UNAVAIL' },
                // An EMPTY path is no path at all — it must not become the
                // leaf's device, or a token could be the empty string.
                'ata-SSD-part2': { name: 'ata-SSD-part2', vdev_type: 'disk', state: 'UNAVAIL', path: '' },
              },
            },
          },
        },
      },
    }
    const [pool] = parseZpoolStatus(status)
    const data = pool.vdevGroups.find(g => g.role === 'data')!
    const paths = data.vdevs.flatMap(v => v.disks.map(d => d.path))
    assert.deepEqual(paths, ['/dev/disk/by-id/ata-SSD-part1', '/dev/disk/by-id/ata-SSD-part2'])
    // The IDENTITY still names the disk — that is what cross-references to the
    // Disks list — so the two spellings stay distinct on purpose.
    assert.deepEqual(data.vdevs.flatMap(v => v.disks.map(d => d.id)), ['ata-SSD', 'ata-SSD'])

    // And the leaf is therefore nameable: the token the dialog sends resolves.
    const hit = resolveVdev(pool, 'ata-SSD-part1')
    assert.ok(hit && !isVdevRefusal(hit))
    assert.deepEqual(hit, { role: 'data', vdev: 'ata-SSD-part1', token: '/dev/disk/by-id/ata-SSD-part1' })
    // The stripped id names both partitions and is refused, never guessed at.
    assert.ok(isVdevRefusal(resolveVdev(pool, 'ata-SSD')!))
  })

  // Regression (0.3.4 → the uniform section parser): a pool built on FILES
  // reports `vdev_type: "file"` for its leaves. Reading only `vdev_type ===
  // 'disk'` gave such a cache or spare a vdev with NO disks — invisible in the
  // pool view and unnameable in the remove dialog, though 0.3.4 listed it.
  it('lists a FILE-backed cache and spare — a bare entry is a leaf whatever its type', () => {
    const status = {
      pools: {
        filepool: {
          name: 'filepool',
          pool_guid: '1',
          state: 'ONLINE',
          error_count: '0',
          vdevs: {
            filepool: {
              name: 'filepool',
              vdev_type: 'root',
              state: 'ONLINE',
              vdevs: {
                '/srv/zfs/data0': { name: '/srv/zfs/data0', vdev_type: 'file', path: '/srv/zfs/data0', state: 'ONLINE' },
              },
            },
          },
          l2cache: {
            '/srv/zfs/cache0': { name: '/srv/zfs/cache0', vdev_type: 'file', path: '/srv/zfs/cache0', class: 'l2cache', state: 'ONLINE' },
          },
          spares: {
            '/srv/zfs/spare0': { name: '/srv/zfs/spare0', vdev_type: 'file', path: '/srv/zfs/spare0', state: 'AVAIL' },
          },
        },
      },
    }
    const [pool] = parseZpoolStatus(status as never)

    const cache = pool.vdevGroups.find(g => g.role === 'cache')!
    assert.equal(cache.vdevs.length, 1)
    assert.deepEqual(cache.vdevs[0].disks.map(d => d.path), ['/srv/zfs/cache0'])

    const spare = pool.vdevGroups.find(g => g.role === 'spare')!
    assert.deepEqual(spare.vdevs[0].disks.map(d => d.path), ['/srv/zfs/spare0'])
    assert.equal(spare.vdevs[0].disks[0].state, 'AVAIL')
  })

  // Regression: on a real system `zpool status -jv` reports the leaf `name` as
  // the KERNEL device ("sdb"), which is unstable and must never be the disk's
  // identity. The stable by-id comes from `devid`. If parseDisk used `name`,
  // the disk list could not match pool members to by-id and would class active
  // pool disks as 'available' (a real bug — a user could pick in-use disks).
  it('derives disk id from the stable by-id (devid), never the kernel name', () => {
    const status = {
      pools: {
        tank: {
          name: 'tank',
          vdev_type: 'root',
          pool_guid: '1',
          state: 'ONLINE',
          vdevs: {
            'mirror-0': {
              name: 'mirror-0',
              vdev_type: 'mirror',
              state: 'ONLINE',
              vdevs: {
                // Leaf named by the (unstable) kernel device, with the by-id in devid.
                sdb: {
                  name: 'sdb',
                  vdev_type: 'disk',
                  state: 'ONLINE',
                  path: '/dev/sdb1',
                  devid: 'scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT1-part1',
                },
              },
            },
          },
        },
      },
    }
    const [pool] = parseZpoolStatus(JSON.stringify(status))
    const disk = pool.vdevGroups[0].vdevs[0].disks[0]
    assert.equal(disk.id, 'scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT1')
    assert.notEqual(disk.id, 'sdb')
  })
})

// cr5.zv — `zpool status -jv`'s `errlist` has three shapes (captured, PVE 9.3 /
// zfs-2.4.4-pve1): an ARRAY of damaged paths, a STRING when ZFS could not read
// the list, and absent/null when there are none. The old `errorDetail: string`
// field held two of them without saying which.
describe('parseZpoolStatus — the permanent-error list as a state (cr5.zv)', () => {
  it('an ARRAY of damaged paths is `files`, with the paths in ZFS\'s own order', () => {
    const [pool] = parseZpoolStatus(loadFixture('zpool-status-permanent-errors.json'))
    assert.equal(pool.name, 'zt2')
    assert.equal(pool.errorCount, 297)
    assert.deepEqual(pool.errorList, { kind: 'files', files: ['/zt2/victim1', 'zt2@s1:/victim1'] })
  })

  it('the hurt leaf\'s checksum counter survives; repaired errors do not raise errorCount', () => {
    const [pool] = parseZpoolStatus(loadFixture('zpool-status-checksum-errors.json'))
    assert.equal(pool.state, 'ONLINE')
    assert.equal(pool.errorCount, 0)
    assert.deepEqual(pool.errorList, { kind: 'none' })
    const disk = pool.vdevGroups[0].vdevs[0].disks.find(d => d.id === 'scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT22')
    assert.ok(disk)
    assert.equal(disk.checksumErrors, 392)
  })

  it('a FAULTED leg (aux EXTERNAL) is a leaf state, not an error list', () => {
    const [pool] = parseZpoolStatus(loadFixture('zpool-status-faulted-external.json'))
    assert.equal(pool.state, 'DEGRADED')
    assert.equal(pool.errorCount, 0)
    assert.deepEqual(pool.errorList, { kind: 'none' })
    const faulted = pool.vdevGroups[0].vdevs[0].disks.find(d => d.id === 'scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT22')
    assert.ok(faulted)
    assert.equal(faulted.state, 'FAULTED')
  })

  it('a SUSPENDED pool\'s STRING is `unavailable` with ZFS\'s reason — under both captures', () => {
    for (const file of ['zpool-status-suspended-2.4.4.json', 'zpool-status-suspended-verbose.json']) {
      const [pool] = parseZpoolStatus(loadFixture(file))
      assert.equal(pool.state, 'SUSPENDED', file)
      assert.deepEqual(pool.errorList, { kind: 'unavailable', reason: 'Resource temporarily unavailable' }, file)
    }
  })

  it('a list that holds anything but text is `unavailable`, never paths (review of cr5.zv)', () => {
    const doc = structuredClone(loadFixture('zpool-status-suspended-2.4.4.json')) as unknown as { pools: Record<string, { errlist?: unknown }> }
    for (const pool of Object.values(doc.pools))
      pool.errlist = ['a', 5, null]
    const [pool] = parseZpoolStatus(JSON.stringify(doc))
    assert.deepEqual(pool.errorList, { kind: 'unavailable', reason: 'ZFS printed a damaged-file list that ANAS could not read' })
  })

  it('no errlist at all is `none` — including a suspended capture that carries none', () => {
    for (const file of ['zpool-status-suspended.json', 'zpool-status-online.json']) {
      const [pool] = parseZpoolStatus(loadFixture(file))
      assert.deepEqual(pool.errorList, { kind: 'none' }, file)
    }
  })
})

// The verdict half of the same scan record: what the Scrubs screen reports as
// "last scrub". Every completed form ZFS can print, from the real captures where
// they exist and from the canonical fixture where producing one would mean
// damaging a pool (repairs / errors / cancel — see its `_comment`).
describe('lastScrubFromScan — the completed-pass verdict', () => {
  it('a finished clean scrub: repaired 0, 0 errors, real duration + end date', () => {
    const [pool] = parseZpoolStatus(loadFixture('zpool-status-online.json'))
    const last = lastScrubFromScan(pool.scan)
    assert.ok(last)
    assert.equal(last.function, 'SCRUB')
    assert.equal(last.state, 'FINISHED')
    assert.equal(last.repairedBytes, 0)
    assert.equal(last.errors, 0)
    assert.equal(last.finishedAt, '2026-03-15T02:09:34.000Z')
    // 02:00:00 → 02:09:34 = 9m34s, the "in 00:09:34" ZFS prints.
    assert.equal(last.durationSeconds, 574)
  })

  it('a finished scrub that repaired bytes and found errors reports both', () => {
    const byPool = parseLastScrubs(loadFixture('zpool-status-scrub-verdicts.json'))
    const last = byPool.get('repairpool')
    assert.ok(last)
    assert.equal(last.state, 'FINISHED')
    assert.equal(last.repairedBytes, 1572864) // ZFS `processed` "1.50M"
    assert.equal(last.errors, 2)
    assert.equal(last.durationSeconds, 19391) // 02:00:00 → 07:23:11
  })

  it('a canceled scrub is reported as canceled (a partial pass, not a clean bill)', () => {
    const byPool = parseLastScrubs(loadFixture('zpool-status-scrub-verdicts.json'))
    const last = byPool.get('cancelpool')
    assert.ok(last)
    assert.equal(last.state, 'CANCELED')
    assert.equal(last.errors, 0)
    assert.equal(last.finishedAt, '2026-08-03T02:41:07.000Z')
    assert.equal(last.durationSeconds, 2467)
  })

  it('a finished resilver is reported as a resilver, not a scrub', () => {
    const [pool] = parseZpoolStatus(loadFixture('zpool-status-resilvering.json'))
    const last = lastScrubFromScan(pool.scan)
    assert.ok(last)
    assert.equal(last.function, 'RESILVER')
    assert.equal(last.state, 'FINISHED')
    assert.equal(last.repairedBytes, 18432) // "18K"
  })

  it('a scrub still in progress has no verdict yet → null', () => {
    const [pool] = parseZpoolStatus(loadFixture('zpool-status-scrubbing.json'))
    assert.equal(pool.scan?.state, 'SCANNING')
    assert.equal(lastScrubFromScan(pool.scan), null)
  })

  it('a pool with no scan record ("none requested") → null, never fabricated', () => {
    const [pool] = parseZpoolStatus(loadFixture('zpool-status-online-fresh.json'))
    assert.equal(pool.scan, null)
    assert.equal(lastScrubFromScan(pool.scan), null)
  })

  it('a NONE scan state → null', () => {
    assert.equal(lastScrubFromScan({
      function: 'SCRUB',
      state: 'NONE',
      startedAt: '2026-08-03T02:00:00.000Z',
      finishedAt: '2026-08-03T02:00:00.000Z',
      totalBytes: 0,
      examinedBytes: 0,
      processedBytes: 0,
      errors: 0,
      percentComplete: 0,
    }), null)
  })

  it('an unrecorded start time yields duration 0, not a 56-year scrub', () => {
    const last = lastScrubFromScan({
      function: 'SCRUB',
      state: 'FINISHED',
      // What parseScanStats substitutes when ZFS recorded no start time.
      startedAt: new Date(0).toISOString(),
      finishedAt: '2026-08-03T02:41:07.000Z',
      totalBytes: 0,
      examinedBytes: 0,
      processedBytes: 0,
      errors: 0,
      percentComplete: 0,
    })
    assert.ok(last)
    assert.equal(last.durationSeconds, 0)
  })

  it('parseLastScrubs keys every pool in one status read', () => {
    const byPool = parseLastScrubs(loadFixture('zpool-status-scrub-verdicts.json'))
    assert.deepEqual([...byPool.keys()], ['repairpool', 'cancelpool'])
  })
})

// The OTHER half of the same record (Epic 17 stage 6): while a pass runs there
// is no verdict yet, and the Scrubs screen shows the progress instead of going
// quiet. Same scan record, same single status read — nothing new is executed.
describe('scrubRunningFromScan — the pass in flight', () => {
  it('a running scrub is reported with its function and percent', () => {
    const [pool] = parseZpoolStatus(loadFixture('zpool-status-scrubbing.json'))
    const running = scrubRunningFromScan(pool.scan)
    assert.ok(running)
    assert.equal(running.function, 'SCRUB')
    // examined == to_examine in this capture (a tiny pool caught at the end).
    assert.equal(running.percent, 100)
    // ZFS's scan record carries NO rate and NO time-to-go — we do not invent them.
    assert.equal(running.speedBytesSec, undefined)
    assert.equal(running.etaSeconds, undefined)
  })

  it('a mid-pass scan reports the derived percentage', () => {
    const running = scrubRunningFromScan({
      function: 'SCRUB',
      state: 'SCANNING',
      startedAt: '2026-08-03T02:00:00.000Z',
      finishedAt: null,
      totalBytes: 1000,
      examinedBytes: 432,
      processedBytes: 0,
      errors: 0,
      percentComplete: 43.2,
    })
    assert.deepEqual(running, { function: 'SCRUB', percent: 43.2 })
  })

  it('a running RESILVER is named as one (it is not a scrub, and cannot be stopped)', () => {
    const running = scrubRunningFromScan({
      function: 'RESILVER',
      state: 'SCANNING',
      startedAt: '2026-08-03T02:00:00.000Z',
      finishedAt: null,
      totalBytes: 1000,
      examinedBytes: 100,
      processedBytes: 0,
      errors: 0,
      percentComplete: 10,
    })
    assert.equal(running?.function, 'RESILVER')
  })

  it('nothing to examine → no percent at all (0% would read as a stalled pass)', () => {
    const running = scrubRunningFromScan({
      function: 'SCRUB',
      state: 'SCANNING',
      startedAt: '2026-08-03T02:00:00.000Z',
      finishedAt: null,
      totalBytes: 0,
      examinedBytes: 0,
      processedBytes: 0,
      errors: 0,
      percentComplete: 0,
    })
    assert.deepEqual(running, { function: 'SCRUB' })
  })

  it('a finished pass and a pool with no scan record are both "not running"', () => {
    const [finished] = parseZpoolStatus(loadFixture('zpool-status-online.json'))
    assert.equal(scrubRunningFromScan(finished.scan), null)
    const [fresh] = parseZpoolStatus(loadFixture('zpool-status-online-fresh.json'))
    assert.equal(scrubRunningFromScan(fresh.scan), null)
  })

  it('parseScrubScans reads BOTH halves per pool from one status read', () => {
    // Running: progress, and deliberately no verdict (the previous pass's
    // record is already overwritten — ZFS keeps exactly one).
    const scanning = parseScrubScans(loadFixture('zpool-status-scrubbing.json')).get('testpool-rz')
    assert.equal(scanning?.running?.function, 'SCRUB')
    assert.equal(scanning?.lastScrub, null)

    // Idle: the stage-5 verdict, untouched, and nothing running.
    const verdicts = parseScrubScans(loadFixture('zpool-status-scrub-verdicts.json'))
    assert.deepEqual([...verdicts.keys()], ['repairpool', 'cancelpool'])
    assert.equal(verdicts.get('repairpool')?.running, null)
    assert.equal(verdicts.get('repairpool')?.lastScrub?.errors, 2)
    assert.equal(verdicts.get('cancelpool')?.lastScrub?.state, 'CANCELED')

    // Never scrubbed, never scrubbing: both halves honestly absent.
    const fresh = parseScrubScans(loadFixture('zpool-status-online-fresh.json'))
    assert.deepEqual([...fresh.values()], [{ lastScrub: null, running: null }])
  })
})
