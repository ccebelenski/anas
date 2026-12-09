import type { BackupArchiveConsistency, BackupExpandedArchive, BackupPruneResult, BackupTask, BackupTransientSnapshot } from '@anas/shared'
import type { CommandExecutor } from '../executor/types.js'
import type { SuperviseRunOptions, TaskUnitKind } from './task-units.js'
import type { TaskHelperResult } from './unit-run-status.js'
import { BACKUP_SKIP_EXIT_CODE, BackupTask as BackupTaskSchema } from '@anas/shared'
import { DISABLED_HISTORY_NOTE, parseSystemdTimestamp } from './systemd-status.js'
// The writer-side injection guards (cr.51 / cr.51r) — the ONE copy in
// systemd-unit-store.ts, shared with the snapshot, cloud and scrub writers.
import { quoteExecArg, refuseControlChars } from './systemd-unit-store.js'
// The systemd/journald half — status derivation, journal reads, the cadence
// gate, Run-Now supervision, dashboard warnings — and the store plumbing (the
// marked-JSON parse, the dir read, the write + enable/disable) are the ONE
// prefix-parameterised copy in task-units.ts, which cloud sync's store calls
// with its own descriptor (rclone.2). Everything below hands it
// BACKUP_UNIT_KIND and keeps the signature backup's callers have always
// imported.
import { collectTaskWarnings, effectiveSchedule, listTaskUnits, parseTaskUnit, superviseTaskRun, taskStore } from './task-units.js'
import { parseHelperResult as parseHelperResultGeneric } from './unit-run-status.js'

/**
 * Backup TASKS (Epic 16.3) — the systemd units ARE the store, exactly the
 * replication-units.ts pattern reapplied (NOTES §7 confirms it transfers almost
 * verbatim).
 *
 * Each task is an `anas-backup-<name>.service` + `.timer` pair. There is NO
 * second config source and NO custom scheduler: CRUD writes/rewrites/removes the
 * two unit files and drives `systemctl` to reload + enable/disable the timer.
 * The canonical BackupTask JSON is embedded in the service file as an
 * `X-ANAS-Task=` comment and is the SINGLE source of truth parsed back — we
 * never reverse-engineer it from ExecStart.
 *
 * The generated service carries `LimitNOFILE=<task.limitNofile>` (default 1024)
 * — pbc hoards file handles, worst in metadata mode (NOTES §5).
 *
 * Status is LOCAL-ONLY (operator ruling — ANAS never contacts the PBS server):
 * last result / next run / overdue from persistent systemd unit+timer state,
 * recent run detail from journald (labeled recent-only; it rotates). Every
 * derivation fails open so one broken source never blanks the view.
 *
 * **What is backup's and what is every task kind's.** This module keeps what is
 * genuinely backup's: the unit TEXT it renders, the BackupTask schema it parses
 * back, and the per-archive result a pbc run produces. The systemd/journald
 * machinery around that — status, journal reads, the biweekly gate, Run-Now
 * supervision, warnings — is `task-units.ts`, parameterised by
 * {@link BACKUP_UNIT_KIND}. Public API unchanged: every export below has the
 * signature and behaviour it had before the extraction.
 */

/** The timer executes this compiled runner (ships in dist — see backup-task.ts). */
const RUNNER_NODE = '/usr/bin/node'
const RUNNER_SCRIPT = '/opt/anas/packages/daemon/dist/backup-task.js'
const UNIT_PREFIX = 'anas-backup-'
/** The service-file line that carries the canonical task JSON (as a comment). */
const TASK_MARKER = 'X-ANAS-Task='
/** The runner's owner-coupling failure message (a real, actionable cause). */
const OWNER_MISMATCH_MSG_RE = /owner mismatch/i

/** Backup's descriptor — the ONE place this store's identity is written down. */
export const BACKUP_UNIT_KIND: TaskUnitKind = {
  prefix: UNIT_PREFIX,
  marker: TASK_MARKER,
  runnerScript: RUNNER_SCRIPT,
  warningCategory: 'backup',
  label: 'backup',
  title: 'Backup',
  view: 'Backup',
  logTag: '[backup]',
  causeHints: [OWNER_MISMATCH_MSG_RE],
}

export { DEFAULT_SYSTEMD_DIR, runFailed, validateSchedule } from './task-units.js'

// --- Runner argv -------------------------------------------------------------

/** The argv the timer passes to the runner (which POSTs the run job + polls it). */
export function runnerArgs(task: BackupTask): string[] {
  return ['--name', task.name]
}

// --- Unit rendering ----------------------------------------------------------

