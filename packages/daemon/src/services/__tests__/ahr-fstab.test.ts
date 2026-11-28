import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MockExecutor } from '../../executor/mock.js'
import { ahrPoolActiveLine, ahrPoolLine, ahrPoolLineAt, mountAhrPool } from '../ahr-fstab.js'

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

/**
 * The three questions "this pool's fstab line" is asked today, each pinned
 * with the answer it gave BEFORE the queries moved into this file. They are
 * NOT harmonised: the create-side finder takes a disabled line, and a line at
 * the pool's mountpoint written with another spec; the mount-time reader takes
 * only an ACTIVE own line; the reference reader takes the first own line
 * whatever its state. Whether they should agree is the operator's call, so
 * each difference below is asserted as today's answer.
 */
describe('the three "this pool\'s line" questions disagree, and stay as they are', () => {
  const MP = '/mnt/anas-ahr/tank'
  const OWN = '/dev/tank/tank-vol'
  // Q1 (create-side, ahrPoolLineAt): the own line wherever it sits (disabled
  // lines included), else any non-@snapshots line at the mountpoint.
  // Q2 (mount-time, ahrPoolActiveLine): first ACTIVE own line.
  // Q3 (references, ahrPoolLine): first own line, disabled included.

  it('text 1 — the pool\'s own line is DISABLED: Q1 and Q3 take it, Q2 takes nothing', () => {
    const text = `${OWN} ${MP} btrfs noauto,x-anas.disabled,subvol=@data 0 0\n`
    assert.equal(ahrPoolLineAt(text, 'tank', MP)?.mountpoint, MP)
    assert.equal(ahrPoolActiveLine(text, 'tank'), undefined)
    assert.equal(ahrPoolLine(text, 'tank')?.mountpoint, MP)
  })

  it('text 2 — a hand-edited line at the pool\'s mountpoint with ANOTHER spec: Q1 takes it, Q2 and Q3 take nothing', () => {
    const text = `UUID=abcd ${MP} xfs defaults 0 0\n`
    assert.equal(ahrPoolLineAt(text, 'tank', MP)?.spec, 'UUID=abcd')
    assert.equal(ahrPoolActiveLine(text, 'tank'), undefined)
    assert.equal(ahrPoolLine(text, 'tank'), undefined)
  })

  it('text 3 — a RELATIVE mountpoint is not an entry at all, so no query (and no absolute-path test) ever sees one', () => {
    const text = `${OWN} anas-ahr/tank btrfs defaults 0 0\n`
    assert.equal(ahrPoolActiveLine(text, 'tank'), undefined)
    assert.equal(ahrPoolLine(text, 'tank'), undefined)
    assert.equal(ahrPoolLineAt(text, 'tank', MP), undefined)
  })

  it('text 4 — a foreign line at the mountpoint ABOVE the own line: Q1 answers the own line, wherever it sits, like Q2 and Q3', () => {
    const text = `UUID=abcd ${MP} xfs defaults 0 0\n${OWN} ${MP}-moved btrfs subvol=@data 0 0\n`
    assert.equal(ahrPoolLineAt(text, 'tank', MP)?.mountpoint, `${MP}-moved`)
    assert.equal(ahrPoolActiveLine(text, 'tank')?.mountpoint, `${MP}-moved`)
    assert.equal(ahrPoolLine(text, 'tank')?.mountpoint, `${MP}-moved`)
  })
})

// own.9 (b) fold 2 (review3 T2): the pool's OWN line wins wherever it is in
// the file; a line that only shares the mountpoint answers only when the pool
// has no own line at all.
describe('ahrPoolLineAt — the pool\'s own line wins over a foreign line at the mountpoint', () => {
  const MP = '/mnt/anas-ahr/tank'
  const OWN = '/dev/tank/tank-vol'

  it('a foreign exact line ABOVE the pool\'s own line at the same mountpoint: the own line answers', () => {
    const text = `UUID=abcd ${MP} xfs defaults 0 0\n${OWN} ${MP} btrfs noatime,nofail,subvol=@data 0 0\n`
    assert.equal(ahrPoolLineAt(text, 'tank', MP)?.spec, OWN)
  })

  it('a foreign exact line at the mountpoint and no own line: the foreign line answers', () => {
    const text = `UUID=abcd ${MP} xfs defaults 0 0\n`
    assert.equal(ahrPoolLineAt(text, 'tank', MP)?.spec, 'UUID=abcd')
  })

  it('a foreign line at the mountpoint, the own line at another mountpoint: the own line answers, foreign first or not', () => {
    const foreignFirst = `UUID=abcd ${MP} xfs defaults 0 0\n${OWN} ${MP}-moved btrfs nofail,subvol=@data 0 0\n`
    const ownFirst = `${OWN} ${MP}-moved btrfs nofail,subvol=@data 0 0\nUUID=abcd ${MP} xfs defaults 0 0\n`
    assert.equal(ahrPoolLineAt(foreignFirst, 'tank', MP)?.spec, OWN)
    assert.equal(ahrPoolLineAt(ownFirst, 'tank', MP)?.spec, OWN)
  })
})
