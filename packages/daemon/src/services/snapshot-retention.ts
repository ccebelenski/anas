import type { RetentionNotice, RetentionPlan, RetentionPolicy, ScheduledSnapshot, ScheduleRetentionKeeps, SnapshotSchedule } from '@anas/shared'
import { RetentionBucket, retentionBucketWord } from '@anas/shared'
import { isTransientRunSnapshot, parseScheduledName } from './snapshot-naming.js'

/**
 * The uniform retention engine (Epic 17) — pure computation, no I/O. Encodes
 * sanoid's proven retention model (docs/SCHEDULES-GROUND-TRUTH.md) so the
 * edge-case correctness is inherited rather than reinvented, and applies it
 * IDENTICALLY to ZFS and AHR snapshots (the uniformity principle):
 *
 *   1. Only ANAS-created snapshots (`source: 'anas'`, i.e. names that parse as
 *      `anas-<bucket>-<utc>`) are eligible. `source: 'other'` — replication
 *      bases, manual ZFS snapshots, AHR-manual snapshots — are NEVER pruned and
 *      appear in NONE of the plan's sets (outside ANAS retention entirely).
 *   2. HELD snapshots (`held: true` — a ZFS `zfs hold`, e.g. a replication base)
 *      never take a bucket slot: the keep/prune decision is made over the
 *      UNHELD snapshots only, so a hold never shrinks retention depth (the
 *      holds-vs-prune trap, GT-7). Which held snapshots to REPORT is a second,
 *      as-if-unheld plan over all of them: a held snapshot that plan would
 *      prune goes to `skippedHeld` (retained, surfaced as intentionally kept);
 *      one it would keep is kept silently — replication holds its newest sent
 *      snapshot, which the policy keeps anyway, and that must not make every
 *      run a warning. btrfs snapshots are never held.
 *   3. Each remaining snapshot is bucketed by the period encoded in its NAME.
 *      Within a bucket, the N newest (by the name's UTC timestamp) are kept;
 *      the rest are pruned. A bucket ABSENT from the policy is left alone
 *      (story ident.1, audit #1): its snapshots are kept and take no part in
 *      the plan — a "minimal" policy never erases a sibling schedule's
 *      hourlies. (`0` is still "keep none"; a schedule's own cadence bucket is
 *      made present by the caller — {@link effectiveRetention}.)
 *   4. The most recent snapshot overall is ALWAYS kept, even if its bucket's
 *      count is `0` — sanoid's absolute always-keep-newest guarantee. "Most
 *      recent" is the newest snapshot at-or-before `now` (a future-dated,
 *      clock-skewed snapshot cannot claim the guarantee); if every eligible
 *      snapshot is future-dated, the newest overall is protected instead, so at
 *      least one snapshot always survives. Snapshots of absent buckets are not
 *      eligible, so the guarantee is over the planned buckets.
 *
 * ⚠ TRANSIENT BACKUP SNAPSHOTS ARE OUTSIDE RETENTION ENTIRELY (backup2.3). A
 * snapshot-consistent backup run takes `anas-backup-<task>-<ts>`, backs up from
 * it and destroys it in a `finally` — the run owns that lifetime end to end.
 * They are dropped BEFORE anything else here, so they never occupy a bucket
 * slot, never displace a real snapshot from a keep budget, never claim the
 * always-keep-newest guarantee, and are never handed to `zfs destroy` by a
 * prune. The predicate is the one shared with replication (snapshot-naming.ts).
 */
