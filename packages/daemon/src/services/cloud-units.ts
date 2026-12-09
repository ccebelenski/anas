import type { CloudSyncTask, DashboardWarning } from '@anas/shared'
import type { CommandExecutor } from '../executor/types.js'
import type { SuperviseRunOptions, TaskUnitKind } from './task-units.js'
import type { TaskHelperResult } from './unit-run-status.js'
import { BACKUP_SKIP_EXIT_CODE, CloudSyncTask as CloudSyncTaskSchema } from '@anas/shared'
import { DISABLED_HISTORY_NOTE, parseSystemdTimestamp } from './systemd-status.js'
// Everything generic lives in task-units.ts and is handed CLOUD_UNIT_KIND: the
// status derivation, the journald reads, the biweekly gate, Run-Now
// supervision, the dashboard warnings AND the store plumbing (marked-JSON
// parse, dir read, write + enable/disable). What stays HERE is what is
// genuinely cloud sync's — the unit TEXT this store renders and the
// CloudSyncTask schema it parses back.
import { quoteExecArg, refuseControlChars } from './systemd-unit-store.js'
import { collectTaskWarnings, effectiveSchedule, listTaskUnits, parseTaskUnit, superviseTaskRun, taskStore } from './task-units.js'
import { parseHelperResult as parseHelperResultGeneric } from './unit-run-status.js'

/**
 * Cloud sync TASKS (story rclone.2) — the fifth unit store, built on the ONE
 * prefix-parameterised helper the backup store already uses.
 *
 * Each task is an `anas-cloud-<name>.service` + `.timer` pair. There is NO
 * second config source and NO custom scheduler: CRUD writes/rewrites/removes
 * the two unit files and drives `systemctl` to reload + enable/disable the
 * timer. The canonical CloudSyncTask JSON is embedded in the service file as an
 * `X-ANAS-Task=` comment and is the SINGLE source of truth parsed back — we
 * never reverse-engineer it from ExecStart.
 *
 * Status is LOCAL-ONLY (the backup ruling, reapplied — ANAS never asks a cloud
 * remote when it last received data): last result / next run / overdue from
 * persistent systemd unit+timer state, recent run detail from journald (labeled
 * recent-only; it rotates). Every derivation fails open.
 *
 * Public API mirrors `backup-units.ts` function for function, on purpose
 * (parallel construction): a reader who knows one store knows the other.
 */

/** The timer executes this compiled runner (ships in dist — see cloud-task.ts). */
const RUNNER_NODE = '/usr/bin/node'
const RUNNER_SCRIPT = '/opt/anas/packages/daemon/dist/cloud-task.js'
const UNIT_PREFIX = 'anas-cloud-'
/** The service-file line that carries the canonical task JSON (as a comment). */
const TASK_MARKER = 'X-ANAS-Task='
/**
 * rclone's own failure lines — a real, actionable cause, preferred over
 * systemd's generic "Failed with result" trailer. Every `NewFs` failure (an
 * unreachable host, bad credentials, an unknown remote) prints one of these.
 */
const RCLONE_FAILURE_MSG_RE = /Failed to (?:copy|sync|create file system|lsjson)/i

/**
 * Cloud sync's descriptor — the ONE place this store's identity is written
 * down.
 *
 * ⚠ `prefix` MUST stay disjoint from every other kind's (see `TaskUnitKind`):
 * the store reads itself by listing `anas-cloud-*.service`, and a prefix that
 * overlapped backup's would make each store adopt — and then rewrite — the
 * other's units. `anas-cloud-` and `anas-backup-` share no prefix relation in
 * either direction.
 */
export const CLOUD_UNIT_KIND: TaskUnitKind = {
  prefix: UNIT_PREFIX,
  marker: TASK_MARKER,
  runnerScript: RUNNER_SCRIPT,
  warningCategory: 'cloud',
  label: 'cloud sync',
  title: 'Cloud sync',
  view: 'Cloud Sync',
  logTag: '[cloud]',
  causeHints: [RCLONE_FAILURE_MSG_RE],
}

export { DEFAULT_SYSTEMD_DIR, runFailed, validateSchedule } from './task-units.js'

// --- Runner argv -------------------------------------------------------------

/** The argv the timer passes to the runner (which POSTs the run job + polls it). */
export function runnerArgs(task: { name: string }): string[] {
  return ['--name', task.name]
}

// --- Unit rendering ----------------------------------------------------------