/**
 * Render the `.service` unit. The `X-ANAS-Task=` comment embeds the canonical
 * task JSON (single line) — the ONLY thing the parser reads back. ExecStart is
 * for systemd to actually run; it is never parsed by us. `LimitNOFILE=` is the
 * per-task fd backpressure knob (default 1024).
 *
 * `SuccessExitStatus=` declares the runner's deliberate-skip code (16.10): a
 * biweekly off-week fire did nothing ON PURPOSE, so systemd must record success
 * (no dashboard warning, no failed unit) while `ExecMainStatus` still tells the
 * status derivation that no backup was taken. Emitted for every task so the unit
 * shape stays uniform — pbc itself only ever exits 0 or 255.
 *
 * Injection refusal (cr.51r / review C1 possibles — the snapshot, cloud and
 * scrub writers asked since cr.51; backup now asks the same): `name` lands in
 * both `Description=` lines (systemd merges repeated sections, so a newline
 * there forges a directive), and EVERY ExecStart token goes through
 * {@link quoteExecArg} — the `--name` value was unquoted until cr.51r. The
 * marker JSON is safe by construction (`JSON.stringify` escapes every control
 * character onto its one line). Throws — the caller writes NOTHING.
 *
 * `createdAt` (own.13 0b) is the STORE's own field — when the unit came into
 * being, ISO 8601 UTC — written beside the task's fields so an edit (an atomic
 * rename that gives the file a new birth) keeps the task's journal history.
 * The store always supplies it; a caller rendering for a parse proof may omit
 * it, and no task schema ever sees it (zod strips it on the way back in).
 */
export function renderServiceUnit(task: BackupTask, createdAt?: string): string {
  refuseControlChars(task.name, 'task name')
  const execStart = [RUNNER_NODE, BACKUP_UNIT_KIND.runnerScript, ...runnerArgs(task).map(quoteExecArg)].join(' ')
  return [
    '[Unit]',
    `Description=ANAS backup task ${task.name}`,
    `# ${TASK_MARKER}${JSON.stringify(createdAt === undefined ? task : { ...task, createdAt })}`,
    '',
    '[Service]',
    'Type=oneshot',
    '# per-task file-handle backpressure (pbc hoards fds, worst in metadata mode)',
    `LimitNOFILE=${task.limitNofile}`,
    '# a deliberate skip (biweekly off week) is a success, not a failure',
    `SuccessExitStatus=${BACKUP_SKIP_EXIT_CODE}`,
    `ExecStart=${execStart}`,
    '',
  ].join('\n')
}

/**
 * Render the `.timer` unit for a task's schedule. Same refusals as the service
 * (cr.51r): `name` in `Description=`, and the raw OnCalendar expression — a
 * cadence-generated one is safe by construction, a hand-written one is free
 * text the route validated but the writer asks again about.
 */