export function planRetention(
  snapshots: ScheduledSnapshot[],
  policy: RetentionPolicy,
  now: Date = new Date(),
): RetentionPlan {
  const durable = snapshots.filter(s => !isTransientRunSnapshot(s.name))
  const anas = durable.filter(s => s.source === 'anas')
  // Rule 3's absent-bucket half: a snapshot of a bucket the policy does not
  // name is kept, outside the plan (an unparseable `anas` name is kept by
  // keepOrPrune, so it stays in the planned set to land there).
  const absent = anas.filter(s => !inPolicy(s, policy))
  const planned = anas.filter(s => inPolicy(s, policy))
  const held = planned.filter(s => s.held === true)

  // (1) The decision: unheld snapshots only — a held one never takes a slot.
  const decision = keepOrPrune(planned.filter(s => s.held !== true), policy, now)
  if (held.length === 0)
    return { keep: [...decision.keep, ...absent], prune: decision.prune, skippedHeld: [] }

  // (2) The report: which held snapshots an as-if-unheld plan would prune.
  const asIfUnheld = keepOrPrune(planned, policy, now)
  const skippedHeld = asIfUnheld.prune.filter(s => s.held === true)
  const silent = held.filter(s => !skippedHeld.includes(s))
  return { keep: [...decision.keep, ...silent, ...absent], prune: decision.prune, skippedHeld }
}

/**
 * Is `snap`'s name-encoded bucket one the policy names (any count, `0`
 * included)? A name that does not parse counts as planned — keepOrPrune keeps
 * it defensively.
 */
function inPolicy(snap: ScheduledSnapshot, policy: RetentionPolicy): boolean {
  const parsed = parseScheduledName(snap.name)
  return !parsed || policy[parsed.bucket] !== undefined
}

/**
 * The policy a schedule prunes its own snapshots with (story ident.1): its
 * retention, with its OWN cadence bucket made present (`0` when absent). The
 * absent-bucket rule leaves a bucket the policy does not name alone — right for
 * a sibling's snapshots, wrong for the ones this schedule takes, which would
 * then grow without bound (an hourly schedule on the "minimal" daily/weekly
 * preset). With the cadence bucket at `0` such a schedule keeps its newest, as
 * before.
 */
export function effectiveRetention(schedule: { cadence: RetentionBucket, retention: RetentionPolicy }): RetentionPolicy {
  if (schedule.retention[schedule.cadence] !== undefined)
    return schedule.retention
  return { ...schedule.retention, [schedule.cadence]: 0 }
}

/** What {@link scheduleKeeps} and {@link retentionRefusal} read of a schedule. */
export type KeepsSubject = Pick<SnapshotSchedule, 'id' | 'name' | 'target' | 'cadence' | 'retention' | 'enabled'>

/**
 * The node's schedules as the caller read them, and whether that read was
 * whole (`readScheduleList`). Only a Hybrid RAID row asks it.
 */
export interface KeepsSiblings {
  schedules: readonly KeepsSubject[]
  complete: boolean
}

/**
 * What retention keeps of the snapshots a schedule takes (cr5.rt) — the one
 * answer the grid, the detail, the notification and the create/update gate
 * read. A schedule takes snapshots into its own cadence bucket only, so its
 * effective count for that bucket is the history it keeps; on ZFS a count for
 * any other bucket keeps none of them. With no count above 0 the always-kept
 * newest is all that survives a fire: `unset`, with the warning that says so.
 *
 * Hybrid RAID (folds 1 and 2): with no ownership stamp, the snapshots of one
 * period are ONE pool-wide set, and a fire prunes every period its policy
 * names across the pool, whichever schedule took the snapshots. So the count
 * is the pool's (`scope: 'pool'`), and the `notices` say what else prunes that
 * set: this schedule's counts for other periods (a shape the door now refuses,
 * kept when stored), and, when `siblings` is given, every other ENABLED
 * schedule on the pool that takes this period or names it, whatever the
 * counts, or that the list could not be read whole.
 */
