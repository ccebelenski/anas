import type { RetentionBucket, RetentionPolicy, ScheduledSnapshot, SnapshotSchedule } from '@anas/shared'
import type { TreeSnapshot } from '../snapshot-schedules.js'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { RetentionBucket as Buckets, retentionBucketWord, SNAPSHOT_RETENTION_PRESETS } from '@anas/shared'
import { formatScheduledName } from '../snapshot-naming.js'
import { effectiveRetention, ownBucketUnsetRefusal, planRetention, retentionRefusal, scheduleKeeps } from '../snapshot-retention.js'
import { planZfsSchedulePrune } from '../snapshot-schedules.js'

// cr5.rt (rt1): a snapshot schedule keeps what its retention says, on every
// cadence. A schedule takes snapshots into its OWN cadence bucket only, so the
// dialog's presets are one count per cadence (SNAPSHOT_RETENTION_PRESETS); the
// panel sends `{ [cadence]: N }` for the preset picked
// (edit-retarget.harness.mjs pins the panel's table and its fill).

/** One cadence period, for spacing fires (calendar exactness does not matter to the planner). */
const PERIOD_MS: Record<RetentionBucket, number> = {
  frequently: 15 * 60e3,
  hourly: 3600e3,
  daily: 86400e3,
  weekly: 7 * 86400e3,
  monthly: 30 * 86400e3,
  yearly: 365 * 86400e3,
}
const START = Date.parse('2026-01-01T00:00:00Z')
const CADENCES = Buckets.options
const TIERS = ['minimal', 'balanced', 'aggressive'] as const

function schedule(cadence: RetentionBucket, retention: RetentionPolicy, target: SnapshotSchedule['target']): SnapshotSchedule {
  return { id: 'rt1', name: 'rt1', target, cadence, retention, enabled: true, notify: 'on-failure' }
}

/**
 * Fire `schedule` `fires` times through the REAL planner of its filesystem:
 * ZFS through `planZfsSchedulePrune` (the stamp-scoped door the fire job
 * calls), AHR through `planRetention(effectiveRetention(...))` over the whole
 * pool (what `pruneSnapshots` runs). Returns the names left after the last fire.
 */
function fireMany(s: SnapshotSchedule, fires: number): string[] {
  let inv: TreeSnapshot[] = []
  for (let i = 0; i < fires; i++) {
    const at = new Date(START + i * PERIOD_MS[s.cadence])
    inv.push({
      name: formatScheduledName(s.cadence, at),
      target: s.target,
      bucket: s.cadence,
      createdAt: at.toISOString(),
      held: false,
      source: 'anas',
      ...(s.target.kind === 'zfs' ? { schedule: s.id } : {}),
      createtxg: String(100 + i),
    })
    let prune: ScheduledSnapshot[]
    if (s.target.kind === 'zfs') {
      const plans = planZfsSchedulePrune({
        schedule: s,
        inventory: new Map([[s.target.dataset, inv]]),
        others: { schedules: [], complete: true, unparseable: [] },
        now: at,
      })
      prune = plans.flatMap(p => p.prune)
    }
    else {
      prune = planRetention(inv, effectiveRetention(s), at).prune
    }
    const gone = new Set(prune.map(p => p.name))
    inv = inv.filter(x => !gone.has(x.name))
  }
  return inv.map(x => x.name)
}

/** The names of the `n` newest of `fires` fires, oldest first — what a keep-N must leave. */
function newest(cadence: RetentionBucket, fires: number, n: number): string[] {
  const out: string[] = []
  for (let i = fires - n; i < fires; i++)
    out.push(formatScheduledName(cadence, new Date(START + i * PERIOD_MS[cadence])))
  return out
}