/**
 * Render the `.service` unit. The `X-ANAS-Task=` comment embeds the canonical
 * task JSON (single line) — the ONLY thing the parser reads back. ExecStart is
 * for systemd to actually run; it is never parsed by us.
 *
 * `SuccessExitStatus=` declares the runner's deliberate-skip code: a biweekly
 * off-week fire did nothing ON PURPOSE, so systemd must record success (no
 * dashboard warning, no failed unit) while `ExecMainStatus` still tells the
 * status derivation that no sync ran. Emitted for every task so the unit shape
 * stays uniform.
 *
 * No `LimitNOFILE=` here: that knob is pbc's fd-hoarding problem, and a knob
 * nobody needs is a knob nobody should be able to set.
 *
 * `createdAt` (own.13 0b) is the STORE's own field — when the unit came into
 * being, ISO 8601 UTC — written beside the task's fields so an edit (an atomic
 * rename that gives the file a new birth) keeps the task's journal history.
 * The store always supplies it; a caller rendering for a parse proof may omit
 * it, and no task schema ever sees it (zod strips it on the way back in).
 */
export function renderServiceUnit(task: CloudSyncTask, createdAt?: string): string {
  // cr.51 defensive mirror of the snapshot writer's C1 guard: the name is a
  // slug today (BackupName), but the unit file is a boundary in its own right.
  refuseControlChars(task.name, 'task name')
  const execStart = [RUNNER_NODE, CLOUD_UNIT_KIND.runnerScript, ...runnerArgs(task).map(quoteExecArg)].join(' ')
  return [
    '[Unit]',
    `Description=ANAS cloud sync task ${task.name}`,
    `# ${TASK_MARKER}${JSON.stringify(createdAt === undefined ? task : { ...task, createdAt })}`,
    '',
    '[Service]',
    'Type=oneshot',
    '# a deliberate skip (biweekly off week) is a success, not a failure',
    `SuccessExitStatus=${BACKUP_SKIP_EXIT_CODE}`,
    `ExecStart=${execStart}`,
    '',
  ].join('\n')
}

/** Render the `.timer` unit for a task's schedule. */
export function renderTimerUnit(task: CloudSyncTask): string {
  // cr.51: name and the raw-schedule expression both land on their own lines;
  // the schema keeps them single-line, the writer asks again.
  refuseControlChars(task.name, 'task name')
  const onCalendar = effectiveSchedule(task)
  refuseControlChars(onCalendar, 'OnCalendar expression')
  return [
    '[Unit]',
    `Description=ANAS cloud sync timer ${task.name}`,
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

// --- The store object -------------------------------------------------------

/**
 * Cloud sync's task store (own.13): the factory object with CLOUD_UNIT_KIND,
 * the CloudSyncTask schema, the unit rendering and the directory bound ONCE,
 * plus the members this store adds — rclone's counters mapped off the shared
 * supervision, the remote-reference read the remotes DELETE refuses on, and
 * the dashboard collector that composes that with the shared one (own.13 0b:
 * every list goes through the factory's `list()`, the ONE list answer).
 */
/** This store's parse of its marked JSON — the ONE copy the factory and the two direct list reads use. */
/** Parse a unit's text as a cloud sync task (null when it is not one) — the kind's public parse. */
export const parseServiceUnit = (content: string) => parseTaskUnit(CLOUD_UNIT_KIND, content, CloudSyncTaskSchema)

export function cloudTasks(dir: string) {
  return {
    ...taskStore<CloudSyncTask>({
      kind: CLOUD_UNIT_KIND,
      parse: parseServiceUnit,
      keyOf: task => task.name,
      render: (task, createdAt) => ({ service: renderServiceUnit(task, createdAt), timer: renderTimerUnit(task) }),
      runOperation: 'cloud.task.run',
    }, dir),
    superviseRun: (executor: CommandExecutor, name: string, opts: SuperviseRunOptions = {}) =>
      superviseRunAt(dir, executor, name, opts),
    tasksReferencingRemote: (remote: string) => tasksReferencingRemoteIn(dir, remote),
    collectWarnings: (executor: CommandExecutor, incomplete?: (reason: string) => void) =>
      collectCloudWarningsIn(dir, executor, incomplete),
  }
}

/** The cloud sync task store as a consumer sees it (the factory's object, one kind). */
export type CloudTaskStore = ReturnType<typeof cloudTasks>

/**
 * The task store could not be read completely, so which tasks name a remote
 * is unknown (cr3 CLOUD-L8). The message names what could not be read.
 */
export class TaskStoreUnreadableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TaskStoreUnreadableError'
  }
}

/**
 * The names of the tasks that reference `remote` — the hard 409 the remotes
 * DELETE door and the retarget confirm ask for. FAIL CLOSED (cr3 CLOUD-L8): a
 * missing fact may only tighten, and before cr3 an unreadable unit dir — or a
 * unit whose task JSON no longer parses (version skew, a hand edit) — read as
 * "no task", which opened the delete refusal and skipped the retarget confirm
 * for exactly the task it could not see. Now either throws
 * {@link TaskStoreUnreadableError}, naming the unit (the task DELETE door
 * removes an unparseable unit, cr.41b).
 */