export function scheduleKeeps(schedule: KeepsSubject, siblings?: KeepsSiblings): ScheduleRetentionKeeps {
  const bucket = schedule.cadence
  const count = effectiveRetention(schedule)[bucket] ?? 0
  const pool = schedule.target.kind === 'ahr'
  const scope = pool ? 'pool' : 'schedule'
  const notices = ahrNotices(schedule, count, siblings)
  const extra = notices.length ? { notices } : {}
  if (count > 0)
    return { bucket, count, ownBucket: 'counted', scope, ...extra }
  // The operator word of the bucket (cr5.rt wording); `bucket` itself stays
  // the stored key everywhere it is a key.
  const word = retentionBucketWord(bucket)
  return {
    bucket,
    count: 1,
    ownBucket: 'unset',
    scope,
    warning: `${pool
      ? `ANAS keeps only the newest ${word} snapshot on this Hybrid RAID pool, across all schedules: this schedule's retention keeps 0 ${word} snapshots. `
      : `ANAS keeps only the newest snapshot this schedule takes: its retention keeps 0 ${word} snapshots. `
    }Edit the schedule and set "keep ${word}" to how many to keep, or pick a retention preset.`,
    ...extra,
  }
}

/**
 * The 400 a create or update answers, or null when the retention may be
 * written (cr5.rt, fold 1): first an own bucket with no count above 0, then,
 * on a Hybrid RAID target, any count for another bucket (0 included: a present
 * 0 prunes that whole period on the pool down to the newest snapshot).
 *
 * Fold 4 (operator ruling 2026-12-06): `stored` is the schedule as the store
 * holds it — a PUT gives it, a create has none and is always checked. A PUT
 * that DISABLES the schedule and leaves its cadence and retention exactly as
 * stored is never refused for that retention: ANAS must always let the
 * operator turn a stored schedule off, even one this rule would not write.
 */
export function retentionRefusal(schedule: KeepsSubject, stored?: KeepsSubject): string | null {
  if (stored && schedule.enabled === false && cadenceAndRetentionUnchanged(schedule, stored))
    return null
  const keeps = scheduleKeeps(schedule)
  if (keeps.ownBucket === 'unset')
    return ownBucketUnsetRefusal(keeps.bucket)
  const others = ahrOtherBuckets(schedule)
  if (others.length === 0)
    return null
  // Operator text names every bucket by its word (cr5.rt wording); the
  // article rides the word (`an hourly`, `a 15-minute`).
  const words = others.map(retentionBucketWord)
  const cadenceWord = retentionBucketWord(schedule.cadence)
  const fields = andList(words.map(w => `"keep ${w}"`))
  const replacements = andList(words.map(w => `${w === 'hourly' ? 'an' : 'a'} ${w}`), 'or')
  return `This ${cadenceWord} schedule can set only "keep ${cadenceWord}" on a Hybrid RAID pool. `
    + `Remove ${fields}. To keep ${andList(words, 'or')} snapshots, create ${replacements} schedule on this pool. `
    + `A Hybrid RAID pool does not record which schedule took a snapshot, so ${others.length === 1 ? 'that count' : 'those counts'} would prune other schedules' snapshots.`
}

/**
 * Does `schedule` carry the stored schedule's cadence and retention exactly —
 * every bucket the one names, the other names with the same count (a key
 * present on one side, `0` included, and absent on the other IS a difference;
 * key order is not)? Both sides are schema-validated, so every retention key
 * is a bucket. cr5.rt fold 4.
 */
function cadenceAndRetentionUnchanged(schedule: KeepsSubject, stored: KeepsSubject): boolean {
  return schedule.cadence === stored.cadence
    && RetentionBucket.options.every(bucket => schedule.retention[bucket] === stored.retention[bucket])
}

/** The 400 a create or update answers when {@link scheduleKeeps} is `unset` (cr5.rt). */
export function ownBucketUnsetRefusal(bucket: RetentionBucket): string {
  const word = retentionBucketWord(bucket)
  return `ANAS would keep only the newest snapshot this schedule takes: its retention keeps 0 ${word} snapshots. `
    + `Set "keep ${word}" to how many to keep, or pick a retention preset.`
}

/** The periods other than its own a Hybrid RAID schedule's policy names (any count); none on ZFS. */
function ahrOtherBuckets(schedule: KeepsSubject): RetentionBucket[] {
  if (schedule.target.kind !== 'ahr')
    return []
  return RetentionBucket.options.filter(b => b !== schedule.cadence && schedule.retention[b] !== undefined)
}

