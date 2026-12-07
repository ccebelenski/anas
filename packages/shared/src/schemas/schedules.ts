import { z } from 'zod'
import { DatasetPath, excludeShapeIssue, ISODateTime, NotifyMode, PoolName, SingleLine } from './common.js'
import { TaskTimeOfDay, TaskWeekday } from './task-cadence.js'
import { ScanFunction } from './zfs.js'

// ============================================================================
// Uniform snapshot schedules (Epic 17 — Schedules; docs/SCHEDULES-DESIGN.md).
//
// The guiding principle: ZFS and AHR function EXACTLY THE SAME with respect to
// snapshots, scrubbing, and pruning — one uniform user experience — even though
// the underlying mechanisms differ. A schedule targets either a ZFS dataset or
// an AHR pool; ANAS takes/prunes/lists snapshots through one policy and one set
// of shapes, dispatching to the filesystem-appropriate backend behind them.
//
// Stage 1 (this file) is the uniform CORE: the schedule descriptor, the
// retention policy + plan, and the inventory shape. The systemd timer/schedule
// store, routes, scrub toggle, and UI are later stages. `cadence` here is a
// PLACEHOLDER descriptor — the timer stage owns the systemd OnCalendar
// translation; it is not modelled fully yet.
//
// Retention is LEARNED from sanoid (docs/SCHEDULES-GROUND-TRUTH.md): keep-N per
// named period bucket, always keep the most recent, prune only our own
// (naming-convention-scoped) snapshots, never a held one.
// ============================================================================

/**
 * The six retention period buckets, learned from sanoid. Every ANAS-scheduled
 * snapshot belongs to exactly one — recorded in its name (`anas-<bucket>-<utc>`)
 * by the cadence that created it. Retention keeps the N newest per bucket.
 */
export const RetentionBucket = z.enum([
  'frequently',
  'hourly',
  'daily',
  'weekly',
  'monthly',
  'yearly',
])
export type RetentionBucket = z.infer<typeof RetentionBucket>

/**
 * The word operator text shows for a bucket (cr5.rt wording, ruling
 * 2026-12-06): `15-minute` for `frequently` — "this frequently schedule" is
 * not grammatical — and the key itself for the other five. A DISPLAY word
 * only: the stored value, the enum, the snapshot name (`anas-frequently-<utc>`)
 * and every unit file keep `frequently`. Every sentence, label and
 * notification line that names a bucket derives its word here, and here
 * alone; the panel's BUCKETS labels are pinned equal to it by
 * edit-retarget.harness.mjs.
 */
export function retentionBucketWord(bucket: RetentionBucket): string {
  return bucket === 'frequently' ? '15-minute' : bucket
}

/**
 * A schedule's cadence — a PLACEHOLDER descriptor for stage 1. It names the
 * bucket a fired snapshot is taken into; the timer stage will translate it to a
 * concrete systemd `OnCalendar=` expression. Modelled as the bucket enum for
 * now (a `daily` cadence takes `anas-daily-<utc>` snapshots).
 */
export const SnapshotCadence = RetentionBucket
export type SnapshotCadence = z.infer<typeof SnapshotCadence>

/**
 * Keep-N per period bucket (learned from sanoid). Each value is the number of
 * that bucket's snapshots to retain. `0` means "prune this period down to
 * nothing" (sanoid's off/prune semantic, GT-7), subject to the
 * always-keep-most-recent-overall guarantee. An ABSENT bucket is left alone
 * (story ident.1, audit #1): its snapshots are not candidates at all, so a
 * "minimal" policy never erases a sibling schedule's hourlies. The one
 * exception is the schedule's OWN cadence bucket, which counts as `0` when
 * absent — a schedule always bounds the snapshots it takes. Since cr5.rt the
 * daemon refuses a create or update whose own bucket has no count above 0
 * (it would keep only the newest); a schedule already stored that way still
 * parses and is listed with a warning.
 */
export const RetentionPolicy = z.object({
  frequently: z.number().int().nonnegative().optional(),
  hourly: z.number().int().nonnegative().optional(),
  daily: z.number().int().nonnegative().optional(),
  weekly: z.number().int().nonnegative().optional(),
  monthly: z.number().int().nonnegative().optional(),
  yearly: z.number().int().nonnegative().optional(),
})
export type RetentionPolicy = z.infer<typeof RetentionPolicy>

/**
 * The retention presets the snapshot dialog offers, per cadence (cr5.rt). A
 * schedule takes snapshots into its OWN cadence bucket only, and a ZFS prune
 * reaches only the snapshots the schedule stamped, so a count for any other
 * bucket keeps none of what the schedule takes (on AHR, which has no stamp, it
 * prunes a sibling schedule's snapshots on the same pool instead). A preset is
 * therefore one count: the dialog sends `{ [cadence]: N }`. The panel
 * (69-snapshots.js) carries a copy, and edit-retarget.harness.mjs holds the
 * two equal.
 */
