import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseFindmnt } from '../../parsers/findmnt.js'
import { describeLive, liveAtTarget, specMatchesLive } from '../mount-match.js'

/**
 * ident.4 (c)/(e): "is what is mounted at the target what is configured
 * there?" — over the REAL findmnt captures (fixtures/mounts, ground truth
 * 2026-07-18) wherever a capture has the shape.
 */

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures/mounts')
const capture = (name: string) => parseFindmnt(readFileSync(join(FIXTURES, name), 'utf8'))

describe('mount-match (ident.4)', () => {
  it('the captured CIFS mount matches its fstab spec; a different share or a local disk does not', () => {
    const live = liveAtTarget(capture('findmnt-cifs.json'), '/mnt/anas-cifs')
    assert.ok(live.real)
    assert.ok(specMatchesLive({ spec: '//127.0.0.1/anastest', fstype: 'cifs' }, live.real))
    assert.ok(specMatchesLive({ spec: '//127.0.0.1/ANASTEST/', fstype: 'cifs' }, live.real), 'share names are case-insensitive; trailing slash')
    assert.ok(!specMatchesLive({ spec: '//127.0.0.1/other', fstype: 'cifs' }, live.real))
    assert.ok(!specMatchesLive({ spec: '//127.0.0.1/anastest', fstype: 'nfs' }, live.real))
  })

  it('the captured NFS mount (kernel nfs4) matches an fstab `nfs` line', () => {
    const live = liveAtTarget(capture('findmnt-nfs.json'), '/mnt/anas-nfs')
    assert.ok(live.real)
    assert.ok(specMatchesLive({ spec: '127.0.0.1:/srv/nfs/export1', fstype: 'nfs' }, live.real))
    assert.ok(specMatchesLive({ spec: '127.0.0.1:/srv/nfs/export1/', fstype: 'nfs4' }, live.real))
    assert.ok(!specMatchesLive({ spec: '127.0.0.1:/srv/nfs/export2', fstype: 'nfs' }, live.real))
  })

  it('an automount target: the placeholder is "armed", the stacked real mount is what matches', () => {
    const live = liveAtTarget(capture('findmnt-automount-mounted.json'), '/mnt/anas-auto')
    assert.equal(live.armed, true)
    assert.equal(live.real?.fstype, 'nfs4')
    const armed = liveAtTarget(capture('findmnt-automount-armed.json'), '/mnt/anas-auto')
    assert.equal(armed.armed, true)
    assert.equal(armed.real, undefined)
  })

  it('a local disk at a CIFS target is a mismatch, and is named by source and type', () => {
    const node = { target: '/mnt/media', source: '/dev/loop3', fstype: 'ext4', options: 'rw' }
    assert.ok(!specMatchesLive({ spec: '//nas/media', fstype: 'cifs' }, node))
    assert.equal(describeLive(node), '/dev/loop3 (ext4)')
  })

  it('a tag/device spec compares the fstype only; auto/none (bind) compare nothing; zfs compares the dataset', () => {
    const ext4 = { target: '/data', source: '/dev/sdb1', fstype: 'ext4', options: 'rw' }
    assert.ok(specMatchesLive({ spec: 'UUID=1234', fstype: 'ext4' }, ext4))
    assert.ok(!specMatchesLive({ spec: 'UUID=1234', fstype: 'xfs' }, ext4))
    assert.ok(specMatchesLive({ spec: '/srv/a', fstype: 'none' }, ext4))
    assert.ok(specMatchesLive({ spec: 'UUID=1234', fstype: 'auto' }, ext4))
    const zfs = { target: '/tank/a', source: 'tank/a', fstype: 'zfs', options: 'rw' }
    assert.ok(specMatchesLive({ spec: 'tank/a', fstype: 'zfs' }, zfs))
    assert.ok(!specMatchesLive({ spec: 'tank/b', fstype: 'zfs' }, zfs))
  })

  it('an NTFS line is one family (ntfs / ntfs-3g / ntfs3), and the captured fuseblk row matches it', () => {
    // Captured: `mount -t ntfs-3g /dev/loop0 /mnt/gtfuse` is reported by the
    // kernel as fuseblk, never as the fstab type (fixtures/mounts/
    // findmnt-fuseblk-ntfs3g.json; provenance in fixtures/mounts/NOTES.md).
    const fuseblk = liveAtTarget(capture('findmnt-fuseblk-ntfs3g.json'), '/mnt/gtfuse').real
    assert.ok(fuseblk)
    assert.equal(fuseblk.fstype, 'fuseblk')
    assert.ok(specMatchesLive({ spec: '/dev/loop0', fstype: 'ntfs-3g' }, fuseblk))
    assert.ok(specMatchesLive({ spec: '/dev/loop0', fstype: 'ntfs' }, fuseblk))
    // The in-kernel ntfs3 driver reports `ntfs3`; an `ntfs` line is its family.
    const ntfs3 = { target: '/mnt/gtfuse', source: '/dev/loop0', fstype: 'ntfs3', options: 'rw' }
    assert.ok(specMatchesLive({ spec: '/dev/loop0', fstype: 'ntfs' }, ntfs3))
    assert.ok(!specMatchesLive({ spec: '/dev/loop0', fstype: 'ext4' }, ntfs3))
  })

  it('a live FUSE type matches nothing but the same type written the same way (uncaptured)', () => {
    // A `fuseblk` row belongs to the ntfs family and to no other; a
    // `fuse.<name>` row is TYPED here, not captured, and names the driver, so
    // only a configured type spelled identically matches it. A `fuse` line
    // with an X# spec, exfat and glusterfs are mismatches until captured.
    const live = (fstype: string) => ({ target: '/mnt/x', source: 'x', fstype, options: 'rw' })
    const configured = [
      { spec: '//nas/media', fstype: 'cifs' },
      { spec: 'nas:/export', fstype: 'nfs' },
      { spec: 'tank/enc', fstype: 'zfs' },
      { spec: 'UUID=1234', fstype: 'ext4' },
      { spec: 'UUID=1234', fstype: 'xfs' },
    ]
    for (const fstype of ['fuseblk', 'fuse.sshfs', 'fuse.rclone', 'fuse.mergerfs', 'fuse']) {
      for (const c of configured)
        assert.ok(!specMatchesLive(c, live(fstype)), `${c.fstype} line vs live ${fstype}`)
    }
    // The captured ntfs case is the only FUSE acceptance: an ntfs line against
    // a different FUSE type is a mismatch too.
    assert.ok(!specMatchesLive({ spec: 'UUID=1234', fstype: 'ntfs' }, live('fuse.sshfs')))
    assert.ok(!specMatchesLive({ spec: 'UUID=1234', fstype: 'ntfs' }, live('fuse.rclone')))
    // The fold-1 pin: a `fuse` line with an X# spec vs a fuse.mergerfs row is
    // NOT a match (uncaptured - mergerfs was never captured).
    assert.ok(!specMatchesLive({ spec: 'disk1:disk2', fstype: 'fuse' }, live('fuse.mergerfs')))
    assert.ok(!specMatchesLive({ spec: 'UUID=1234', fstype: 'exfat' }, live('fuseblk')))
    // A line WRITTEN as fuseblk is the same type as its live row: it matched
    // before the ntfs rule and must keep matching (third review, D-r3-1).
    assert.ok(specMatchesLive({ spec: 'ntfs-3g#/dev/sdb1', fstype: 'fuseblk' }, live('fuseblk')))
    assert.ok(!specMatchesLive({ spec: 'gl1:/vol', fstype: 'glusterfs' }, live('fuse.glusterfs')))
    // The one that still matches: the identical type on both sides.
    assert.ok(specMatchesLive({ spec: 'user@host:/srv', fstype: 'fuse.sshfs' }, live('fuse.sshfs')))
  })

  it('the top of a stack is what counts (what umount would take off)', () => {
    const nodes = [
      { target: '/mnt/x', source: '//nas/x', fstype: 'cifs', options: 'rw' },
      { target: '/mnt/x', source: '/dev/loop1', fstype: 'ext4', options: 'rw' },
    ]
    assert.equal(liveAtTarget(nodes, '/mnt/x').real?.source, '/dev/loop1')
  })
})
