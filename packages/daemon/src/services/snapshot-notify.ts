import type { SnapshotSchedule, SnapshotScheduleRunResult, SnapshotTarget } from '@anas/shared'
import type { CommandExecutor } from '../executor/types.js'
import type { KeepsSiblings, KeepsSubject } from './snapshot-retention.js'
import type { NotifyOutcome, UnattendedNotifyBase } from './unattended-notify.js'
import { retentionBucketWord } from '@anas/shared'
import { ANAS_SNAPSHOT_NOTIFY_TEMPLATE, pveNotify } from './pve-notify.js'
import { scheduleKeeps } from './snapshot-retention.js'
import { PVE_OWNED_LEFT, SCHEDULE_LIST_UNREADABLE } from './snapshot-schedules.js'
import {
  elapsedLine,
  notifySeverity,
  shouldNotify,
  unattendedOutcome,
} from './unattended-notify.js'

/**
 * Snapshot SCHEDULE run notifications (story 9.4, riding 16.12's machinery) —
 * an unattended take+prune tells the operator what happened through PVE's own
 * notification system, instead of waiting to be noticed on the dashboard.
 *
 * FULL parity with backup (operator ruling 2026-08-19, "we should notify on
 * successes too"): the same per-schedule two-mode knob, the same four outcomes,
 * the same gate — with a quieter DEFAULT (`on-failure`), because a schedule can
 * fire every 15 minutes and 17.7 already says healthy is silent on the dashboard.
 * `always` is the opt-in for the operator who wants the take/prune receipt.
 *
 * The body is shaped like the backup one (16.12) — plain text, scannable, and
 * detailed enough to read INSTEAD of the run: which schedule, which target, what
 * was taken, what retention did, and on a failure the error verbatim. Nothing
 * here can carry a secret (every string comes from the schedule's own unit JSON
 * or from `zfs`/`btrfs` stderr).
 */

/** What a finished take+prune hands back (the fire result), when it completed. */
export type SnapshotNotifyResult = SnapshotScheduleRunResult

/** At most this many names in the body's "Destroyed:" and "Held" sections. */
export const NOTIFY_SECTION_NAMES = 20

/** At most this many lines in the body's "Per dataset:" section, then the rest counted. */
export const NOTIFY_DATASET_LINES = 100

/** How many snapshots the run destroyed (`pruned` may list fewer — capped). */
function prunedTotal(result: SnapshotNotifyResult): number {
  return result.prunedCount ?? result.pruned.length
}

/** How many held snapshots the run retained (`skippedHeld` may list fewer — capped). */
function heldTotal(result: SnapshotNotifyResult): number {
  return result.heldCount ?? result.skippedHeld.length
}

/** A body section: at most {@link NOTIFY_SECTION_NAMES} names, then the rest counted. */
function namedSection(lines: string[], title: string, names: string[], total: number): void {
  lines.push('')
  lines.push(title)
  const shown = names.slice(0, NOTIFY_SECTION_NAMES)
  for (const name of shown)
    lines.push(`  ${name}`)
  if (total > shown.length)
    lines.push(`  ... and ${total - shown.length} more`)
}

export interface SnapshotNotifyContext extends UnattendedNotifyBase {
  schedule: SnapshotSchedule
  /** The finished run result — absent when the run threw. */
  result?: SnapshotNotifyResult
  /**
   * cr5.rt fold 2: the node's schedules, so a Hybrid RAID schedule's
   * Retention line carries the same sibling notice its row does. The body
   * builder reads `siblings`; {@link notifyScheduleRun} fills it from
   * `readSiblings` (the store's `readScheduleList`, which never throws) only
   * for a Hybrid RAID schedule and only when a mail goes out.
   */
  siblings?: KeepsSiblings
  readSiblings?: () => Promise<KeepsSiblings>
}