export const SNAPSHOT_RETENTION_PRESETS = {
  frequently: { minimal: 4, balanced: 8, aggressive: 96 },
  hourly: { minimal: 24, balanced: 36, aggressive: 48 },
  daily: { minimal: 7, balanced: 30, aggressive: 90 },
  weekly: { minimal: 4, balanced: 8, aggressive: 12 },
  monthly: { minimal: 6, balanced: 12, aggressive: 24 },
  yearly: { minimal: 2, balanced: 5, aggressive: 10 },
} as const satisfies Record<RetentionBucket, Record<'minimal' | 'balanced' | 'aggressive', number>>

/**
 * Something on a Hybrid RAID pool that makes a row's `count` untrue (cr5.rt
 * fold 1). AHR has no ownership stamp, so a schedule's retention prunes every
 * snapshot of each period it names on the pool, whichever schedule took it:
 *   - `prunes-other-schedules`: this schedule's policy names other periods
 *     (stored before the door refused it) and cuts other schedules' snapshots;
 *   - `pruned-by-other-schedule`: other enabled schedules on the pool take this
 *     schedule's period or name it, so they prune the same pool-wide set and
 *     the pool keeps the smallest count (fold 2: by rule, whatever the counts);
 *   - `siblings-unread`: the schedule list was not read whole, so the second
 *     question has no answer.
 * `warning` says what happens and the way out.
 */
export const RetentionNotice = z.object({
  code: z.enum(['prunes-other-schedules', 'pruned-by-other-schedule', 'siblings-unread']),
  warning: z.string(),
})
export type RetentionNotice = z.infer<typeof RetentionNotice>

/**
 * What retention keeps of the snapshots a schedule takes (cr5.rt), answered by
 * the retention owner (daemon services/snapshot-retention.ts) so no screen
 * derives it again. `count` is how many of the schedule's own `bucket`
 * snapshots its own policy keeps (the newest always survives). `ownBucket` is
 * `unset` when the policy has no count above 0 for that bucket: then each fire
 * keeps only the newest, and `warning` says so and how to fix it. `scope` says
 * whose snapshots the count is over (fold 2): `schedule` on ZFS (the ones this
 * schedule stamped), `pool` on Hybrid RAID (every snapshot of that period on
 * the pool, whichever schedule took it). `notices` (Hybrid RAID only, absent
 * when empty) name what else on the pool prunes that set, or this schedule's
 * counts for other periods.
 */
export const ScheduleRetentionKeeps = z.discriminatedUnion('ownBucket', [
  z.object({
    ownBucket: z.literal('counted'),
    bucket: RetentionBucket,
    count: z.number().int().positive(),
    scope: z.enum(['schedule', 'pool']),
    notices: z.array(RetentionNotice).optional(),
  }),
  z.object({
    ownBucket: z.literal('unset'),
    bucket: RetentionBucket,
    count: z.literal(1),
    scope: z.enum(['schedule', 'pool']),
    warning: z.string(),
    notices: z.array(RetentionNotice).optional(),
  }),
])
export type ScheduleRetentionKeeps = z.infer<typeof ScheduleRetentionKeeps>

/**
 * A snapshot schedule's target: either a ZFS dataset or an AHR pool. This is
 * the discriminant the uniform take/prune/list services dispatch on — the ONE
 * place the two filesystems diverge.
 */
export const SnapshotTarget = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('zfs'),
    /** Full ZFS dataset path (pool-qualified, e.g. `tank/media`). */
    dataset: DatasetPath,
  }),
  z.object({
    kind: z.literal('ahr'),
    /** AHR pool name (the btrfs pool whose `@data` is snapshotted). */
    pool: PoolName,
  }),
])
export type SnapshotTarget = z.infer<typeof SnapshotTarget>

/** Schedule identifier — a stable, filename-safe slug. */
export const ScheduleId = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[a-z0-9][\w.-]*$/i, 'Must start alphanumeric and contain only letters, digits, and . _ -')
export type ScheduleId = z.infer<typeof ScheduleId>

/** A snapshot schedule's day of the month (snaptime.1): 1 to 31; a shorter month fires on its last day. */
export const SnapshotDayOfMonth = z.number().int().min(1).max(31)
/** A yearly snapshot schedule's month (snaptime.1): 1 = January to 12 = December. */
export const SnapshotMonth = z.number().int().min(1).max(12)

/**
 * What an ABSENT fire field means (snaptime.1) — where every schedule fired
 * before the fields existed. A field set to its default is the same schedule
 * as one without it, so the store drops it (a dialog saved unchanged rewrites
 * no timer) and the generator keeps the shortcut word.
 */
export const SNAPSHOT_FIRE_DEFAULTS = { time: '00:00', weekday: 'Mon', dayOfMonth: 1, month: 1 } as const

/**
 * One rule broken by a schedule's fire shape (story snaptime.1, #83).
 */
export interface SnapshotFireShapeIssue {
  path: 'time' | 'weekday' | 'dayOfMonth' | 'month'
  message: string
}

/** The fields {@link snapshotFireShapeIssues} reads — the schedule, or a request preview of one. */
export interface SnapshotFireShape {
  cadence: SnapshotCadence
  time?: string | null
  weekday?: string | null
  dayOfMonth?: number | null
  month?: number | null
}

