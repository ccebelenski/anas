import type { ExecResult } from '../../executor/types.js'
import type { SnapshotIdentity } from '../replication-snapshots.js'
import type { TreeFacts } from '../replication-tree.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseTreeSnapshots } from '../../parsers/zfs-tree.js'
import { nextIncrementalBase } from '../replication-drift.js'
import { identityOf, listedSnapshots, readRemoteSnapshots, sharedSnapshots } from '../replication-snapshots.js'
import { decideBase, divergedMessage, planTreeReplication } from '../replication-tree.js'
import { ids } from './snapshot-identity.js'

/**
 * cr5.rg: two snapshots are the same snapshot only when their ZFS guid is
 * equal. Every listing here is the CAPTURED text of
 * `fixtures/zfs/replication-identity/` (stunt node, zfs 2.4.4): `srcA` was
 * sent to `tgt`; `srcB` has snapshots of the same names with its own guids.
 */

const __dirname = dirname(fileURLToPath(import.meta.url))
const FIXTURES = join(__dirname, '../../fixtures/zfs/replication-identity')
const capture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf-8')
const ROOT = 'datapool/rg-scratch'

/** A captured `zfs list -j ... guid` answer as the identities the base rule compares. */
const listed = (name: string): SnapshotIdentity[] => listedSnapshots(capture(name)).map(identityOf)

/** The guids `recv-incr-S-name-clash.txt` captured for the two `@n3` (`zfs get -Hp -o name,value guid`). */
function clashGuids(): Map<string, string> {
  const out = new Map<string, string>()
  for (const line of capture('recv-incr-S-name-clash.txt').split('\n')) {
    const f = line.split('\t')
    if (f.length === 2)
      out.set(f[0], f[1])
  }
  return out
}

const ctxB = { source: `${ROOT}/srcB`, target: `${ROOT}/tgt` }
const ctxA = { source: `${ROOT}/srcA`, target: `${ROOT}/tgt` }

describe('cr5.rg — the reads carry each snapshot\'s guid (captured)', () => {
  it('a local `zfs list -j ... guid` answer: newest first, each with its guid as ZFS printed it', () => {
    assert.deepEqual(listed('tgt-snaps-guid.json'), [
      { name: 'n2', guid: '6670300135365880951' },
      { name: 'n1', guid: '14655105422971519814' },
    ])
  })

  it('a local answer without the guid column carries null (could not check), never a made-up guid', () => {
    assert.deepEqual(listed('tgt-snaps-noguid.json'), [
      { name: 'n2', guid: null },
      { name: 'n1', guid: null },
    ])
  })

  it('a remote listing asks for the guid column and reads it, newest first', async () => {
    const asked: string[][] = []
    const ssh = async (cmd: string[]): Promise<ExecResult> => {
      asked.push(cmd)
      return cmd.includes('snapshot')
        ? { stdout: capture('remote-tgt-snaps-guid.txt'), stderr: '', exitCode: 0 }
        : { stdout: `${ROOT}/tgt\n`, stderr: '', exitCode: 0 }
    }
    const r = await readRemoteSnapshots(ssh, `${ROOT}/tgt`)
    assert.deepEqual(r, { ok: true, exists: true, snapshots: [{ name: 'n2', guid: '6670300135365880951' }, { name: 'n1', guid: '14655105422971519814' }] })
    assert.deepEqual(asked[1], ['zfs', 'list', '-H', '-t', 'snapshot', '-o', 'name,creation,guid', '-s', 'createtxg', '--', `${ROOT}/tgt`])
  })

  it('a remote row without a guid column (the pre-cr5.rg two-column shape) carries null', async () => {
    const ssh = async (cmd: string[]): Promise<ExecResult> => cmd.includes('snapshot')
      ? { stdout: capture('remote-tgt-snaps-noguid.txt'), stderr: '', exitCode: 0 }
      : { stdout: `${ROOT}/tgt\n`, stderr: '', exitCode: 0 }
    const r = await readRemoteSnapshots(ssh, `${ROOT}/tgt`)
    assert.deepEqual(r, { ok: true, exists: true, snapshots: [{ name: 'n2', guid: null }, { name: 'n1', guid: null }] })
  })

  it('a remote ZFS that does not know the guid property fails the listing: could not read, never "no snapshots"', async () => {
    // `list-unknown-property.txt`: ZFS's answer to a property it does not know (exit 2).
    const stderr = capture('list-unknown-property.txt').split('\nexit=')[0]
    const ssh = async (cmd: string[]): Promise<ExecResult> => cmd.includes('snapshot')
      ? { stdout: '', stderr, exitCode: 2 }
      : { stdout: `${ROOT}/tgt\n`, stderr: '', exitCode: 0 }
    const r = await readRemoteSnapshots(ssh, `${ROOT}/tgt`)
    assert.deepEqual(r, { ok: false, error: 'bad property list: invalid property \'bogusprop\'' })
  })
})