/** `a`, `a and b`, `a, b and c`; with the join word `or`: `a or b`, `a, b or c`. */
function andList(items: string[], join: 'and' | 'or' = 'and'): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} ${join} ${items.at(-1)}`
}

/** The Hybrid RAID notices of {@link scheduleKeeps}; none on ZFS, where the stamp scopes every prune. */
function ahrNotices(schedule: KeepsSubject, count: number, siblings?: KeepsSiblings): RetentionNotice[] {
  const target = schedule.target
  if (target.kind !== 'ahr')
    return []
  const bucket = schedule.cadence
  const notices: RetentionNotice[] = []
  const others = ahrOtherBuckets(schedule)
  if (others.length)
    notices.push({ code: 'prunes-other-schedules', warning: prunesOthersWarning(schedule, others) })
  if (!siblings)
    return notices
  // Fold 2: by rule, not by comparison. Every other ENABLED schedule on the
  // pool that takes this period, or whose stored policy names it, prunes the
  // same pool-wide set to its own count, so the pool keeps the smallest.
  const onPool = siblings.schedules.filter(o => o.target.kind === 'ahr' && o.target.pool === target.pool)
  const pruners = onPool.filter(o => o.id !== schedule.id && o.enabled
    && (o.cadence === bucket || o.retention[bucket] !== undefined))
  if (pruners.length)
    notices.push({ code: 'pruned-by-other-schedule', warning: siblingWarning(bucket, count, pruners, onPool) })
  if (!siblings.complete) {
    notices.push({
      code: 'siblings-unread',
      warning: `ANAS could not read every snapshot schedule on this node, so it cannot tell whether another schedule on this Hybrid RAID pool prunes this pool's ${retentionBucketWord(bucket)} snapshots too. `
        + 'Reload the view; the dashboard names any schedule unit ANAS cannot read.',
    })
  }
  return notices
}

/**
 * The way out of a stored Hybrid RAID policy that names other periods (fold
 * 3): one edit the door accepts for every stored shape — no count for its own
 * period, several other periods, the old three-period preset. Every preset is
 * exactly one count for the schedule's own period, and so is the second form.
 * `who` is "the schedule" on its own row, the sibling's label on another row.
 */
function editToOwnCountFix(who: string, cadence: RetentionBucket): string {
  return `Edit ${who} and pick a retention preset, or set only its "keep ${retentionBucketWord(cadence)}" and clear every other count.`
}

/** What a Hybrid RAID schedule's counts for other periods do to the pool (fold 1); a 0 is said as removal, never "(0)". */
function prunesOthersWarning(schedule: KeepsSubject, others: RetentionBucket[]): string {
  const fix = editToOwnCountFix('the schedule', schedule.cadence)
  if (others.length === 1) {
    const b = others[0]
    const word = retentionBucketWord(b)
    const n = schedule.retention[b] ?? 0
    return n > 0
      ? `ANAS prunes every ${word} snapshot on this Hybrid RAID pool to this schedule's "keep ${word}" count (${n}). ${fix}`
      : `ANAS removes every ${word} snapshot on this Hybrid RAID pool at each run of this schedule, because its "keep ${word}" is 0. ${fix}`
  }
  const words = others.map(retentionBucketWord)
  const counts = andList(others.map((b, i) => {
    const n = schedule.retention[b] ?? 0
    return `"keep ${words[i]}" (${n > 0 ? n : 'none kept'})`
  }))
  return `ANAS prunes every ${andList(words)} snapshot on this Hybrid RAID pool to this schedule's ${counts} counts. ${fix}`
}

/**
 * The sibling notice (fold 2): who else prunes this pool's `bucket` set, what
 * a run does to it, and the way out that works. Fold 3: the outcome is said
 * of the RUN of the schedule(s) with the smallest count ("leaves at most N"),
 * never as a standing total, which a run of a larger count overturns until
 * the smallest runs again. An effective 0 of a schedule of this period leaves
 * only the newest; one of another period, whose own new snapshot is the
 * newest of its run, removes them all. A sibling whose name another schedule
 * on the pool shares is told apart by its id.
 */