/**
 * Did this fire complete with something worth flagging? A prune that SKIPPED
 * held snapshots is exactly that (the 17.6 `skippedHeld` surface, GT-7): the
 * snapshot itself was taken, but retention could not do what policy asked, so
 * the target keeps growing until the hold is released. So is a destroy ZFS
 * refused on a swept or excluded dataset (snapprune.1: a clone depends on the
 * snapshot). So is the schedule-list fail-safe (any dataset noted
 * {@link SCHEDULE_LIST_UNREADABLE}), and so is a PVE-owned dataset the prune
 * left alone ({@link PVE_OWNED_LEFT}, cr3 L3): retention was not applied to the swept
 * children that run, and a quiet success would hide it until they piled up.
 * All are warnings, not failures — and precisely what an `on-failure`
 * operator asked to hear.
 */
function fireHasWarnings(ctx: SnapshotNotifyContext): boolean {
  const result = ctx.result
  if (!result)
    return false
  return heldTotal(result) > 0
    || (result.datasets ?? []).some(d => (d.refused ?? 0) > 0 || (d.note ?? '').includes(SCHEDULE_LIST_UNREADABLE) || (d.note ?? '').includes(PVE_OWNED_LEFT))
}

/** Classify a finished schedule fire into the shared four-outcome vocabulary. */
export function snapshotNotifyOutcome(ctx: SnapshotNotifyContext): NotifyOutcome {
  return unattendedOutcome(ctx, fireHasWarnings(ctx))
}

/**
 * The target, spelled out and never truncated — the ONE place the two backends
 * differ is the discriminant, exactly as everywhere else in Epic 17.
 */
export function snapshotTargetLine(target: SnapshotTarget): string {
  return target.kind === 'zfs' ? `ZFS dataset ${target.dataset}` : `AHR pool ${target.pool}`
}

/**
 * What retention keeps of the snapshots this schedule takes, in words (cr5.rt:
 * the retention owner's answer, the grid's Retention column spelled out). On
 * ZFS a count for another bucket keeps none of them, so it is not listed; on a
 * Hybrid RAID pool the line adds the owner's notice about what such a count
 * prunes (fold 1), the count is said pool-wide, and with `siblings` the
 * row's sibling notice rides along (fold 2).
 */
export function retentionKeepsLine(schedule: KeepsSubject, siblings?: KeepsSiblings): string {
  const keeps = scheduleKeeps(schedule, siblings)
  // A count of 1 reads in the singular, without the number: "the newest
  // hourly snapshot"; the scope tail rides both shapes.
  const word = retentionBucketWord(keeps.bucket)
  const counted = `${keeps.count === 1
    ? `the newest ${word} snapshot`
    : `the ${keeps.count} newest ${word} snapshots`}${
    keeps.scope === 'pool' ? ' on this Hybrid RAID pool, across all schedules' : ''}`
  const head = keeps.ownBucket === 'counted' ? counted : keeps.warning
  const notices = (keeps.notices ?? []).map(n => n.warning)
  if (notices.length === 0)
    return head
  return [keeps.ownBucket === 'counted' ? `${head}.` : head, ...notices].join(' ')
}

/**
 * What the prune actually DID, in counts — the success body's receipt (backup's
 * `Retention: …` line, in snapshot terms). Held snapshots are reported as
 * retained, never as failed destroys.
 */
export function pruneSummaryLine(result: SnapshotNotifyResult): string {
  const parts = [`${prunedTotal(result)} destroyed`]
  if (heldTotal(result))
    parts.push(`${heldTotal(result)} held (kept despite policy)`)
  return parts.join(', ')
}

/** The subject line's title (the template renders `ANAS: <title>`). */
export function snapshotNotifyTitle(schedule: SnapshotSchedule, outcome: NotifyOutcome): string {
  if (outcome === 'failure')
    return `snapshot schedule '${schedule.name}' FAILED`
  if (outcome === 'warning')
    return `snapshot schedule '${schedule.name}' completed with warnings`
  return `snapshot schedule '${schedule.name}' succeeded`
}