describe('cr5.rg — sharedSnapshots, the one identity rule', () => {
  it('a received chain: every name the two share is the same snapshot (equal guids)', () => {
    const r = sharedSnapshots(listed('srcA-snaps-guid.json'), listed('tgt-snaps-guid.json'))
    assert.ok(r.ok)
    assert.deepEqual([...r.shared], ['n2', 'n1'])
    assert.deepEqual(r.foreign, [])
  })

  it('another dataset\'s snapshots of the same names are other snapshots (foreign, in the source\'s order)', () => {
    const r = sharedSnapshots(listed('srcB-snaps-guid.json'), listed('tgt-snaps-guid.json'))
    assert.ok(r.ok)
    assert.deepEqual([...r.shared], [])
    assert.deepEqual(r.foreign, ['n2', 'n1'])
  })

  it('a name both list with no readable guid on one side is "could not check", naming the side', () => {
    assert.deepEqual(sharedSnapshots(listed('srcA-snaps-guid.json'), listed('tgt-snaps-noguid.json')), { ok: false, name: 'n2', side: 'target' })
    assert.deepEqual(sharedSnapshots([{ name: 'n2', guid: null }], listed('tgt-snaps-guid.json')), { ok: false, name: 'n2', side: 'source' })
  })

  it('a missing guid on a name only one side lists changes nothing (it is never compared)', () => {
    const r = sharedSnapshots([{ name: 'only-here', guid: null }, ...listed('srcA-snaps-guid.json')], listed('tgt-snaps-guid.json'))
    assert.ok(r.ok)
    assert.deepEqual([...r.shared], ['n2', 'n1'])
  })
})

describe('cr5.rg — decideBase by identity', () => {
  it('RED: two sources into one target — the second is diverged, never "up to date" (captured)', () => {
    const d = decideBase(listed('srcB-snaps-guid.json'), listed('tgt-snaps-guid.json'), 'n2', ctxB)
    assert.deepEqual(d, { kind: 'diverged', foreign: ['n2', 'n1'] })
    assert.equal(
      divergedMessage(ctxB.target, ['n2', 'n1']),
      `Target 'datapool/rg-scratch/tgt' has diverged — no common snapshot: the target's snapshot(s) '@n2', '@n1' carry the source's snapshot names, but ZFS gives them other guids, so they are other snapshots (another replication may send a different dataset into this target); replicate to a new path, or remove the target dataset once nothing needs what it holds`,
    )
  })

  it('same name and same guid is the same snapshot: the first source stays up to date (captured)', () => {
    assert.deepEqual(decideBase(listed('srcA-snaps-guid.json'), listed('tgt-snaps-guid.json'), 'n2', ctxA), { kind: 'upToDate' })
  })

  it('same name and same guid is a base: a new source snapshot is sent from the newest one they share (captured guids)', () => {
    const n3 = clashGuids().get(`${ROOT}/srcA@n3`)!
    const source = [{ name: 'n3', guid: n3 }, ...listed('srcA-snaps-guid.json')]
    assert.deepEqual(decideBase(source, listed('tgt-snaps-guid.json'), 'n3', ctxA), { kind: 'incremental', base: 'n2' })
  })

  it('a base NAME the target has as another snapshot is never a base: diverged (captured; ZFS refused that receive, recv-incr-base-other-guid.txt)', () => {
    assert.deepEqual(decideBase(listed('srcB-after-snaps-guid.json'), listed('tgt-after-snaps-guid.json'), 'n4', ctxB), { kind: 'diverged', foreign: ['n2', 'n1'] })
  })

  it('a shared chain whose target took its own snapshot named S: refused naming it, never "up to date" (captured; ZFS refused that receive, recv-incr-S-name-clash.txt)', () => {
    const n3 = clashGuids().get(`${ROOT}/srcA@n3`)!
    const source = [{ name: 'n3', guid: n3 }, ...listed('srcA-snaps-guid.json')]
    const target = listed('tgt-after-snaps-guid.json')
    assert.equal(target[0].guid, clashGuids().get(`${ROOT}/tgt@n3`))
    assert.deepEqual(decideBase(source, target, 'n3', ctxA), {
      kind: 'refuse',
      message: `Target 'datapool/rg-scratch/tgt' already has a snapshot named '@n3' that is not the source's '@n3': ZFS gives the two different guids, and ZFS does not receive a snapshot under a name the target already uses; nothing was sent. On the target, rename that snapshot ('zfs rename datapool/rg-scratch/tgt@n3 datapool/rg-scratch/tgt@<new name>'), or replicate to a new path`,
    })
  })

  it('a guid the TARGET listing did not give is "could not check", with its own code and the command to check it', () => {
    assert.deepEqual(decideBase(listed('srcA-snaps-guid.json'), listed('tgt-snaps-noguid.json'), 'n2', { ...ctxA, where: ' on remote \'nas1\'' }), {
      kind: 'unchecked',
      message: `Could not check which snapshots target 'datapool/rg-scratch/tgt' on remote 'nas1' shares with 'datapool/rg-scratch/srcA': ZFS gave no guid ANAS could read for 'datapool/rg-scratch/tgt@n2' on the target — refusing the replication; nothing was sent. Check it on the target with: zfs get -Hp guid datapool/rg-scratch/tgt@n2`,
    })
  })

  it('a guid the SOURCE listing did not give is "could not check" too, never equal and never different', () => {
    const d = decideBase([{ name: 'n2', guid: null }, { name: 'n1', guid: null }], listed('tgt-snaps-guid.json'), 'n2', ctxA)
    assert.deepEqual(d, {
      kind: 'unchecked',
      message: `Could not check which snapshots target 'datapool/rg-scratch/tgt' shares with 'datapool/rg-scratch/srcA': ZFS gave no guid ANAS could read for 'datapool/rg-scratch/srcA@n2' on the source — refusing the replication; nothing was sent. Check it with: zfs get -Hp guid datapool/rg-scratch/srcA@n2`,
    })
  })

  it('a backup or cloud transient the target ends on is the base only when it is the SAME snapshot', () => {
    const T = 'anas-backup-nightly-1794618000'
    const source = ids('S2', T, 'S1')
    // The same transient (equal guids): decideBase rule 2, the base for this one send.
    assert.deepEqual(decideBase(source, ids(T, 'S1'), 'S2', { source: 'tank', target: 'backup' }), { kind: 'incremental', base: T, transientBase: true })
    // A transient of that name with another guid (a backup run on the TARGET's
    // node took it): not the source's, so the base is the shared S1 and ZFS
    // arbitrates, as for any transient the source does not have.
    assert.deepEqual(decideBase(source, [{ name: T, guid: '42' }, ...ids('S1')], 'S2', { source: 'tank', target: 'backup' }), { kind: 'incremental', base: 'S1' })
  })
})