describe('cr5.rt — every preset the dialog offers keeps its count, on every cadence', () => {
  it('the table names every cadence and every tier with a count of at least 2', () => {
    assert.deepEqual(new Set(Object.keys(SNAPSHOT_RETENTION_PRESETS)), new Set(CADENCES))
    for (const cadence of CADENCES) {
      for (const tier of TIERS) {
        const n = SNAPSHOT_RETENTION_PRESETS[cadence][tier]
        assert.ok(Number.isInteger(n) && n >= 2, `${cadence}/${tier}: ${n}`)
      }
    }
  })

  for (const kind of ['zfs', 'ahr'] as const) {
    const target: SnapshotSchedule['target'] = kind === 'zfs' ? { kind, dataset: 'tank/media' } : { kind, pool: 'vault' }
    for (const cadence of CADENCES) {
      for (const tier of TIERS) {
        const n = SNAPSHOT_RETENTION_PRESETS[cadence][tier]
        it(`${kind} ${cadence} on ${tier}: ${n + 8} fires keep the ${n} newest, and the row says ${n} ${cadence}`, () => {
          const s = schedule(cadence, { [cadence]: n }, target)
          assert.deepEqual(fireMany(s, n + 8), newest(cadence, n + 8, n))
          assert.deepEqual(scheduleKeeps(s), { bucket: cadence, count: n, ownBucket: 'counted', scope: kind === 'zfs' ? 'schedule' : 'pool' })
        })
      }
    }
  }
})

describe('cr5.rt — a schedule whose own bucket has no count is said, never shown as history', () => {
  // The finding's shapes: the old presets on a cadence they do not name.
  const OLD = {
    balanced: { hourly: 36, daily: 30, monthly: 12 },
    minimal: { daily: 7, weekly: 4 },
    aggressive: { hourly: 48, daily: 90, weekly: 12, monthly: 24 },
  } satisfies Record<string, RetentionPolicy>
  const TARGET = { kind: 'zfs' as const, dataset: 'tank/media' }

  for (const [name, retention] of Object.entries(OLD)) {
    for (const cadence of CADENCES) {
      if ((retention as RetentionPolicy)[cadence] !== undefined)
        continue
      it(`the old ${name} preset on ${cadence}: eight fires keep 1, and the row says 1 with the warning`, () => {
        const s = schedule(cadence, retention, TARGET)
        assert.deepEqual(fireMany(s, 8), newest(cadence, 8, 1))
        const keeps = scheduleKeeps(s)
        assert.equal(keeps.ownBucket, 'unset')
        assert.equal(keeps.count, 1)
        assert.equal(keeps.bucket, cadence)
        // The operator word of the bucket (cr5.rt wording), not the stored key.
        const word = retentionBucketWord(cadence)
        assert.equal(keeps.warning, `ANAS keeps only the newest snapshot this schedule takes: its retention keeps 0 ${word} snapshots. `
        + `Edit the schedule and set "keep ${word}" to how many to keep, or pick a retention preset.`)
      })
    }
  }

  it('an explicit own-bucket 0 is unset too; an explicit 1 is a choice and carries no warning', () => {
    const zero = scheduleKeeps(schedule('weekly', { weekly: 0, daily: 30 }, TARGET))
    assert.equal(zero.ownBucket, 'unset')
    assert.equal(zero.count, 1)
    assert.deepEqual(scheduleKeeps(schedule('weekly', { weekly: 1 }, TARGET)), { bucket: 'weekly', count: 1, ownBucket: 'counted', scope: 'schedule' })
  })

  it('a count for another bucket does not change what the row says the schedule keeps', () => {
    // The old balanced preset on a daily schedule: ZFS keeps 30 of the dailies
    // it takes; the 36 hourly and 12 monthly keep none of them.
    const s = schedule('daily', OLD.balanced, TARGET)
    assert.deepEqual(scheduleKeeps(s), { bucket: 'daily', count: 30, ownBucket: 'counted', scope: 'schedule' })
    assert.deepEqual(fireMany(s, 38), newest('daily', 38, 30))
  })

  it('the refusal names the bucket and the way out', () => {
    // cr5.rt wording: the operator word `15-minute`, never `frequently`.
    assert.equal(ownBucketUnsetRefusal('frequently'), 'ANAS would keep only the newest snapshot this schedule takes: its retention keeps 0 15-minute snapshots. '
    + 'Set "keep 15-minute" to how many to keep, or pick a retention preset.')
  })
})