/**
 * Why a schedule's fire shape is impossible — or no reasons (story snaptime.1,
 * #83). The four fire fields are ADDITIVE: a schedule stored without them is
 * the schedule it always was, firing at midnight, on Monday, on the 1st. What
 * each cadence may carry:
 *
 *   - `time`       daily, weekly, monthly, yearly (refused on frequently/hourly,
 *                  which fire on their own interval, not at a time of day);
 *   - `weekday`    weekly only;
 *   - `dayOfMonth` monthly and yearly (a yearly fire landed on a date);
 *   - `month`      yearly only.
 *
 * Stated ONCE here so both boundaries hold it — the request body and the
 * stored unit JSON (the pattern the exclude rules use in the schema below). A `null`
 * field is a PUT's CLEAR instruction, not a set value, so it never trips a
 * rule: `{cadence: 'daily', time: null}` is a legal clear on any cadence.
 */
export function snapshotFireShapeIssues(schedule: SnapshotFireShape): SnapshotFireShapeIssue[] {
  const issues: SnapshotFireShapeIssue[] = []
  const { cadence } = schedule
  if (schedule.time != null && (cadence === 'frequently' || cadence === 'hourly')) {
    issues.push({
      path: 'time',
      message: cadence === 'hourly'
        ? 'An hourly schedule has no time of day — it fires every hour'
        : 'A schedule that fires every 15 minutes has no time of day',
    })
  }
  if (schedule.weekday != null && cadence !== 'weekly')
    issues.push({ path: 'weekday', message: 'Weekday applies to a weekly schedule only' })
  if (schedule.dayOfMonth != null && cadence !== 'monthly' && cadence !== 'yearly')
    issues.push({ path: 'dayOfMonth', message: 'Day of the month applies to a monthly or yearly schedule only' })
  if (schedule.month != null && cadence !== 'yearly')
    issues.push({ path: 'month', message: 'Month applies to a yearly schedule only' })
  return issues
}

/**
 * A snapshot schedule: take a snapshot of `target` on `cadence`, keeping it per
 * `retention`. The uniform record the Schedules screen edits — identical for a
 * ZFS dataset and an AHR pool; only `target.kind` decides the backend.
 */
export const SnapshotSchedule = z.object({
  /** Stable identifier (also the systemd unit instance name, later stage). */
  id: ScheduleId,
  /**
   * Human label shown in the grid. `SingleLine` (cr.51/C1): the name is
   * interpolated into the `Description=` line of the schedule's service AND
   * timer units, and systemd merges repeated sections — a newline in the name
   * would forge an extra directive (an `ExecStartPre=` run as root). No control
   * characters; spaces and printable text stay legal.
   */
  name: SingleLine.min(1),
  target: SnapshotTarget,
  /** How often a snapshot is taken (placeholder descriptor — see SnapshotCadence). */
  cadence: SnapshotCadence,
  /**
   * Story snaptime.1 (#83): the time of day the fire lands, on the cadences
   * that can carry one — `HH:MM`, the shared {@link TaskTimeOfDay} backup and
   * cloud tasks use, in the NODE's local time (the timer carries no zone, as
   * every ANAS timer). Absent = 00:00, where every schedule fired before the
   * field existed, so an upgrade rewrites no unit. `null` exists ONLY so a PUT
   * can clear a stored value; the unit writer drops it before storing.
   */
  time: TaskTimeOfDay.nullable().optional(),
  /**
   * Story snaptime.1 (#83): the weekday a weekly fire lands on, in systemd's
   * own spelling ({@link TaskWeekday}). Weekly only; absent = Mon. `null`
   * clears, like {@link time}.
   */
  weekday: TaskWeekday.nullable().optional(),
  /**
   * Story snaptime.1 (#83): the day of the month a monthly or yearly fire lands
   * on, 1 to 31. Absent = the 1st. A month SHORTER than the day fires on that
   * month's last day instead of being skipped (systemd's own last-day form —
   * the generator spells it; nothing is computed here). `null` clears, like
   * {@link time}.
   */
  dayOfMonth: SnapshotDayOfMonth.nullable().optional(),
  /**
   * Story snaptime.1 (#83): the month a yearly fire lands in, 1 to 12. Yearly
   * only; absent = January. `null` clears, like {@link time}.
   */
  month: SnapshotMonth.nullable().optional(),
  retention: RetentionPolicy,
  /** ZFS: `zfs snapshot -r` (recurse into children). AHR: n/a (whole @data). */
  recursive: z.boolean().optional(),
  /**
   * ZFS + `recursive` only (story snapx.1, #71): child datasets the recursive
   * schedule skips, each with its whole subtree. Every entry is a full dataset
   * path and a STRICT descendant of `target.dataset`. Absent or empty = the
   * plain `zfs snapshot -r` (unchanged). Non-empty = the runner expands the
   * target's tree, drops these subtrees, and takes the rest in ONE
   * `zfs snapshot a@n b@n …` call — atomic, the same consistency as `-r`.
   * Additive: a schedule stored before the field parses back without it.
   */
  exclude: z.array(DatasetPath).optional(),
  /** Whether the schedule is active (a disabled schedule keeps but never takes). */
  enabled: z.boolean(),
  /**
   * When a finished fire notifies through PVE (story 9.4, backup 16.12's modes).
   * DEFAULT `on-failure`, deliberately quieter than backup's `always`: a schedule
   * can fire every 15 minutes, so success mail per fire is spam. `always` is the
   * explicit opt-in for the operator who wants the take/prune receipt.
   *
   * Additive + defaulted, so a schedule STORED before the field existed parses
   * back as `on-failure` — exactly the failure-only behaviour 9.4 first shipped,
   * i.e. the upgrade changes nothing until someone opts in.
   */
  notify: NotifyMode.default('on-failure'),
}).superRefine((s, ctx) => {
  snapshotFireShapeIssues(s).forEach(i => ctx.addIssue({ code: 'custom', path: [i.path], message: i.message }))
  // snapx.1: the exclude list's shape rules, stated once in
  // {@link excludeShapeIssue} so every schema that carries a list (the schedule,
  // and since rrep.1a a recursive replication) holds them identically. Whether
  // each entry EXISTS is the daemon route's question (it reads the live tree).
  // The kind rule is this schedule's alone — a replication needs no such sentence.
  if ((s.exclude?.length ?? 0) === 0)
    return
  if (s.target.kind !== 'zfs') {
    ctx.addIssue({ code: 'custom', path: ['exclude'], message: 'Exclude applies to ZFS dataset schedules only' })
    return
  }
  const issue = excludeShapeIssue(s.target.dataset, s.recursive, s.exclude, 'schedule')
  if (issue)
    ctx.addIssue({ code: 'custom', path: ['exclude'], message: issue })
})
export type SnapshotSchedule = z.infer<typeof SnapshotSchedule>