function siblingWarning(bucket: RetentionBucket, count: number, pruners: KeepsSubject[], onPool: readonly KeepsSubject[]): string {
  const word = retentionBucketWord(bucket)
  const label = (o: KeepsSubject): string =>
    onPool.filter(x => x.name === o.name).length > 1 ? `'${o.name}' (id ${o.id})` : `'${o.name}'`
  const same = pruners.filter(o => o.cadence === bucket)
  const named = pruners.filter(o => o.cadence !== bucket)
  const clauses = [
    ...same.map(o => `Schedule ${label(o)} also takes ${word} snapshots on this Hybrid RAID pool.`),
    ...named.map(o => `Schedule ${label(o)} also prunes this pool's ${word} snapshots: its retention has a "keep ${word}" count.`),
  ]
  const clearer = named.find(o => (o.retention[bucket] ?? 0) === 0)
  const countOf = (o: KeepsSubject): number => effectiveRetention(o)[bucket] ?? 0
  const least = Math.min(count, ...pruners.map(countOf))
  // The bare "each run" is said only when every schedule the subject covers
  // (this one and every pruner) shares the smallest count; otherwise the
  // sentence names exactly the schedules whose run does it, joined with "or".
  const runnerNames = [...(count === least ? ['this schedule'] : []), ...pruners.filter(o => countOf(o) === least).map(label)]
  const runs = runnerNames.length === pruners.length + 1 ? 'each run' : `each run of ${andList(runnerNames, 'or')}`
  const outcome = clearer
    ? `so each run of ${label(clearer)} removes all of them.`
    : least > 0
      ? `so ${runs} leaves at most ${least}.`
      : `so ${runs} leaves only the newest.`
  const fixes: string[] = []
  if (same.length)
    fixes.push(`Keep one ${word} schedule per pool: delete or disable ${same.length === 1 ? 'the other' : 'the others'}.`)
  for (const o of named)
    fixes.push(editToOwnCountFix(label(o), o.cadence))
  const subject = pruners.length === 1 ? 'Both schedules' : `These ${pruners.length + 1} schedules`
  return `${clauses.join(' ')} ${subject} prune the pool's ${word} snapshots, ${outcome} ${fixes.join(' ')}`
}

/**
 * Rules 3 and 4 over `eligible` (ANAS-sourced, durable): the N newest per
 * name-encoded bucket, plus the always-kept newest overall.
 */
function keepOrPrune(
  eligible: ScheduledSnapshot[],
  policy: RetentionPolicy,
  now: Date,
): { keep: ScheduledSnapshot[], prune: ScheduledSnapshot[] } {
  // Decode each eligible snapshot's period + timestamp from its name.
  const decoded = eligible.map(snap => ({ snap, parsed: parseScheduledName(snap.name) }))

  const keep: ScheduledSnapshot[] = []
  const prune: ScheduledSnapshot[] = []

  // Group by the name-encoded bucket; keep the N newest per bucket.
  const byBucket = new Map<RetentionBucket, { snap: ScheduledSnapshot, ts: Date }[]>()
  for (const { snap, parsed } of decoded) {
    // An `anas`-sourced snapshot whose name does not parse is anomalous — keep
    // it defensively (we only ever prune names we can fully account for).
    if (!parsed) {
      keep.push(snap)
      continue
    }
    const group = byBucket.get(parsed.bucket) ?? []
    group.push({ snap, ts: parsed.timestamp })
    byBucket.set(parsed.bucket, group)
  }

  for (const [bucket, group] of byBucket) {
    group.sort((a, b) => b.ts.getTime() - a.ts.getTime()) // newest first
    const n = policy[bucket] ?? 0 // present by construction (planRetention filtered absent buckets)
    group.forEach((e, i) => (i < n ? keep : prune).push(e.snap))
  }

  // Always keep the most recent overall (sanoid's absolute guarantee).
  const dated = decoded.flatMap(d => (d.parsed ? [{ snap: d.snap, ts: d.parsed.timestamp }] : []))
  if (dated.length > 0) {
    const nowMs = now.getTime()
    const atOrBefore = dated.filter(e => e.ts.getTime() <= nowMs)
    const pool = atOrBefore.length > 0 ? atOrBefore : dated
    const newest = pool.reduce((max, e) => (e.ts.getTime() > max.ts.getTime() ? e : max))
    const idx = prune.indexOf(newest.snap)
    if (idx !== -1) {
      prune.splice(idx, 1)
      keep.push(newest.snap)
    }
  }

  return { keep, prune }
}
