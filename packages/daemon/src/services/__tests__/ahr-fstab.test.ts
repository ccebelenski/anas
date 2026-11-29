import type { SpecOwner } from '../ahr-fstab.js'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { MockExecutor } from '../../executor/mock.js'
import { parseFstab } from '../../parsers/fstab.js'
import { ahrConfiguredLine, ahrPoolLineAt, ahrPoolLines, mountAhrPool, readAhrPoolLine } from '../ahr-fstab.js'

const REALPATH = '/usr/bin/realpath'

/** Register `realpath -e -- <path>` → stdout (exit 0), or a failure (exit 1). */
function resolves(executor: MockExecutor, path: string, node: string): void {
  executor.addFixture({ command: REALPATH, args: ['-e', '--', path], result: { stdout: `${node}\n`, stderr: '', exitCode: 0 } })
}

function unresolvedPath(executor: MockExecutor, path: string): void {
  executor.addFixture({ command: REALPATH, args: ['-e', '--', path], result: { stdout: '', stderr: `realpath: ${path}: No such file or directory`, exitCode: 1 } })
}

const LV = '/dev/tank/tank-vol'
const MP = '/mnt/anas-ahr/tank'

describe('ahrPoolLines — the pool\'s lines by device identity (ruling 2026-11-28)', () => {
  it('a line spelled as the LV only: `own` holds it and no command runs', async () => {
    const executor = new MockExecutor()
    const lines = await ahrPoolLines(executor, `${LV} ${MP} btrfs nofail,subvol=@data 0 0\n`, 'tank')
    assert.deepEqual(lines.own.map(e => e.mountpoint), [MP])
    assert.deepEqual(lines.unresolved, [])
    assert.deepEqual(executor.calls, [], 'the spelling ANAS writes costs no command')
  })

  it('a UUID= line resolving to the pool\'s node is `own` — one LV realpath, one spec realpath', async () => {
    const executor = new MockExecutor()
    resolves(executor, LV, '/dev/dm-0')
    resolves(executor, '/dev/disk/by-uuid/1234-abcd', '/dev/dm-0')
    const lines = await ahrPoolLines(executor, `UUID=1234-abcd ${MP} btrfs noatime,subvol=@data 0 0\n`, 'tank')
    assert.deepEqual(lines.own.map(e => e.spec), ['UUID=1234-abcd'])
    assert.deepEqual(executor.calls.map(c => c.args), [['-e', '--', LV], ['-e', '--', '/dev/disk/by-uuid/1234-abcd']])
  })

  it('the same spec on two lines: still one spec realpath, both lines in file order', async () => {
    const executor = new MockExecutor()
    resolves(executor, LV, '/dev/dm-0')
    resolves(executor, '/dev/disk/by-uuid/1234-abcd', '/dev/dm-0')
    const text = `UUID=1234-abcd ${MP} btrfs subvol=@data 0 0\nUUID=1234-abcd ${MP}-b btrfs subvol=@data 0 0\n`
    const lines = await ahrPoolLines(executor, text, 'tank')
    assert.deepEqual(lines.own.map(e => e.mountpoint), [MP, `${MP}-b`])
    assert.deepEqual(executor.calls.map(c => c.args[2]), [LV, '/dev/disk/by-uuid/1234-abcd'])
  })

  it('a UUID= line that does not resolve is in `unresolved`, never `own`, naming the path', async () => {
    const executor = new MockExecutor()
    resolves(executor, LV, '/dev/dm-0')
    unresolvedPath(executor, '/dev/disk/by-uuid/1234-abcd')
    const lines = await ahrPoolLines(executor, `UUID=1234-abcd ${MP} btrfs defaults 0 0\n`, 'tank')
    assert.deepEqual(lines.own, [])
    assert.equal(lines.unresolved.length, 1)
    assert.equal(lines.unresolved[0].entry.spec, 'UUID=1234-abcd')
    assert.match(lines.unresolved[0].reason, /\/dev\/disk\/by-uuid\/1234-abcd could not be resolved/)
  })

  it('a UUID line of the pool\'s DEVICE is `own` whatever filesystem word it carries (ext4 too) — the filesystem word is not part of the question (operator ruling 2026-11-28)', async () => {
    const executor = new MockExecutor()
    resolves(executor, LV, '/dev/dm-0')
    resolves(executor, '/dev/disk/by-uuid/1234-abcd', '/dev/dm-0')
    const lines = await ahrPoolLines(executor, `UUID=1234-abcd /srv/data ext4 defaults 0 0\n`, 'tank')
    assert.deepEqual(lines.own.map(e => e.spec), ['UUID=1234-abcd'])
    assert.deepEqual(lines.unresolved, [])
    assert.deepEqual(executor.calls.map(c => c.args[2]), [LV, '/dev/disk/by-uuid/1234-abcd'], 'a line that would fail to mount is still the pool\'s line')
  })

  it('ID= names the by-id link (mount(8) documents it): an ID line of the pool\'s device resolves to its node', async () => {
    const executor = new MockExecutor()
    resolves(executor, LV, '/dev/dm-0')
    resolves(executor, '/dev/disk/by-id/dm-uuid-LVM-xyz', '/dev/dm-0')
    const lines = await ahrPoolLines(executor, `ID=dm-uuid-LVM-xyz ${MP} btrfs defaults 0 0\n`, 'tank')
    assert.deepEqual(lines.own.map(e => e.spec), ['ID=dm-uuid-LVM-xyz'])
    assert.deepEqual(executor.calls.map(c => c.args[2]), [LV, '/dev/disk/by-id/dm-uuid-LVM-xyz'])
  })

  it('a tag ANAS does not know (FOO=bar) is `unresolved`, naming the tag, never `other` — and costs no command', async () => {
    const executor = new MockExecutor()
    const lines = await ahrPoolLines(executor, `FOO=bar ${MP} btrfs defaults 0 0\n`, 'tank')
    assert.deepEqual(lines.own, [])
    assert.equal(lines.unresolved.length, 1)
    assert.match(lines.unresolved[0].reason, /FOO/)
    assert.deepEqual(executor.calls, [], 'ANAS cannot see what an unknown tag names, so it asks nothing')
  })

  it('the @snapshots line written with UUID= is never in `own`, even when it resolves to the pool', async () => {
    const executor = new MockExecutor()
    resolves(executor, LV, '/dev/dm-0')
    resolves(executor, '/dev/disk/by-uuid/1234-abcd', '/dev/dm-0')
    const lines = await ahrPoolLines(executor, `UUID=1234-abcd ${MP}-snapshots btrfs ro,subvol=@snapshots 0 0\n`, 'tank')
    assert.deepEqual(lines.own, [])
    assert.deepEqual(lines.unresolved, [])
    // Destroy must find this line by device identity too (its own step), so the
    // spec IS resolved here — the cost this question accepts.
    assert.deepEqual(executor.calls.map(c => c.args[2]), [LV, '/dev/disk/by-uuid/1234-abcd'])
  })

  it('LABEL, PARTUUID and PARTLABEL resolve through their own by-* links', async () => {
    for (const [spec, path] of [
      ['LABEL=data', '/dev/disk/by-label/data'],
      ['PARTUUID=9f8e', '/dev/disk/by-partuuid/9f8e'],
      ['PARTLABEL=tank', '/dev/disk/by-partlabel/tank'],
    ] as const) {
      const executor = new MockExecutor()
      resolves(executor, LV, '/dev/dm-0')
      resolves(executor, path, '/dev/dm-0')
      const lines = await ahrPoolLines(executor, `${spec} ${MP} btrfs defaults 0 0\n`, 'tank')
      assert.deepEqual(lines.own.map(e => e.spec), [spec], spec)
      assert.deepEqual(executor.calls.map(c => c.args[2]), [LV, path])
    }
  })

  it('a double-quoted value loses its quotes once and resolves', async () => {
    const executor = new MockExecutor()
    resolves(executor, LV, '/dev/dm-0')
    resolves(executor, '/dev/disk/by-uuid/1234-abcd', '/dev/dm-0')
    const lines = await ahrPoolLines(executor, `UUID="1234-abcd" ${MP} btrfs defaults 0 0\n`, 'tank')
    assert.deepEqual(lines.own.map(e => e.spec), ['UUID="1234-abcd"'])
    assert.deepEqual(executor.calls.map(c => c.args[2]), [LV, '/dev/disk/by-uuid/1234-abcd'])
  })

  it('a spec that is not a block device is never the pool\'s and runs no command', async () => {
    for (const spec of ['host:/export', '//server/share', 'tmpfs', 'somename']) {
      const executor = new MockExecutor()
      const lines = await ahrPoolLines(executor, `${spec} /srv/x btrfs defaults 0 0\n`, 'tank')
      assert.deepEqual(lines, { own: [], snapshots: [], unresolved: [], volume: 'not-asked' }, spec)
      assert.deepEqual(executor.calls, [], spec)
    }
  })

  it('a pool volume that does not resolve leaves every candidate `unresolved` — never "other" and never "pool"', async () => {
    const executor = new MockExecutor()
    unresolvedPath(executor, LV)
    const lines = await ahrPoolLines(executor, `UUID=1234-abcd ${MP} btrfs defaults 0 0\n`, 'tank')
    assert.deepEqual(lines.own, [])
    assert.equal(lines.unresolved.length, 1)
    assert.match(lines.unresolved[0].reason, /the volume of pool 'tank' \(.*could not be resolved/)
    assert.deepEqual(executor.calls.map(c => c.args[2]), [LV], 'the spec is never asked once the volume cannot be read')
  })

  it('the pool\'s volume is a fact of the answer (D-D): resolved, unresolved, not-asked', async () => {
    const bare = new MockExecutor()
    assert.equal((await ahrPoolLines(bare, `${LV} ${MP} btrfs nofail,subvol=@data 0 0\n`, 'tank')).volume, 'not-asked', 'only the pool\'s spelling needs no resolve')
    const up = new MockExecutor()
    resolves(up, LV, '/dev/dm-0')
    resolves(up, '/dev/disk/by-uuid/1234-abcd', '/dev/dm-0')
    assert.equal((await ahrPoolLines(up, `UUID=1234-abcd ${MP} btrfs defaults 0 0\n`, 'tank')).volume, 'resolved')
    const down = new MockExecutor()
    unresolvedPath(down, LV)
    assert.equal((await ahrPoolLines(down, `UUID=1234-abcd ${MP} btrfs defaults 0 0\n`, 'tank')).volume, 'unresolved')
  })

  it('an exec that rejects is `unresolved`, never thrown', async () => {
    const executor = new MockExecutor()
    resolves(executor, LV, '/dev/dm-0')
    executor.addFixture({ command: REALPATH, args: ['-e', '--', '/dev/disk/by-uuid/1234-abcd'], throws: new Error('spawn failed') })
    const lines = await ahrPoolLines(executor, `UUID=1234-abcd ${MP} btrfs defaults 0 0\n`, 'tank')
    assert.deepEqual(lines.own, [])
    assert.equal(lines.unresolved.length, 1)
  })

  it('a disabled own line is still `own` (a reader that mounts takes the first ACTIVE)', async () => {
    const executor = new MockExecutor()
    const lines = await ahrPoolLines(executor, `${LV} ${MP} btrfs noauto,x-anas.disabled,subvol=@data 0 0\n`, 'tank')
    assert.deepEqual(lines.own.map(e => e.mountpoint), [MP])
    assert.equal(lines.own[0].disabled, true)
    assert.deepEqual(executor.calls, [])
  })

  it('a relative mountpoint is not an entry at all, so no line answers', async () => {
    const executor = new MockExecutor()
    const lines = await ahrPoolLines(executor, `${LV} anas-ahr/tank btrfs defaults 0 0\n`, 'tank')
    assert.deepEqual(lines, { own: [], snapshots: [], unresolved: [], volume: 'not-asked' })
  })
})

// cr4 D-30: an unmounted pool reads its subvolume layout as null, so a mount
// with no line of the pool's own has no layout to build the default mount
// options from. ANAS refuses rather than guess, and names the action for each
// cause.
describe('mountAhrPool — the layout a line-less mount needs', () => {
  it('refuses an unmounted pool with no fstab line, and names the action for each cause', async () => {
    const executor = new MockExecutor()
    await assert.rejects(
      mountAhrPool(executor, { name: 'tank', mountpoint: '/mnt/anas-ahr/tank', subvolLayout: null }, null),
      (err: Error) => {
        assert.equal(
          err.message,
          `pool 'tank' has no fstab line, and its subvolume layout could not be read (the pool is not mounted, or the kernel mount table did not answer) — not mounting it with guessed options. Mount it from the Hybrid RAID view if it is not mounted, or retry once the kernel mount table can be read`,
        )
        return true
      },
    )
    assert.deepEqual(executor.calls, [], 'nothing was run')
  })
})

// own.9 (b) fold 2 (review3 T2): the pool's OWN line wins wherever it is in
// the file. A line that only shares the mountpoint is the pool's only when its
// spec RESOLVES to the pool's volume (operator ruling 2026-11-28); any other
// verdict at the mountpoint is `foreign`, never taken as the pool's.
describe('ahrPoolLineAt — the pool\'s own line wins over a foreign line at the mountpoint', () => {
  const OWN = '/dev/tank/tank-vol'

  it('a foreign exact line ABOVE the pool\'s own line at the same mountpoint: the own line answers', () => {
    const text = `UUID=abcd ${MP} xfs defaults 0 0\n${OWN} ${MP} btrfs noatime,nofail,subvol=@data 0 0\n`
    const at = ahrPoolLineAt(text, 'tank', { mountpoint: MP }, new Map<string, SpecOwner>([['UUID=abcd', { code: 'other', device: '/dev/sdz1' }]]))
    assert.equal(at.code === 'line' ? at.entry.spec : undefined, OWN)
  })

  it('a line at the mountpoint and no own line: `pool` stands for the pool, `other` is foreign', () => {
    const text = `UUID=abcd ${MP} xfs defaults 0 0\n`
    const asPool = ahrPoolLineAt(text, 'tank', { mountpoint: MP }, new Map<string, SpecOwner>([['UUID=abcd', { code: 'pool' }]]))
    assert.equal(asPool.code === 'line' ? asPool.entry.spec : undefined, 'UUID=abcd')
    const asOther = ahrPoolLineAt(text, 'tank', { mountpoint: MP }, new Map<string, SpecOwner>([['UUID=abcd', { code: 'other', device: '/dev/sdz1' }]]))
    assert.deepEqual(asOther, { code: 'foreign', entry: parseFstab(text)[0], owner: { code: 'other', device: '/dev/sdz1' } })
  })

  it('a line at the mountpoint missing from the map is foreign (unresolved), never the pool\'s', () => {
    const text = `UUID=abcd ${MP} xfs defaults 0 0\n`
    const at = ahrPoolLineAt(text, 'tank', { mountpoint: MP }, new Map())
    assert.equal(at.code, 'foreign')
    assert.equal(at.code === 'foreign' ? at.owner.code : undefined, 'unresolved')
  })

  it('a foreign line at the mountpoint, the own line at another mountpoint: the own line answers, foreign first or not', () => {
    const foreignFirst = `UUID=abcd ${MP} xfs defaults 0 0\n${OWN} ${MP}-moved btrfs nofail,subvol=@data 0 0\n`
    const ownFirst = `${OWN} ${MP}-moved btrfs nofail,subvol=@data 0 0\nUUID=abcd ${MP} xfs defaults 0 0\n`
    for (const text of [foreignFirst, ownFirst]) {
      const at = ahrPoolLineAt(text, 'tank', { mountpoint: MP }, new Map<string, SpecOwner>([['UUID=abcd', { code: 'other', device: '/dev/sdz1' }]]))
      assert.equal(at.code === 'line' ? at.entry.spec : undefined, OWN)
    }
  })
})

// P-8 (operator ruling 2026-11-28): the first question asks "which ONE line is
// the pool's?" — and a node whose pool has a line in ANAS's spelling answers it
// with ZERO commands, whatever else the file holds (another ANAS pool's LV, a
// btrfs root on a UUID). The resolve is only paid when the spelling is absent.
describe('P-8 — a normal node costs ZERO realpath at every reader of THE line', () => {
  const OWN = '/dev/smk1/smk1-vol /mnt/anas-ahr/smk1 btrfs nofail,subvol=@data 0 0'
  const OTHER_POOL = '/dev/tank/tank-vol /mnt/anas-ahr/tank btrfs nofail,subvol=@data 0 0'
  const BTRFS_ROOT = 'UUID=rootuuid / btrfs subvol=root 0 0'
  const FILE = [BTRFS_ROOT, OWN, OTHER_POOL, ''].join('\n')

  /** The executor would resolve these if a door ever asked — then no door may. */
  function temptingExecutor(): MockExecutor {
    const executor = new MockExecutor()
    resolves(executor, '/dev/smk1/smk1-vol', '/dev/dm-0')
    resolves(executor, '/dev/tank/tank-vol', '/dev/dm-1')
    resolves(executor, '/dev/disk/by-uuid/rootuuid', '/dev/sda1')
    return executor
  }

  it('readAhrPoolLine — scoped (the remount route gate and the remount) and unscoped (the boot rung)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anas-p8-'))
    const f = join(dir, 'fstab')
    await writeFile(f, FILE)
    const executor = temptingExecutor()
    const scoped = await readAhrPoolLine(executor, f, 'smk1', '/mnt/anas-ahr/smk1')
    assert.equal(scoped.kind === 'line' ? scoped.entry.spec : scoped.kind, '/dev/smk1/smk1-vol')
    const unscoped = await readAhrPoolLine(executor, f, 'smk1')
    assert.equal(unscoped.kind === 'line' ? unscoped.entry.spec : unscoped.kind, '/dev/smk1/smk1-vol')
    assert.deepEqual(executor.calls, [], 'the spelling alone answers every reader')
  })

  it('ahrConfiguredLine (the configured mountpoint) — ZERO commands', async () => {
    const executor = temptingExecutor()
    const line = await ahrConfiguredLine(executor, FILE, 'smk1')
    assert.equal(line?.mountpoint, '/mnt/anas-ahr/smk1')
    assert.deepEqual(executor.calls, [])
  })

  it('a DISABLED line in ANAS\'s spelling ALONE: the mount-time reader answers none, with zero commands', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'anas-p8-'))
    const f = join(dir, 'fstab')
    await writeFile(f, '/dev/smk1/smk1-vol /mnt/anas-ahr/smk1 btrfs noauto,x-anas.disabled,subvol=@data 0 0\n')
    const executor = new MockExecutor()
    const line = await readAhrPoolLine(executor, f, 'smk1', '/mnt/anas-ahr/smk1')
    assert.equal(line.kind, 'none', 'a mount never takes a disabled line')
    assert.deepEqual(executor.calls, [])
  })
})