/**
 * Where a snapshot came from. `anas` = created by an ANAS schedule (matches the
 * `anas-<bucket>-<utc>` naming convention) — the ONLY snapshots retention is
 * allowed to prune. `other` = a replication base, a manual ZFS snapshot, or an
 * AHR-manual snapshot — surfaced in the inventory but NEVER pruned by us.
 */
export const SnapshotSource = z.enum(['anas', 'other'])
export type SnapshotSource = z.infer<typeof SnapshotSource>

/**
 * One snapshot in the uniform inventory — the shape both backends produce. For
 * an `anas` snapshot the `bucket` and the timestamp are decoded from the name;
 * for an `other` snapshot `bucket` is null (it belongs to no ANAS period).
 */
export const ScheduledSnapshot = z.object({
  /**
   * Snapshot label (ZFS: the part after `@`; AHR: the `@snapshots/` child
   * name). cr.51r: this was `SingleLine` — a TYPE-only fence that nothing
   * ever parses at runtime (the cr.51 review named it drift), so it enforced
   * nothing. The honest picture: ZFS labels cannot carry a control character
   * (`[\w:.-]+` at the filesystem); an AHR label comes from the btrfs
   * `@snapshots/` listing and rides JSON-escaped run results and the UI —
   * never a unit line, where the real fence is the writers'
   * `refuseControlChars` (cr.51), not this type.
   */
  name: z.string().min(1),
  target: SnapshotTarget,
  /** ANAS retention period from the name, or null for `other` snapshots. */
  bucket: RetentionBucket.nullable(),
  /**
   * Creation time. ZFS: from `creation` (a proper ISO-UTC instant). AHR: the
   * btrfs `otime` (local, no timezone — as reported), or null when btrfs
   * recorded none. Never fabricated.
   */
  createdAt: z.string().nullable(),
  /**
   * Whether the snapshot is protected from destroy. ZFS: `userrefs > 0` (a
   * `zfs hold` — e.g. a replication base). AHR: always false (btrfs snapshots
   * are not ZFS-held). A held snapshot is never pruned — it is surfaced as
   * intentionally retained.
   */
  held: z.boolean().optional(),
  source: SnapshotSource,
  /**
   * ZFS only (story ident.1): the `anas:schedule` user property the take set
   * on the snapshot — the id of the schedule that took it. Absent when the
   * property is unset (a pre-0.4.2 take, a hand-made or received snapshot
   * without it) and on AHR. Retention prunes only snapshots carrying the
   * fired schedule's own id (an unstamped one only where that schedule is the
   * only one covering the dataset).
   */
  schedule: z.string().optional(),
})
export type ScheduledSnapshot = z.infer<typeof ScheduledSnapshot>

/**
 * The ZFS user property a scheduled take stamps on every snapshot it creates
 * (`zfs snapshot -o anas:schedule=<id>`, story ident.1): ownership is a fact on
 * the snapshot itself, not a name pattern and not shadow state.
 */
export const SCHEDULE_STAMP_PROPERTY = 'anas:schedule'

/**
 * The outcome of applying a retention policy to an inventory:
 * - `keep` — ANAS snapshots retained by the policy (incl. the always-kept newest).
 * - `prune` — ANAS snapshots to destroy (never a held one; never an `other` one).
 * - `skippedHeld` — held ANAS snapshots an as-if-unheld plan WOULD have pruned,
 *   retained and surfaced as intentionally kept (the holds-vs-prune trap,
 *   GT-7). A held snapshot that plan keeps is in `keep` and not reported.
 *   Held snapshots never take a bucket slot: keep/prune is decided over the
 *   unheld ones.
 *
 * `other`-source snapshots appear in NONE of these sets — they are outside ANAS
 * retention entirely.
 */