export function renderTimerUnit(task: BackupTask): string {
  refuseControlChars(task.name, 'task name')
  const onCalendar = effectiveSchedule(task)
  refuseControlChars(onCalendar, 'OnCalendar expression')
  return [
    '[Unit]',
    `Description=ANAS backup timer ${task.name}`,
    '',
    '[Timer]',
    `OnCalendar=${onCalendar}`,
    'Persistent=true',
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n')
}

// --- The update contract (cr3.backup M4) ----------------------------------

/**
 * The body of `PUT /backup/tasks/:name` laid over the STORED task, before the
 * one parse (EPICS §2 dialog contract, cr3 rule): a key the body OMITS keeps
 * the stored value, a key it sends as `null` is cleared (an optional field is
 * gone; a defaulted one — `enabled`, `notify`, `changeDetectionMode`,
 * `limitNofile` — takes its schema default), and every other key it sends
 * stands as sent. Before this, the update parsed the body alone, so a body
 * that left out `enabled` re-enabled a disabled task and one that left out
 * `limitNofile`, `notify`, the mode or the retention reset or dropped them.
 *
 * TEMPORARY exceptions, {@link PUT_CLEARS_ON_OMIT}: the fields the RELEASED
 * panel leaves out of its body to mean "none" still clear on omission, so this
 * daemon is safe with that panel. The list is EMPTIED at merge, once the panel
 * sends `null` for every field an edit clears (coordinator ruling, cr3 review).
 *
 * Two pairs are one choice each:
 *   - `mode` is the legacy spelling of `changeDetectionMode`: it counts when
 *     the body does not send `changeDetectionMode` itself.
 *   - `schedule` and `cadence`: a body that sends a raw `schedule` and no
 *     `cadence` key is choosing that schedule, so the stored cadence (which
 *     would regenerate the expression over it) is not carried.
 *
 * A non-object body is returned as it is, for the parse to refuse.
 */
/**
 * cr3 (TEMPORARY — EMPTIED AT MERGE when the panel sends `null` for every field
 * an edit clears): the task fields an OMITTED key still CLEARS on
 * `PUT /backup/tasks/:name`. Each is one the released panel (68-backup.js at
 * main) leaves out of its body when the operator blanked it:
 *   - `namespace`  — sent only when the field is non-blank;
 *   - `retention`  — sent only when at least one keep is set (`hasKeeps`), so
 *                    keeping it on omission would go on PRUNING after the
 *                    operator cleared the policy.
 * Every other field the released panel sends always (name, repository,
 * backupId, archives — replaced whole —, mode/changeDetectionMode, notify,
 * enabled, schedule or cadence), sends exactly when stored (kind, limitNofile,
 * which no control can blank), or is a pair handled above (schedule/cadence).
 */
// Emptied at the cr3 merge: the panel that ships with this daemon sends `null`
// to clear a namespace or a retention, so an omission keeps them like every
// other field.
export const PUT_CLEARS_ON_OMIT: readonly string[] = []

export function mergeBackupTaskUpdate(stored: BackupTask, body: unknown): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return body
  const sent = body as Record<string, unknown>
  const has = (key: string): boolean => Object.hasOwn(sent, key)
  const merged: Record<string, unknown> = { ...stored }
  for (const [key, value] of Object.entries(sent)) {
    if (key === 'mode')
      continue
    if (value === null)
      delete merged[key]
    else
      merged[key] = value
  }
  if (has('mode') && !has('changeDetectionMode')) {
    if (sent.mode === null)
      delete merged.changeDetectionMode
    else
      merged.changeDetectionMode = sent.mode
  }
  if (has('schedule') && !has('cadence'))
    delete merged.cadence
  for (const field of PUT_CLEARS_ON_OMIT) {
    if (!has(field))
      delete merged[field]
  }
  return merged
}

// --- The store object -------------------------------------------------------

/** This store's parse of its marked JSON — the ONE copy the factory and the warning collector use. */
/** Parse a unit's text as a backup task (null when it is not one) — the kind's public parse. */
export const parseServiceUnit = (content: string) => parseTaskUnit(BACKUP_UNIT_KIND, content, BackupTaskSchema)

/**
 * Backup's task store (own.13): the factory object with BACKUP_UNIT_KIND, the
 * BackupTask schema, the unit rendering and the directory bound ONCE, plus the
 * mapping of the shared supervision's helper result onto a backup run result
 * (pbc's archive/retention vocabulary is this store's, not every kind's) and
 * the shared warning collector over its ONE list answer.
 */
export function backupTasks(dir: string) {
  return {
    ...taskStore<BackupTask>({
      kind: BACKUP_UNIT_KIND,
      parse: parseServiceUnit,
      keyOf: task => task.name,
      render: (task, createdAt) => ({ service: renderServiceUnit(task, createdAt), timer: renderTimerUnit(task) }),
      runOperation: 'backup.task.run',
    }, dir),
    superviseRun: (executor: CommandExecutor, name: string, opts: SuperviseRunOptions = {}) =>
      superviseRunAt(dir, executor, name, opts),
    collectWarnings: async (executor: CommandExecutor, incomplete?: (reason: string) => void) =>
      collectTaskWarnings(BACKUP_UNIT_KIND, executor, dir, await listTaskUnits(BACKUP_UNIT_KIND, dir, parseServiceUnit, task => task.name), incomplete),
  }
}

/** The backup task store as a consumer sees it (the factory's object, one kind). */
export type BackupTaskStore = ReturnType<typeof backupTasks>

// --- Status derivation ------------------------------------------------------
//
// Re-exported here so this module stays the one import a backup caller needs:
// `parseSystemdTimestamp` + the disabled-history note come from
// systemd-status.ts, everything else from task-units.ts.

export { DISABLED_HISTORY_NOTE, parseSystemdTimestamp }

// --- Run-Now supervision (LOCAL-ONLY: systemd + journald, never PBS) ---------

export type { SuperviseRunOptions }