async function tasksReferencingRemoteIn(dir: string, remote: string): Promise<string[]> {
  const list = await listTaskUnits(CLOUD_UNIT_KIND, dir, parseServiceUnit, task => task.name)
  if (list.code === 'unlistable')
    throw new TaskStoreUnreadableError(`the cloud sync task units in ${dir} could not be listed, so whether a task uses remote '${remote}' is unknown`)
  if (list.unreadable.length) {
    const first = list.unreadable[0]!
    const detail = first.why === 'name-mismatch'
      ? `${first.file} names a different task`
      : `${first.file} could not be ${first.why}`
    throw new TaskStoreUnreadableError(`${detail}, so whether its task uses remote '${remote}' is unknown `
      + '- fix or remove that cloud sync task first')
  }
  const names = list.items.filter(t => t.remote === remote).map(t => t.name)
  names.sort()
  return names
}

// --- Status derivation ------------------------------------------------------

export { DISABLED_HISTORY_NOTE, parseSystemdTimestamp }

export type { SuperviseRunOptions }

export interface CloudSuperviseRunResult {
  /** 'success' | 'skipped' (deliberate off-week) | 'running' (hit the ceiling). */
  status: 'success' | 'skipped' | 'running'
  /** True when the service was ALREADY running when Run-Now fired (no fresh start). */
  alreadyRunning: boolean
  /** Why a run did nothing, or is still running (the ceiling). */
  reason?: string
  /**
   * The run's own numbers, recovered from the helper's journal result JSON —
   * so a UI Run-Now reports exactly what a scheduled run's journal shows.
   */
  run?: CloudHelperResult
}

/** The shape the cloud-task helper prints as JSON (its `job.result`). */
export interface CloudHelperResult extends TaskHelperResult {
  status?: string
  reason?: string
  mode?: string
  source?: string
  destination?: string
  snapshot?: string
  bytes?: number
  totalBytes?: number
  transfers?: number
  checks?: number
  deletes?: number
  errors?: number
  elapsed?: number
  errorLines?: string[]
  warnings?: string[]
}

/** Recover the helper's result JSON from the unit journal (null when absent). */
export function parseHelperResult(journal: string): CloudHelperResult | null {
  return parseHelperResultGeneric<CloudHelperResult>(journal)
}

/**
 * Run a task NOW through its own systemd unit and supervise it to completion
 * (task-units.ts owns the start/poll/classify loop). What stays cloud sync's is
 * the MAPPING below: rclone's counters are this store's, not every kind's.
 */
async function superviseRunAt(
  dir: string,
  executor: CommandExecutor,
  name: string,
  opts: SuperviseRunOptions = {},
): Promise<CloudSuperviseRunResult> {
  const run = await superviseTaskRun<CloudHelperResult>(CLOUD_UNIT_KIND, dir, executor, name, opts)
  const result: CloudSuperviseRunResult = { status: run.status, alreadyRunning: run.alreadyRunning }
  if (run.helper)
    result.run = run.helper
  if (run.helper?.reason)
    result.reason = run.helper.reason
  else if (run.reason)
    result.reason = run.reason
  return result
}

/**
 * Collect the dashboard 'cloud' warnings from the task store (cr3, the backup
 * area's hand-off). With `incomplete`, every row the store's list answer could
 * not use is named through it — the unit directory, or a unit file by name —
 * so the section can say it is partial instead of reading as "no cloud
 * warnings", while the readable tasks still warn. Without it, a row that is
 * not a task is skipped (fail open).
 */
async function collectCloudWarningsIn(
  dir: string,
  executor: CommandExecutor,
  incomplete?: (reason: string) => void,
): Promise<DashboardWarning[]> {
  const list = await listTaskUnits(CLOUD_UNIT_KIND, dir, parseServiceUnit, task => task.name)
  // A directory that cannot be listed is a failed section, never an empty
  // store (collectTaskWarnings throws the same sentence every other door
  // does); the callback says the cloud-side word for it first, as it did.
  if (list.code === 'unlistable') {
    incomplete?.(`the cloud sync task units in ${dir} could not be listed`)
    return collectTaskWarnings(CLOUD_UNIT_KIND, executor, dir, list, incomplete)
  }
  if (!incomplete) {
    // Fail-open without the callback: a row that is not a task is skipped.
    return collectTaskWarnings(CLOUD_UNIT_KIND, executor, dir, { code: 'ok', items: list.items, unreadable: [] })
  }
  for (const u of list.unreadable) {
    incomplete(u.why === 'name-mismatch'
      ? `cloud sync task unit ${u.file} names a different task`
      : `cloud sync task unit ${u.file} could not be ${u.why}`)
  }
  return collectTaskWarnings(CLOUD_UNIT_KIND, executor, dir, { code: 'ok', items: list.items, unreadable: [] }, incomplete)
}