export const RetentionPlan = z.object({
  keep: z.array(ScheduledSnapshot),
  prune: z.array(ScheduledSnapshot),
  skippedHeld: z.array(ScheduledSnapshot),
})
export type RetentionPlan = z.infer<typeof RetentionPlan>

// ============================================================================
// Stage 2 — the schedule STORE, its systemd-derived status, and periodic scrub.
//
// A snapshot schedule's systemd timer+service pair IS the store (the Epic 5.5
// replication task-store pattern): the SnapshotSchedule above is embedded in the
// `.service` unit as an `X-ANAS-Schedule=` comment and is the single source of
// truth parsed back. Status is DERIVED from systemd (never stored), exactly like
// a replication/backup task.
// ============================================================================

/**
 * A schedule's last-run outcome, mapped from the oneshot service's systemd
 * state. Mirrors the replication/backup task run-result vocabulary so the
 * Schedules grid reads identically to those views.
 *
 * `disabled` is the ABSENCE of a result: systemd garbage-collects the run
 * history of a disabled unit nothing references, so `systemctl show` answers
 * from defaults and a real outcome cannot be read at all (live-proof F9).
 * Additive — the field stays required and every earlier value still parses.
 *
 * `never-run` is the ENABLED twin: an enabled unit is kept loaded by its
 * timer, so empty run timestamps mean it has never fired, while the
 * default-valued `Result=success` would still read as a fabricated success.
 * Additive, like `disabled`.
 */
export const ScheduleRunResult
  = z.enum(['success', 'failure', 'running', 'unknown', 'disabled', 'never-run'])
export type ScheduleRunResult = z.infer<typeof ScheduleRunResult>

/**
 * One snapshot schedule's live status, derived from persistent systemd state:
 * the service's last result + last-run time, and the timer's next elapse.
 * `overdue` = enabled AND the next elapse is in the past (a Persistent timer that
 * never caught up). The uniform row the Schedules grid renders (17.3).
 */
export const SnapshotScheduleStatus = z.object({
  schedule: SnapshotSchedule,
  lastRunResult: ScheduleRunResult,
  lastRunAt: z.string().nullable(),
  nextRunAt: z.string().nullable(),
  overdue: z.boolean(),
  /**
   * taskstatus.1 — one line when the last run needs it: today "ran at <time>;
   * result not retained across the reboot" beside `lastRunResult: 'unknown'`,
   * when the timer's stamp is the only record of a run left after a reboot.
   * ADDITIVE/optional.
   */
  lastRunNote: z.string().optional(),
  /**
   * cr3.followup: `systemctl show` of the unit's service could not be read
   * at all (a running systemd always answers the asked properties), so the
   * row's result is a failed read, not a finding — the name the task stores
   * use for the same fact. ADDITIVE/optional: absent when the read answered.
   */
  statusUnreadable: z.literal(true).optional(),
  /**
   * cr5.rt: what retention keeps of the snapshots this schedule takes — the
   * grid's Retention column. ADDITIVE/optional (an older daemon sends none);
   * this daemon always sends it.
   */
  keeps: ScheduleRetentionKeeps.optional(),
})
export type SnapshotScheduleStatus = z.infer<typeof SnapshotScheduleStatus>

/**
 * One schedule's DETAIL — the status fields plus the last run's exit code, the
 * unit files as written, and a recent journald blob. Mirrors the backup task
 * detail ({@link BackupTaskDetail}): last-run logs + exit status are surfaced the
 * SAME way for a snapshot schedule as for a backup task (parallel construction).
 * The exit code is systemd's `ExecMainStatus`; `journal` is a bounded, recent-only
 * `journalctl -u anas-snap-<id>.service` tail (older history is not retained).
 */
export const SnapshotScheduleDetail = z.object({
  schedule: SnapshotSchedule,
  lastRunResult: ScheduleRunResult,
  lastRunAt: z.string().nullable(),
  nextRunAt: z.string().nullable(),
  overdue: z.boolean(),
  /**
   * taskstatus.1 — one line when the last run needs it: today "ran at <time>;
   * result not retained across the reboot" beside `lastRunResult: 'unknown'`,
   * when the timer's stamp is the only record of a run left after a reboot.
   * ADDITIVE/optional.
   */
  lastRunNote: z.string().optional(),
  /** cr5.rt: what retention keeps — the same field as {@link SnapshotScheduleStatus}. */
  keeps: ScheduleRetentionKeeps.optional(),
  /** The last run's exit code (systemd `ExecMainStatus`); null when never run. */
  lastRunExitCode: z.number().int().nullable(),
  /** The `.service` unit file, verbatim (config-is-the-API transparency). */
  unit: z.string(),
  /** The `.timer` unit file, verbatim. */
  timer: z.string(),
  /** Recent runs' raw journald output (may be empty; older history not retained). */
  journal: z.string().optional(),
  /**
   * One line explaining a status the systemd store cannot answer — today only
   * the disabled case (`lastRunResult: 'disabled'`), where the unit's run
   * history has been garbage-collected. Absent when there is nothing to explain.
   * Same field, same wording as {@link BackupTaskDetail} (parallel construction).
   */
  statusNote: z.string().optional(),
})
export type SnapshotScheduleDetail = z.infer<typeof SnapshotScheduleDetail>