describe('cr5.rt fold 1 — on a Hybrid RAID pool a schedule counts only its own bucket', () => {
  // The cross-model review's case (probe 1): one AHR pool, an hourly schedule
  // on Aggressive and a daily schedule on a hand-typed Custom {daily:30, hourly:36}.
  const POOL = { kind: 'ahr' as const, pool: 'vault' }
  const H: SnapshotSchedule = { id: 'h', name: 'Hourly vault', target: POOL, cadence: 'hourly', retention: { hourly: 48 }, enabled: true, notify: 'on-failure' }
  const D: SnapshotSchedule = { id: 'd', name: 'Daily vault', target: POOL, cadence: 'daily', retention: { daily: 30, hourly: 36 }, enabled: true, notify: 'on-failure' }
  const LIST = { schedules: [H, D], complete: true }

  function snap(bucket: RetentionBucket, i: number): ScheduledSnapshot {
    const at = new Date(START + i * PERIOD_MS[bucket])
    return { name: formatScheduledName(bucket, at), target: POOL, bucket, createdAt: at.toISOString(), held: false, source: 'anas' }
  }

  it('a stored schedule in that shape still fires as on main: its fire prunes the 4 oldest of the pool\'s 40 hourly snapshots', () => {
    const inv = [...Array.from({ length: 40 }, (_, i) => snap('hourly', i)), ...Array.from({ length: 40 }, (_, i) => snap('daily', i))]
    const plan = planRetention(inv, effectiveRetention(D), new Date(START + 40 * PERIOD_MS.daily))
    assert.deepEqual(new Set(plan.prune.filter(s => s.bucket === 'hourly').map(s => s.name)), new Set([0, 1, 2, 3].map(i => snap('hourly', i).name)))
    assert.equal(plan.prune.length, 14, 'and 10 of its own 40 dailies (keep 30), as main does')
  })

  it('its row says what its other count does to the pool, and that its own count is the pool\'s', () => {
    assert.deepEqual(scheduleKeeps(D, LIST), {
      bucket: 'daily',
      count: 30,
      ownBucket: 'counted',
      scope: 'pool',
      notices: [{
        code: 'prunes-other-schedules',
        warning: 'ANAS prunes every hourly snapshot on this Hybrid RAID pool to this schedule\'s "keep hourly" count (36). '
          + 'Edit the schedule and pick a retention preset, or set only its "keep daily" and clear every other count.',
      }],
    })
  })

  // Fold 2 (ruling 2026-12-05): a cadence's snapshots are ONE pool-wide set on
  // Hybrid RAID, so every enabled schedule on the pool that takes or names that
  // cadence prunes the whole set to ITS count at each of its runs.

  /** Fire `order` (schedules by id) through the real AHR planner over ONE pool-wide inventory; the pool's `bucket` count after each fire. */
  function poolTrace(all: SnapshotSchedule[], order: string[], bucket: RetentionBucket): { id: string, left: number }[] {
    let inv: ScheduledSnapshot[] = []
    return order.map((id, i) => {
      const s = all.find(x => x.id === id)!
      const at = new Date(START + i * PERIOD_MS.hourly)
      inv.push({ name: formatScheduledName(s.cadence, at), target: POOL, bucket: s.cadence, createdAt: at.toISOString(), held: false, source: 'anas' })
      const gone = new Set(planRetention(inv, effectiveRetention(s), at).prune.map(x => x.name))
      inv = inv.filter(x => !gone.has(x.name))
      return { id, left: inv.filter(x => x.bucket === bucket).length }
    })
  }
  const poolFires = (all: SnapshotSchedule[], order: string[], bucket: RetentionBucket): number => poolTrace(all, order, bucket).at(-1)!.left

  /**
   * Fold 3: the notice's claim is about RUNS ("each run of X leaves at most N"),
   * so it must hold after every run of X in every fire order: alternating, a
   * burst of the larger count at the end, a burst at the start, and a pool that
   * holds fewer than N.
   */
  function orders(a: string, b: string): string[][] {
    return [
      Array.from({ length: 120 }, (_, i) => (i % 2 ? a : b)),
      [...Array.from<string>({ length: 60 }).fill(a), ...Array.from<string>({ length: 100 }).fill(b)],
      [...Array.from<string>({ length: 100 }).fill(b), ...Array.from<string>({ length: 60 }).fill(a)],
      [a, b, a],
    ]
  }
  function eachRunLeavesAtMost(all: SnapshotSchedule[], runner: string, other: string, bucket: RetentionBucket, n: number): void {
    for (const order of orders(runner, other)) {
      for (const step of poolTrace(all, order, bucket).filter(x => x.id === runner))
        assert.ok(step.left <= n, `after a run of ${runner}: ${step.left} > ${n}`)
    }
  }

  const pair = (aName: string, a: RetentionPolicy, bName: string, b: RetentionPolicy): [SnapshotSchedule, SnapshotSchedule] => [
    { ...H, id: 'a', name: aName, retention: a },
    { ...H, id: 'b', name: bName, retention: b },
  ]

  it('the review\'s equal counts: each run of either leaves at most 3, in every fire order, and both rows say so', () => {
    const [A, B] = pair('Hourly A', { hourly: 3 }, 'Hourly B', { hourly: 3 })
    eachRunLeavesAtMost([A, B], 'a', 'b', 'hourly', 3)
    eachRunLeavesAtMost([A, B], 'b', 'a', 'hourly', 3)
    assert.deepEqual(scheduleKeeps(A, { schedules: [A, B], complete: true }), {
      bucket: 'hourly',
      count: 3,
      ownBucket: 'counted',
      scope: 'pool',
      notices: [{
        code: 'pruned-by-other-schedule',
        warning: 'Schedule \'Hourly B\' also takes hourly snapshots on this Hybrid RAID pool. Both schedules prune the pool\'s hourly snapshots, '
          + 'so each run leaves at most 3. Keep one hourly schedule per pool: delete or disable the other.',
      }],
    })
    assert.match(scheduleKeeps(B, { schedules: [A, B], complete: true }).notices?.[0].warning ?? '', /so each run leaves at most 3\. Keep one hourly schedule per pool: delete or disable the other\.$/)
  })

  it('the review\'s 48 beside 96: the claim is about the 48-schedule\'s runs, true in every order; a burst of the 96 holds more', () => {
    const [A, B] = pair('Hourly 48', { hourly: 48 }, 'Hourly 96', { hourly: 96 })
    eachRunLeavesAtMost([A, B], 'a', 'b', 'hourly', 48)
    // The order that caught fold 2's "keeps 48 in total": end on a burst of the 96.
    assert.equal(poolFires([A, B], orders('a', 'b')[1], 'hourly'), 96)
    assert.match(scheduleKeeps(A, { schedules: [A, B], complete: true }).notices?.[0].warning ?? '', /so each run of this schedule leaves at most 48\. Keep one hourly schedule per pool: delete or disable the other\.$/)
    assert.match(scheduleKeeps(B, { schedules: [A, B], complete: true }).notices?.[0].warning ?? '', /so each run of 'Hourly 48' leaves at most 48\. Keep one hourly schedule per pool: delete or disable the other\.$/)
  })

  // Review fold 1 (cr5.rt): the bare "each run" is false when a schedule the
  // subject covers leaves more than the smallest count at its runs, so the
  // sentence must name exactly the least-count runners, joined with "or".
  it('three schedules, two least-count runners: every row names whose runs leave the count', () => {
    const C1 = { ...H, id: 'c1', name: 'C one', retention: { hourly: 3 } }
    const C2 = { ...H, id: 'c2', name: 'C two', retention: { hourly: 3 } }
    const C3 = { ...H, id: 'c3', name: 'C three', retention: { hourly: 9 } }
    const all = { schedules: [C1, C2, C3], complete: true }
    assert.deepEqual(scheduleKeeps(C1, all).notices, [{
      code: 'pruned-by-other-schedule',
      warning: 'Schedule \'C two\' also takes hourly snapshots on this Hybrid RAID pool. Schedule \'C three\' also takes hourly snapshots on this Hybrid RAID pool. '
        + 'These 3 schedules prune the pool\'s hourly snapshots, so each run of this schedule or \'C two\' leaves at most 3. '
        + 'Keep one hourly schedule per pool: delete or disable the others.',
    }])
    assert.match(scheduleKeeps(C2, all).notices?.[0].warning ?? '', /so each run of this schedule or 'C one' leaves at most 3\./)
    assert.match(scheduleKeeps(C3, all).notices?.[0].warning ?? '', /so each run of 'C one' or 'C two' leaves at most 3\./)
    // Why the sentence must name the runners: driven through the real planner,
    // a burst of the 9-schedule leaves more than 3 of the pool's hourlies.
    const burst = poolTrace([C1, C2, C3], ['c1', 'c2', ...Array.from<string>({ length: 10 }).fill('c3')], 'hourly')
    for (const step of burst.filter(x => x.id === 'c3').slice(-3))
      assert.ok(step.left > 3, `a run of the 9 schedule left ${step.left}`)
  })

  it('the same shape with two effective 0s: each row names the runs that leave only the newest', () => {
    const Z1 = { ...H, id: 'z1', name: 'Zero one', retention: { hourly: 0 } }
    const Z2 = { ...H, id: 'z2', name: 'Zero two', retention: { hourly: 0 } }
    const F = { ...H, id: 'f', name: 'Four', retention: { hourly: 4 } }
    const all = { schedules: [Z1, Z2, F], complete: true }
    assert.match(scheduleKeeps(Z1, all).notices?.[0].warning ?? '', /so each run of this schedule or 'Zero two' leaves only the newest\./)
    assert.match(scheduleKeeps(Z2, all).notices?.[0].warning ?? '', /so each run of this schedule or 'Zero one' leaves only the newest\./)
    assert.match(scheduleKeeps(F, all).notices?.[0].warning ?? '', /so each run of 'Zero one' or 'Zero two' leaves only the newest\./)
    // The bare claim would be false: a run of the 4-schedule leaves 4.
    const burst = poolTrace([Z1, Z2, F], ['z1', 'z2', ...Array.from<string>({ length: 5 }).fill('f')], 'hourly')
    assert.ok(burst.at(-1)!.left > 1, JSON.stringify(burst))
  })

  it('all three schedules share the smallest count: the bare "each run" is the true sentence', () => {
    const A = { ...H, id: 'a3', name: 'Hourly A', retention: { hourly: 3 } }
    const B = { ...H, id: 'b3', name: 'Hourly B', retention: { hourly: 3 } }
    const C = { ...H, id: 'c3', name: 'Hourly C', retention: { hourly: 3 } }
    const all = { schedules: [A, B, C], complete: true }
    for (const s of [A, B, C])
      assert.match(scheduleKeeps(s, all).notices?.[0].warning ?? '', /These 3 schedules prune the pool's hourly snapshots, so each run leaves at most 3\./)
  })

  it('a stored other-bucket sibling: each of its runs leaves at most its 36, and the way out is one edit the door accepts', () => {
    eachRunLeavesAtMost([H, D], 'd', 'h', 'hourly', 36)
    assert.deepEqual(scheduleKeeps(H, LIST).notices, [{
      code: 'pruned-by-other-schedule',
      warning: 'Schedule \'Daily vault\' also prunes this pool\'s hourly snapshots: its retention has a "keep hourly" count. Both schedules prune '
        + 'the pool\'s hourly snapshots, so each run of \'Daily vault\' leaves at most 36. '
        + 'Edit \'Daily vault\' and pick a retention preset, or set only its "keep daily" and clear every other count.',
    }])
  })

  it('the way out works for every stored legacy shape: either form of the edit passes the door', () => {
    const shapes: SnapshotSchedule[] = [
      { ...D, id: 'no-own', name: 'No own count', retention: { hourly: 36 } },
      { ...D, id: 'several', name: 'Several', retention: { daily: 30, hourly: 36, weekly: 4 } },
      { ...D, id: 'old-balanced', name: 'Old balanced', cadence: 'weekly', retention: { hourly: 36, daily: 30, monthly: 12 } },
      { ...D, id: 'zero', name: 'Zero', retention: { daily: 2, hourly: 0 } },
    ]
    for (const legacy of shapes) {
      assert.notEqual(retentionRefusal(legacy), null, `${legacy.id} is refused as stored`)
      // The sentence each notice carries for it names its own cadence.
      const own = scheduleKeeps(legacy).notices?.[0].warning ?? ''
      assert.ok(own.endsWith(`Edit the schedule and pick a retention preset, or set only its "keep ${legacy.cadence}" and clear every other count.`), own)
      // "pick a retention preset": every tier of its cadence.
      for (const tier of TIERS)
        assert.equal(retentionRefusal({ ...legacy, retention: { [legacy.cadence]: SNAPSHOT_RETENTION_PRESETS[legacy.cadence][tier] } }), null, `${legacy.id} ${tier}`)
      // "set only its keep <cadence> and clear every other count".
      assert.equal(retentionRefusal({ ...legacy, retention: { [legacy.cadence]: 7 } }), null, legacy.id)
    }
  })

  it('a DISABLED schedule is no sibling (its timer never fires)', () => {
    const [A, B] = pair('Hourly 48', { hourly: 48 }, 'Hourly 12', { hourly: 12 })
    assert.equal(scheduleKeeps(A, { schedules: [A, { ...B, enabled: false }], complete: true }).notices, undefined)
  })

  it('an effective 0 is only the newest, never "(0)": two unset hourly rows (hy4 T20)', () => {
    const [A, B] = pair('Hourly A', {}, 'Hourly B', { hourly: 0 })
    eachRunLeavesAtMost([A, B], 'a', 'b', 'hourly', 1)
    eachRunLeavesAtMost([A, B], 'b', 'a', 'hourly', 1)
    const keeps = scheduleKeeps(A, { schedules: [A, B], complete: true })
    assert.equal(keeps.ownBucket, 'unset')
    assert.equal(keeps.scope, 'pool')
    assert.equal(keeps.ownBucket === 'unset' && keeps.warning, 'ANAS keeps only the newest hourly snapshot on this Hybrid RAID pool, across all schedules: this schedule\'s retention keeps 0 hourly snapshots. '
    + 'Edit the schedule and set "keep hourly" to how many to keep, or pick a retention preset.')
    assert.match(keeps.notices?.[0].warning ?? '', /so each run leaves only the newest\. Keep one hourly schedule per pool: delete or disable the other\.$/)
    assert.ok(!/\(0\)/.test(JSON.stringify(keeps)))
  })

  it('a stored other-bucket "keep hourly" of 0 removes them all at its runs, and the unset hourly row is told (hy4 T21)', () => {
    const H0 = { ...H, id: 'h0', name: 'Hourly zero', retention: {} }
    const D0 = { ...D, id: 'd0', name: 'Daily zero', retention: { daily: 2, hourly: 0 } }
    eachRunLeavesAtMost([H0, D0], 'd0', 'h0', 'hourly', 0)
    assert.match(scheduleKeeps(H0, { schedules: [H0, D0], complete: true }).notices?.[0].warning ?? '', /so each run of 'Daily zero' removes all of them\. Edit 'Daily zero' and pick a retention preset, or set only its "keep daily" and clear every other count\.$/)
    assert.equal(scheduleKeeps(D0).notices?.[0].warning, 'ANAS removes every hourly snapshot on this Hybrid RAID pool at each run of this schedule, because its "keep hourly" is 0. '
    + 'Edit the schedule and pick a retention preset, or set only its "keep daily" and clear every other count.')
  })

  it('a sibling whose name another schedule on the pool shares is told apart by its id', () => {
    const [A, B] = pair('Hourly', { hourly: 48 }, 'Hourly', { hourly: 12 })
    assert.match(scheduleKeeps(A, { schedules: [A, B], complete: true }).notices?.[0].warning ?? '', /^Schedule 'Hourly' \(id b\) also takes hourly snapshots/)
  })

  it('a schedule list that was not read whole is said, never read as "no sibling"', () => {
    assert.deepEqual(scheduleKeeps(H, { schedules: [H], complete: false }).notices, [{
      code: 'siblings-unread',
      warning: 'ANAS could not read every snapshot schedule on this node, so it cannot tell whether another schedule on this Hybrid RAID pool prunes this pool\'s hourly snapshots too. '
        + 'Reload the view; the dashboard names any schedule unit ANAS cannot read.',
    }])
  })

  it('a schedule on another pool, or on ZFS, is no sibling; ZFS rows carry no notice and keep the per-schedule scope', () => {
    const elsewhere = { ...D, id: 'e', target: { kind: 'ahr' as const, pool: 'attic' } }
    assert.equal(scheduleKeeps(H, { schedules: [H, elsewhere], complete: true }).notices, undefined)
    const zH = { ...H, target: { kind: 'zfs' as const, dataset: 'tank' } }
    const zD = { ...D, target: { kind: 'zfs' as const, dataset: 'tank' } }
    assert.deepEqual(scheduleKeeps(zD, { schedules: [zH, zD], complete: false }), { bucket: 'daily', count: 30, ownBucket: 'counted', scope: 'schedule' })
    assert.deepEqual(scheduleKeeps(zH, { schedules: [zH, zD], complete: true }), { bucket: 'hourly', count: 48, ownBucket: 'counted', scope: 'schedule' })
  })

  it('the door refuses another bucket on a Hybrid RAID schedule, a count of 0 included, and names the way out', () => {
    const msg = 'This daily schedule can set only "keep daily" on a Hybrid RAID pool. Remove "keep hourly". '
      + 'To keep hourly snapshots, create an hourly schedule on this pool. A Hybrid RAID pool does not record which schedule took a snapshot, so that count would prune other schedules\' snapshots.'
    assert.equal(retentionRefusal(D), msg)
    assert.equal(retentionRefusal({ ...D, retention: { daily: 30, hourly: 0 } }), msg)
    assert.equal(retentionRefusal({ ...D, retention: { daily: 30, hourly: 36, monthly: 12 } }), 'This daily schedule can set only "keep daily" on a Hybrid RAID pool. Remove "keep hourly" and "keep monthly". '
    + 'To keep hourly or monthly snapshots, create an hourly or a monthly schedule on this pool. A Hybrid RAID pool does not record which schedule took a snapshot, so those counts would prune other schedules\' snapshots.')
    // The own-bucket refusal answers first.
    assert.equal(retentionRefusal({ ...D, retention: { hourly: 36 } }), ownBucketUnsetRefusal('daily'))
  })

  // rt2 wording: the refusal's exact sentences are the operator's (one owner:
  // retentionRefusal). These are the four shapes it is written for.
  it('the refusal sentences are exactly the approved wording, on every shape', () => {
    // Own cadence hourly, others daily and monthly; own cadence daily, one other.
    assert.equal(retentionRefusal({ ...H, retention: { hourly: 24, daily: 30, monthly: 12 } }), 'This hourly schedule can set only "keep hourly" on a Hybrid RAID pool. Remove "keep daily" and "keep monthly". To keep daily or monthly snapshots, create a daily or a monthly schedule on this pool. '
    + 'A Hybrid RAID pool does not record which schedule took a snapshot, so those counts would prune other schedules\' snapshots.')
    assert.equal(retentionRefusal(D), 'This daily schedule can set only "keep daily" on a Hybrid RAID pool. Remove "keep hourly". To keep hourly snapshots, create an hourly schedule on this pool. '
    + 'A Hybrid RAID pool does not record which schedule took a snapshot, so that count would prune other schedules\' snapshots.')
    // Three others, listed in bucket order; and the frequently bucket, said
    // by its operator word (cr5.rt wording).
    assert.equal(retentionRefusal({ ...D, cadence: 'weekly', retention: { weekly: 4, hourly: 36, daily: 30, monthly: 12 } }), 'This weekly schedule can set only "keep weekly" on a Hybrid RAID pool. Remove "keep hourly", "keep daily" and "keep monthly". To keep hourly, daily or monthly snapshots, create an hourly, a daily or a monthly schedule on this pool. '
    + 'A Hybrid RAID pool does not record which schedule took a snapshot, so those counts would prune other schedules\' snapshots.')
    assert.equal(retentionRefusal({ ...D, retention: { daily: 30, frequently: 4 } }), 'This daily schedule can set only "keep daily" on a Hybrid RAID pool. Remove "keep 15-minute". To keep 15-minute snapshots, create a 15-minute schedule on this pool. '
    + 'A Hybrid RAID pool does not record which schedule took a snapshot, so that count would prune other schedules\' snapshots.')
  })

  it('ZFS keeps other buckets; every preset passes the door on both filesystems', () => {
    assert.equal(retentionRefusal({ ...D, target: { kind: 'zfs', dataset: 'tank' } }), null)
    for (const target of [POOL, { kind: 'zfs' as const, dataset: 'tank' }]) {
      for (const cadence of CADENCES) {
        for (const tier of TIERS)
          assert.equal(retentionRefusal(schedule(cadence, { [cadence]: SNAPSHOT_RETENTION_PRESETS[cadence][tier] }, target)), null, `${target.kind} ${cadence} ${tier}`)
      }
    }
  })
})

// Fold 4 (operator ruling 2026-12-06): Disable is never refused for a
// retention the operator did not change. retentionRefusal takes the stored
// schedule from the PUT; the comparison's own edges live here.
describe('cr5.rt fold 4 — a disable that leaves the cadence and retention as stored is not refused', () => {
  const Z = { kind: 'zfs' as const, dataset: 'tank/media' }
  const OTHER_WEEKLY: SnapshotSchedule = { id: 'old', name: 'Old', target: Z, cadence: 'weekly', retention: { hourly: 36, daily: 30, monthly: 12 }, enabled: true, notify: 'on-failure' }
  // The Hybrid RAID bad shape (fold 1's `D` lives in that describe).
  const POOL_DAILY: SnapshotSchedule = { id: 'pd', name: 'Pool daily', target: { kind: 'ahr', pool: 'vault' }, cadence: 'daily', retention: { daily: 30, hourly: 36 }, enabled: true, notify: 'on-failure' }
  const otherBucketMsg = 'This daily schedule can set only "keep daily" on a Hybrid RAID pool. Remove "keep hourly". '
    + 'To keep hourly snapshots, create an hourly schedule on this pool. A Hybrid RAID pool does not record which schedule took a snapshot, so that count would prune other schedules\' snapshots.'

  it('both bad shapes disable with the stored cadence and retention; the same body enabling is refused', () => {
    assert.equal(retentionRefusal({ ...OTHER_WEEKLY, enabled: false }, OTHER_WEEKLY), null, 'ZFS: no count for its own bucket')
    assert.equal(retentionRefusal({ ...POOL_DAILY, enabled: false }, POOL_DAILY), null, 'Hybrid RAID: a count for another bucket')
    // (a) AND (b): an enable of the untouched shape is refused exactly as today.
    assert.equal(retentionRefusal(OTHER_WEEKLY, { ...OTHER_WEEKLY, enabled: false }), ownBucketUnsetRefusal('weekly'))
    assert.equal(retentionRefusal(POOL_DAILY, { ...POOL_DAILY, enabled: false }), otherBucketMsg)
  })

  it('key order is no difference: the same keys in another order disable freely', () => {
    assert.equal(retentionRefusal(
      { ...OTHER_WEEKLY, enabled: false, retention: { monthly: 12, hourly: 36, daily: 30 } },
      OTHER_WEEKLY,
    ), null)
  })

  it('a key present on one side and absent on the other IS a difference, 0 included, though both mean the same effective 0', () => {
    const stored: SnapshotSchedule = { ...OTHER_WEEKLY, retention: {} }
    assert.equal(retentionRefusal({ ...OTHER_WEEKLY, enabled: false, retention: {} }, stored), null, 'absent both sides: same')
    assert.equal(retentionRefusal({ ...OTHER_WEEKLY, enabled: false, retention: { weekly: 0 } }, stored), ownBucketUnsetRefusal('weekly'), 'a present 0 the stored schedule did not have: changed')
    assert.equal(retentionRefusal({ ...OTHER_WEEKLY, enabled: false, retention: {} }, { ...stored, retention: { weekly: 0 } }), ownBucketUnsetRefusal('weekly'), 'a 0 the body drops: changed')
  })

  it('the cadence is part of the comparison: a disabled edit to another cadence is refused', () => {
    // Stored daily (its own count 30 present), the PUT lands on weekly.
    assert.equal(retentionRefusal({ ...OTHER_WEEKLY, enabled: false }, { ...OTHER_WEEKLY, cadence: 'daily' }), ownBucketUnsetRefusal('weekly'))
  })

  it('a create has no stored schedule: even a disabled bad body is refused, on both filesystems', () => {
    assert.equal(retentionRefusal({ ...OTHER_WEEKLY, enabled: false }), ownBucketUnsetRefusal('weekly'))
    assert.equal(retentionRefusal({ ...POOL_DAILY, enabled: false }), otherBucketMsg)
  })
})