/** The notification BODY — plain text, scannable, error verbatim. */
export function buildSnapshotNotifyBody(ctx: SnapshotNotifyContext): string {
  const { schedule, result } = ctx
  const outcome = snapshotNotifyOutcome(ctx)
  const lines: string[] = []

  const status = outcome === 'failure'
    ? 'FAILED'
    : outcome === 'warning' ? 'completed with warnings' : 'success'

  lines.push(`Schedule:    ${schedule.name} (${schedule.id})`)
  lines.push(`Target:      ${snapshotTargetLine(schedule.target)}`)
  lines.push(`Result:      ${status}`)
  const duration = elapsedLine(ctx.elapsedMs)
  if (duration)
    lines.push(`Duration:    ${duration}`)
  if (result?.taken)
    lines.push(`Snapshot:    ${result.taken}`)
  if (result)
    lines.push(`Pruned:      ${pruneSummaryLine(result)}`)
  // snapprune.1: a recursive schedule prunes per dataset — say what each did.
  // A leaf (only the target in `datasets`) says nothing the Pruned line has
  // not — unless it carries a note (ident.1: unstamped snapshots left).
  const datasets = result?.datasets ?? []
  const perDataset = datasets.some(d => d.scope !== 'target' || d.note)
    ? datasets.filter(d => d.pruned || d.held || d.note)
    : []
  if (perDataset.length) {
    lines.push('')
    lines.push('Per dataset:')
    for (const d of perDataset.slice(0, NOTIFY_DATASET_LINES)) {
      const parts = [`${d.pruned} destroyed`]
      if (d.held)
        parts.push(`${d.held} held`)
      if (d.note)
        parts.push(d.note)
      lines.push(`  ${d.dataset} (${d.scope}): ${parts.join(', ')}`)
    }
    if (perDataset.length > NOTIFY_DATASET_LINES)
      lines.push(`  ... and ${perDataset.length - NOTIFY_DATASET_LINES} more datasets`)
  }
  // Names are a sample (the per-dataset counts above are the record): a first
  // run after an upgrade can destroy thousands.
  if (result && prunedTotal(result) > 0)
    namedSection(lines, 'Destroyed:', result.pruned, prunedTotal(result))
  if (result && heldTotal(result) > 0)
    namedSection(lines, 'Held (retained, never pruned):', result.skippedHeld, heldTotal(result))

  if (ctx.error !== undefined) {
    lines.push('')
    lines.push('Error:')
    lines.push(`  ${ctx.error}`)
  }

  lines.push('')
  // snapx.1: the grid's "recursive, N excluded" wording, then the names.
  const excluded = schedule.recursive ? (schedule.exclude ?? []) : []
  lines.push(`Cadence:     ${retentionBucketWord(schedule.cadence)}${schedule.recursive ? ', recursive' : ''}`
    + `${excluded.length ? `, ${excluded.length} excluded` : ''}`
    + `${schedule.enabled ? '' : ' (schedule disabled)'}`)
  if (excluded.length)
    lines.push(`Excluded:    ${excluded.join(', ')}`)
  lines.push(`Retention:   ${retentionKeepsLine(schedule, ctx.siblings)}`)
  // The body ends on the facts (backup's rule) - no closing pointer to the UI.
  return lines.join('\n')
}

/**
 * Emit the schedule-run notification, if this schedule's mode wants one. Called
 * at the ONE place every fire converges on — the daemon's run job (a timer fire
 * and a UI Run Now both arrive there), so one site covers both triggers.
 *
 * Never throws: the mode check happens before anything is executed, so a
 * schedule left on `on-failure` costs a good fire nothing at all, and pve-notify
 * swallows delivery problems.
 */
export async function notifyScheduleRun(
  executor: CommandExecutor,
  ctx: SnapshotNotifyContext,
): Promise<void> {
  const outcome = snapshotNotifyOutcome(ctx)
  if (!shouldNotify(ctx.schedule.notify, outcome))
    return
  // cr5.rt fold 2: the row's sibling notice, read only now that a mail goes out.
  const siblings = ctx.schedule.target.kind === 'ahr' && ctx.readSiblings ? await ctx.readSiblings() : ctx.siblings
  await pveNotify(
    executor,
    notifySeverity(outcome),
    snapshotNotifyTitle(ctx.schedule, outcome),
    buildSnapshotNotifyBody({ ...ctx, siblings }),
    ANAS_SNAPSHOT_NOTIFY_TEMPLATE,
  )
}