/**
 * Where a dataset sits in a recursive schedule's prune (snapprune.1):
 * `target` — the schedule's own dataset; `sweep` — a child the recursive take
 * covers (both get the schedule's policy over the snapshots it stamped);
 * `excluded` — a child outside the sweep that still carried snapshots this
 * schedule stamped before it was excluded (destroyed outright).
 */
export const PruneScope = z.enum(['target', 'sweep', 'excluded'])
export type PruneScope = z.infer<typeof PruneScope>

/** At most this many names per dataset ride in a run result's `pruned` and `skippedHeld`. */
export const PRUNED_NAMES_PER_DATASET = 50

/**
 * At most this many names in a run result's `pruned` IN ALL, across every
 * dataset. The result is also the runner's journald line, and journald splits
 * a line past `LineMax` (48 KiB) — a first run over 20+ children capped only
 * per dataset outgrew it, and the status rung could no longer parse the line.
 * The per-dataset counts (`datasets[]`) and `prunedCount` keep the record.
 */
export const PRUNED_NAMES_TOTAL = 200

/** At most this many names in a run result's `skippedHeld` in all ({@link PRUNED_NAMES_TOTAL}). */
export const HELD_NAMES_TOTAL = 100

/** One dataset's line in a recursive run result (snapprune.1), in counts. */
export const SnapshotScheduleRunDataset = z.object({
  dataset: z.string(),
  scope: PruneScope,
  pruned: z.number().int().nonnegative(),
  held: z.number().int().nonnegative(),
  /**
   * Destroys ZFS refused on a swept or excluded dataset (a clone depends on
   * the snapshot): noted, never fatal; the run completes with warnings.
   * Absent when none were refused.
   */
  refused: z.number().int().nonnegative().optional(),
  /** Why snapshots on this dataset were left in place, when some were. */
  note: z.string().optional(),
})
export type SnapshotScheduleRunDataset = z.infer<typeof SnapshotScheduleRunDataset>

/**
 * The result of firing a schedule once (take + prune) — the fire endpoint's job
 * result and what the timer's runner prints to journald. `pruned`/`skippedHeld`
 * are snapshot labels; `skippedHeld` are the held snapshots retained despite
 * policy (the holds-vs-prune trap, GT-7) — surfaced, never a failed destroy.
 */
export const SnapshotScheduleRunResult = z.object({
  schedule: ScheduleId,
  /** The label of the snapshot just taken (`anas-<bucket>-<utc>`). */
  taken: z.string(),
  /**
   * Snapshots pruned by retention: the bare label for the schedule's target,
   * `<dataset>@<label>` for any other dataset (a recursive schedule prunes its
   * whole sweep — snapprune.1). At most {@link PRUNED_NAMES_PER_DATASET} names
   * per dataset and {@link PRUNED_NAMES_TOTAL} in all (a first run after an
   * upgrade can destroy thousands); the real total is `prunedCount`.
   */
  pruned: z.array(z.string()),
  /**
   * How many snapshots prune destroyed in all — `pruned` may list fewer.
   * Absent from an older daemon (additive): then `pruned.length` is the count.
   */
  prunedCount: z.number().int().nonnegative().optional(),
  /**
   * Held snapshots retained despite policy (surfaced as intentional), named
   * and capped per dataset as `pruned`, and {@link HELD_NAMES_TOTAL} in all;
   * the real total is `heldCount`.
   */
  skippedHeld: z.array(z.string()),
  /**
   * How many held snapshots were retained in all — `skippedHeld` may list
   * fewer. Absent from an older daemon (additive): then `skippedHeld.length`.
   */
  heldCount: z.number().int().nonnegative().optional(),
  /**
   * snapprune.1: what prune did PER DATASET on a recursive ZFS schedule, in
   * counts. Absent for a non-recursive or AHR schedule (one dataset, the
   * totals above say it all) and from an older daemon (additive).
   */
  datasets: z.array(SnapshotScheduleRunDataset).optional(),
})
export type SnapshotScheduleRunResult = z.infer<typeof SnapshotScheduleRunResult>

// ---- Periodic scrub (uniform surface, filesystem-native backend) ------------

/**
 * A periodic-scrub target: a ZFS pool or an AHR pool. Both are pool-level (the
 * uniform "periodic scrub: on/off (monthly)" surface); only `kind` decides the
 * backend the toggle drives.
 */
export const ScrubTarget = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('zfs'), pool: PoolName }),
  z.object({ kind: z.literal('ahr'), pool: PoolName }),
])
export type ScrubTarget = z.infer<typeof ScrubTarget>