describe('cr5.rg — the next incremental base and the recursive planner ask the same rule', () => {
  it('nextIncrementalBase: a name the target has as another snapshot is never the base', () => {
    assert.deepEqual(nextIncrementalBase(listed('srcB-snaps-guid.json'), listed('tgt-snaps-guid.json')), { ok: true, base: undefined })
    assert.deepEqual(nextIncrementalBase(listed('srcA-snaps-guid.json'), listed('tgt-snaps-guid.json')), { ok: true, base: 'n2' })
  })

  it('nextIncrementalBase: a guid it could not read answers that code, never "no base"', () => {
    assert.deepEqual(nextIncrementalBase(listed('srcA-snaps-guid.json'), listed('tgt-snaps-noguid.json')), { ok: false, name: 'n2', side: 'target' })
  })

  it('the recursive planner refuses the second source as diverged, naming what ANAS saw (captured tree listing)', () => {
    const snaps = parseTreeSnapshots(capture('tree-snaps-p.txt'))
    const facts = (source: string): TreeFacts => ({
      sourceRoot: `${ROOT}/${source}`,
      targetRoot: `${ROOT}/tgt`,
      exclude: [],
      localTarget: false,
      sourceTree: [`${ROOT}/${source}`],
      sourceSnaps: new Map([[`${ROOT}/${source}`, snaps.get(`${ROOT}/${source}`)!]]),
      sourceProps: new Map([[`${ROOT}/${source}`, { keystatus: '-' }]]),
      targetTree: [`${ROOT}/tgt`],
      targetSnaps: new Map([[`${ROOT}/tgt`, snaps.get(`${ROOT}/tgt`)!]]),
      targetProps: new Map([[`${ROOT}/tgt`, { written: '0', readonly: 'on' }]]),
    })
    assert.deepEqual(planTreeReplication(facts('srcB')), { ok: false, refusals: [divergedMessage(`${ROOT}/tgt`, ['n2', 'n1'])] })
    const a = planTreeReplication(facts('srcA'))
    assert.ok(a.ok)
    assert.deepEqual(a.upToDate, [`${ROOT}/srcA`])
  })
})