export interface SuperviseRunResult {
  /** 'success' | 'skipped' (benign too-soon) | 'running' (hit the ceiling). */
  status: 'success' | 'skipped' | 'running'
  /** True when the service was ALREADY running when Run-Now fired (no fresh start). */
  alreadyRunning: boolean
  /** Per-archive stats recovered from the helper's journal result JSON. */
  archives?: string[]
  /** The `Starting backup: …` target line, when recovered. */
  target?: string
  /** The metadata-mode low-fd warning, when the run emitted it. */
  nofileWarning?: string
  /** Why a run did nothing (too-soon) or is still running (ceiling). */
  reason?: string
  /** Retention prune counts recovered from the helper's result (16.11). */
  prune?: BackupPruneResult
  /** Completed-with-warning detail (e.g. a prune that failed after a good backup). */
  warnings?: string[]
  /**
   * Nested filesystems the run actually CROSSED, per archive (backup2.2). The
   * positive half of the never-silent contract: `warnings` names what was left
   * out, this names what was taken in. Live-proof wave 1 found it recovered by
   * the direct (unit) path and dropped by the supervised one.
   */
  includedNested?: Record<string, string[]>
  /**
   * backup2.3's three facts — what each source's consistency was DERIVED to be,
   * which transient snapshots existed while the run read, and which archive
   * roots the client was actually handed. DESIGN.md promises the run result
   * carries all three; live-proof wave 2 found the supervised Run-Now path
   * dropping them (the same omission wave 1 caught for `includedNested`), so a
   * UI Run-Now could not tell a snapshot run from a live one.
   */
  consistency?: BackupArchiveConsistency[]
  snapshots?: BackupTransientSnapshot[]
  expansion?: BackupExpandedArchive[]
}

/** The shape the backup-task helper prints as JSON (its `job.result`). */
interface HelperResult extends TaskHelperResult {
  status?: string
  archives?: string[]
  target?: string
  nofileWarning?: string
  reason?: string
  prune?: BackupPruneResult
  warnings?: string[]
  includedNested?: Record<string, string[]>
  consistency?: BackupArchiveConsistency[]
  snapshots?: BackupTransientSnapshot[]
  expansion?: BackupExpandedArchive[]
}

/**
 * Recover the helper's result JSON from the unit journal — the backup-task
 * helper prints `{ task, result }` to stdout on completion, so the
 * too-soon/skipped classification (and the per-archive stats) survive into the
 * manual supervisor. Returns null when no result line is present.
 */
export function parseHelperResult(journal: string): HelperResult | null {
  return parseHelperResultGeneric<HelperResult>(journal)
}

/**
 * Run a task NOW through its own systemd unit and supervise to completion
 * (task-units.ts owns the start/poll/classify loop). What stays backup's is the
 * MAPPING below: the helper's per-archive stats, retention counts, nested
 * boundary facts and consistency records are pbc's, not every task kind's.
 */
async function superviseRunAt(
  dir: string,
  executor: CommandExecutor,
  name: string,
  opts: SuperviseRunOptions = {},
): Promise<SuperviseRunResult> {
  const run = await superviseTaskRun<HelperResult>(BACKUP_UNIT_KIND, dir, executor, name, opts)
  const helper = run.helper
  const result: SuperviseRunResult = { status: run.status, alreadyRunning: run.alreadyRunning }
  if (helper?.archives?.length)
    result.archives = helper.archives
  if (helper?.target)
    result.target = helper.target
  if (helper?.nofileWarning)
    result.nofileWarning = helper.nofileWarning
  // Retention (16.11): the counts — and a prune that failed after a SUCCESSFUL
  // backup — travel through the helper's result JSON, so a UI Run-Now surfaces
  // them exactly like a scheduled run's journal does.
  if (helper?.prune)
    result.prune = helper.prune
  if (helper?.warnings?.length)
    result.warnings = helper.warnings
  // backup2.2: what the run DID cross travels the same way the omissions do —
  // a Run-Now must not report only half the boundary story.
  if (helper?.includedNested && Object.keys(helper.includedNested).length)
    result.includedNested = helper.includedNested
  // backup2.3: consistency / transient snapshots / expansion travel the same
  // way. An absent field stays ABSENT — never an empty array.
  if (helper?.consistency?.length)
    result.consistency = helper.consistency
  if (helper?.snapshots?.length)
    result.snapshots = helper.snapshots
  if (helper?.expansion?.length)
    result.expansion = helper.expansion
  // Both skip flavours report as 'skipped' — the benign too-soon collision and a
  // gated off-week fire (which a Run-Now can only meet by landing on one already
  // in flight). The helper's own `reason` says which; `run.reason` is set only
  // when supervision hit its ceiling.
  if (helper?.reason)
    result.reason = helper.reason
  else if (run.reason)
    result.reason = run.reason
  else if (result.status === 'skipped')
    result.reason = 'snapshot timestamp collision (1-second resolution) — nothing new to back up yet'
  return result
}