/**
 * The filesystem-native mechanism behind a pool's periodic scrub:
 * - `zfs-property` — PVE's monthly cron, per-pool-gated by the pool root's
 *   `org.debian:periodic-scrub` ZFS property (ANAS flips the property).
 * - `anas-scrub-timer` — ANAS's own node-level `anas-scrub.timer` running the
 *   WHOLE two-phase scrub (phase 1 md parity per band, phase 2 btrfs checksums
 *   + attribution) for every enabled AHR pool, strictly sequentially. ANAS owns
 *   md checks on the node: enabling it turns mdadm's mdcheck timers off
 *   (selfheal.4) — never double-scheduled.
 * - `mdcheck-timer` — mdadm's shipped `mdcheck_start`/`mdcheck_continue` systemd
 *   timers (parity only, checksum-blind). Kept for states read from an older
 *   daemon or before the first ANAS-unit write; the toggle no longer selects it.
 */
export const ScrubMechanism = z.enum(['zfs-property', 'mdcheck-timer', 'anas-scrub-timer'])
export type ScrubMechanism = z.infer<typeof ScrubMechanism>

/**
 * The periodic scrub's cadence. ZFS has exactly one (PVE's monthly cron); the
 * AHR ANAS timer offers `monthly` (1st Sunday 03:00 — matches both PVE's ZFS
 * cron and mdcheck's old calendar) and `quarterly` (1st Sunday of Jan/Apr/Jul/Oct).
 */
export const ScrubCadence = z.enum(['monthly', 'quarterly'])
export type ScrubCadence = z.infer<typeof ScrubCadence>

/**
 * The two phases of an AHR scrub, in the order they run — ONE scrub, never
 * severable, neither alone sufficient (selfheal.4): parity first, then the
 * checksum pass that can name files.
 */
export const AhrScrubPhase = z.enum(['md-parity', 'btrfs-checksums'])
export type AhrScrubPhase = z.infer<typeof AhrScrubPhase>

/**
 * The LAST COMPLETED verify pass on a pool, as the filesystem itself recorded
 * it — the verdict half of the Scrubs screen (17.3: authoritative state from
 * "ZFS reality … `zpool status` scrub dates"). ZFS keeps exactly one scan record
 * per pool and prints its finished form as the familiar
 * `scrub repaired 0B in 05:23:11 with 0 errors on Sun Aug  3 …` line; ANAS
 * surfaces those same facts structured, computed from nothing else.
 *
 * SANCTIONED DIVERGENCE (visible, never hidden): md keeps NO completion record
 * of its own, so an AHR pool's `lastScrub` is ALWAYS null and the screen says so
 * in words. ANAS does not mine journald for one and does not write a state file
 * to manufacture one — the system is the source of truth, and when it records
 * nothing we report nothing (Principle 11).
 */
export const LastScrub = z.object({
  /** Which pass completed — ZFS keeps the most recent scrub OR resilver, not one of each. */
  function: ScanFunction,
  /**
   * How it ended. `FINISHED` ran to completion; `CANCELED` was stopped early
   * (`zpool scrub -s`) and therefore verified only part of the pool — its
   * "0 errors" is not a clean bill of health and must not be rendered as one.
   */
  state: z.enum(['FINISHED', 'CANCELED']),
  /** When the pass ended (ZFS `end_time`) — the "on <date>" of the scan line. */
  finishedAt: ISODateTime,
  /** Wall-clock length of the pass (end − start) — the "in 05:23:11" figure. */
  durationSeconds: z.number().int().nonnegative(),
  /** Bytes repaired by the pass — ZFS's `processed`, the "repaired 0B" figure. */
  repairedBytes: z.number().nonnegative(),
  /** Errors the pass found — the "with 0 errors" figure. */
  errors: z.number().int().nonnegative(),
})
export type LastScrub = z.infer<typeof LastScrub>

/**
 * A verify pass RUNNING RIGHT NOW on a pool — the other half of the Scrubs
 * screen's "Last scrub" cell (stage 6). While a pass runs there is no verdict
 * yet (ZFS keeps ONE scan record per pool and overwrites the previous one), so
 * the cell would otherwise go quiet exactly when something is happening.
 *
 * Every field is OPTIONAL because the two filesystems record DIFFERENT things,
 * and we report only what each actually records (Principle 11 — no fabricated
 * numbers, no derived-from-wall-clock estimates dressed up as measurements):
 *
 *   | field         | ZFS (`zpool status -jv` scan_stats)      | AHR (/proc/mdstat) |
 *   |---------------|------------------------------------------|--------------------|
 *   | function      | SCRUB or RESILVER (the record names it)   | absent (md's check is not a ZFS scan) |
 *   | phase         | ABSENT (ZFS names the pass in `function`) | `md-parity` or `btrfs-checksums` |
 *   | percent       | examined ÷ to_examine                     | the progress line's `check = N%` |
 *   | speedBytesSec | ABSENT — scan_stats has no rate field      | `speed=NK/sec` |
 *   | etaSeconds    | ABSENT — scan_stats has no ETA field       | `finish=N.Nmin` |
 *
 * ZFS's own CLI prints a rate and a time-to-go, but it DERIVES them at print
 * time from the pass counters and the current clock; the record itself carries
 * neither, so ANAS does not manufacture them here. AHR's figures come from the
 * band arrays currently checking: `percent` is the LEAST-ADVANCED of them (the
 * pool's check is not finished until the last band is), `speedBytesSec` their
 * combined throughput, and `etaSeconds` the longest of theirs — a FLOOR, not a
 * promise, since bands still queued behind them are not in the figure.
 */
export const ScrubRunning = z.object({
  /** Which pass is running, where the filesystem names it (ZFS only). */
  function: ScanFunction.optional(),
  /**
   * Which AHR pass is running — `md-parity` while a band array checks,
   * `btrfs-checksums` while the btrfs scrub runs. AHR only; absent from an
   * older daemon (additive-field version-skew rule).
   */
  phase: AhrScrubPhase.optional(),
  /** Progress 0–100, when the filesystem reports enough to compute it. */
  percent: z.number().min(0).max(100).optional(),
  /** Current throughput in bytes/second, when reported. */
  speedBytesSec: z.number().nonnegative().optional(),
  /** Estimated seconds remaining, when reported. */
  etaSeconds: z.number().nonnegative().optional(),
})
export type ScrubRunning = z.infer<typeof ScrubRunning>

/**
 * A pool's periodic-scrub state, uniform across ZFS and AHR. `cadence` is
 * `monthly` for ZFS (PVE's 2nd-Sunday cron) and monthly|quarterly for AHR (the
 * ANAS scrub timer's cadence). `note` carries the mechanism caveat (e.g. an
 * mdcheck timer still enabled outside ANAS, or a foreign md array).
 */
export const PeriodicScrubState = z.object({
  target: ScrubTarget,
  enabled: z.boolean(),
  cadence: ScrubCadence,
  mechanism: ScrubMechanism,
  note: z.string().optional(),
  /**
   * The next scheduled fire of the pool's periodic scrub (ISO), or null when
   * the mechanism reports none (AHR: `systemctl show anas-scrub.timer -p
   * NextElapseUSecRealtime`; ZFS's cron exposes none). Optional + additive.
   */
  nextRun: z.string().nullable().optional(),
  /**
   * The phases one scrub consists of, in the order they run (AHR only, since
   * selfheal.4 — the md parity pass and the btrfs checksum pass). Optional:
   * absent from an older daemon (version-skew rule) and absent for ZFS, whose
   * scrub is one filesystem-native pass.
   */
  phases: z.array(AhrScrubPhase).optional(),
  /**
   * The last completed verify pass, or null when the filesystem records none —
   * a ZFS pool never scrubbed, and EVERY AHR pool (see {@link LastScrub}).
   */
  lastScrub: LastScrub.nullable(),
  /**
   * The pass running RIGHT NOW, when one is (stage 6). ABSENT when the pool is
   * idle — and absent from an older daemon entirely, which is why it is
   * optional: a new screen against an old daemon renders exactly the verdict-
   * only cell it renders today (the additive-field version-skew rule).
   */
  running: ScrubRunning.optional(),
  /**
   * The facts of this row whose READ FAILED this time (cr3: a read that
   * failed never reads as absent, idle or "never scrubbed"): `enabled` (the
   * ZFS property, the AHR unit or timer state could not be read — `enabled`
   * then carries no meaning), `lastScrub` (the `zpool status` read failed —
   * `lastScrub: null` is not "never scrubbed"), `running` (the status read
   * failed — an absent `running` is not "idle") and `mdArrays` (AHR rows
   * only: the node's /proc/mdstat read behind the foreign-array note failed —
   * whether an md array outside ANAS's pools exists is not known, and the
   * note says so). Absent or empty: every fact was read. Optional + additive:
   * an older daemon omits it, an older panel ignores it.
   */
  unknown: z.array(z.enum(['enabled', 'lastScrub', 'running', 'mdArrays'])).optional(),
})
export type PeriodicScrubState = z.infer<typeof PeriodicScrubState>

/** Toggle a pool's periodic scrub on/off (ZFS — the property flip). */
export const ScrubToggleRequest = z.object({ enabled: z.boolean() })
export type ScrubToggleRequest = z.infer<typeof ScrubToggleRequest>

/**
 * Toggle an AHR pool's periodic scrub (selfheal.4). `cadence` is optional and
 * NODE-LEVEL: the one `anas-scrub.timer` carries it, so setting it from any
 * pool rewrites the timer; absent means keep the current cadence (default
 * `monthly` when there is none).
 */
export const AhrScrubToggleRequest = ScrubToggleRequest.extend({
  cadence: ScrubCadence.optional(),
})
export type AhrScrubToggleRequest = z.infer<typeof AhrScrubToggleRequest>

/**
 * The canonical AHR periodic-scrub schedule embedded as the `X-ANAS-Schedule=`
 * comment in the `anas-scrub.service` unit — the unit files ARE the store (the
 * snapshot-schedule pattern, selfheal.4), and this JSON is the single source of
 * truth parsed back. `pools` is the list of AHR pools the node-level timer
 * scrubs, IN the order the runner fires them.
 */
export const AhrScrubSchedule = z.object({
  kind: z.literal('ahr-scrub'),
  cadence: ScrubCadence,
  pools: z.array(PoolName),
})
export type AhrScrubSchedule = z.infer<typeof AhrScrubSchedule>
