import type { DashboardWarning, ReplicationTargetDrift, ReplicationTask, ReplicationTaskStatus } from '@anas/shared'
import type { CommandExecutor, ExecResult } from '../executor/types.js'
import type { TreeUnchecked } from './replication-drift.js'
import type { ListedSnapshot, SnapshotIdentity } from './replication-snapshots.js'
import type { Transport } from './replication-transport.js'
import type { TaskUnitKind } from './task-units.js'
import { DatasetPath, LenientReplicationTask as LenientReplicationTaskSchema, ReplicationTask as ReplicationTaskSchema, SnapshotName } from '@anas/shared'
import { parseTreeSnapshots, zfsTreeSnapshotsArgs } from '../parsers/zfs-tree.js'
import { checkTargetDrift, nextIncrementalBase, readBaseHeld, treeUncheckedClause, treeUncheckedSentence, worstTargetDrift, writeOrAtimeRead } from './replication-drift.js'
import { replicationHoldTag } from './replication-holds.js'
import { identityOf, readLocalSnapshots, readRemoteSnapshots, sharedSnapshots, snapshotNames } from './replication-snapshots.js'
import { judgeTreeTargets } from './replication-tree-gate.js'
import { readFailureReason, readTreeFactsWith } from './replication-tree-read.js'
import { isTransientRunSnapshot } from './snapshot-naming.js'
// The unit-store plumbing (marker regex, the ExecStart quoting, the control-
// character refusal) is the ONE shared copy in systemd-unit-store.ts — this
// store was its fourth hand-copy and its last private leftovers (third pass).
import { markerRegex, quoteExecArg, refuseControlChars } from './systemd-unit-store.js'
import { DEFAULT_SYSTEMD_DIR, taskStore } from './task-units.js'
import { deriveUnitRunStatus, newestHelperResult, readOnce, toSystemdRunResult, TRIGGER_SLACK_MS } from './unit-run-status.js'

export { DEFAULT_SYSTEMD_DIR }

/**
 * Recurring replication TASKS (Epic 5.5.3) — the systemd units ARE the store.
 *
 * Each task is a `anas-repl-<name>.service` + `.timer` pair in the systemd unit
 * directory. There is NO second config source and NO custom scheduler (standing
 * ruling): CRUD writes/rewrites/removes the two unit files and drives
 * `systemctl` to reload + enable/disable the timer. The canonical ReplicationTask
 * JSON is embedded verbatim in the service file as an `X-ANAS-Task=` comment and
 * is the SINGLE source of truth for parsing a task back — we never
 * reverse-engineer it from ExecStart.
 *
 * Status is DERIVED, never stored (Principle 7): authoritative last-success/lag
 * come from ZFS snapshot state on both ends (the newest source snapshot also
 * present on the target IS the durable record); current failure state comes from
 * systemd; journald is forensics only. Every derivation fails open to
 * nulls/'unknown' so one broken source never blanks the view.
 */

const ZFS = '/usr/sbin/zfs'
/** The timer executes this compiled runner (ships in dist — see replicate-task.ts). */
const RUNNER_NODE = '/usr/bin/node'
const RUNNER_SCRIPT = '/opt/anas/packages/daemon/dist/replicate-task.js'
const UNIT_PREFIX = 'anas-repl-'
/**
 * This store's unit-name prefix, exported for the boot sweep of orphan timer
 * stamps ({@link sweepOrphanTaskStamps} takes bare prefixes too). Same constant
 * as `UNIT_PREFIX` — one home, two names, because the sweep needs the prefix
 * and nothing else about this store.
 */
export const REPLICATION_UNIT_PREFIX = UNIT_PREFIX
/** The service-file line that carries the canonical task JSON (as a comment). */
const TASK_MARKER = 'X-ANAS-Task='

/** Replication's descriptor — the ONE place this store's identity is written down (own.13). */
export const REPLICATION_UNIT_KIND: TaskUnitKind = {
  prefix: UNIT_PREFIX,
  marker: TASK_MARKER,
  runnerScript: RUNNER_SCRIPT,
  warningCategory: 'replication',
  label: 'replication',
  title: 'Replication',
  view: 'Replication',
  logTag: '[replication]',
}

export function serviceUnitName(name: string): string {
  return `${UNIT_PREFIX}${name}.service`
}
export function timerUnitName(name: string): string {
  return `${UNIT_PREFIX}${name}.timer`
}

// --- Runner argv -------------------------------------------------------------

/**
 * The argv the timer passes to the runner. Source dataset is pool-relative
 * ('' = the pool root); everything else is passed only when it DIFFERS from the
 * endpoint's own default, the idiom this ExecStart has always used (the runner
 * is a dumb conduit and the endpoint owns the defaults).
 */
export function runnerArgs(task: ReplicationTask): string[] {
  const args = [
    '--pool',
    task.source.pool,
    '--dataset',
    task.source.dataset,
    '--target-pool',
    task.target.pool,
  ]
  if (task.target.dataset !== undefined && task.target.dataset !== '')
    args.push('--target-dataset', task.target.dataset)
  // Stage 3: emit the target LOCATION so the runner replicates to a peer/remote.
  // Absent or 'local' → nothing (the runner defaults to a same-node target).
  const location = task.target.location
  if (location && location.kind !== 'local') {
    args.push('--location-kind', location.kind)
    if (location.name !== undefined)
      args.push('--location-name', location.name)
  }
  if (task.snapshotFirst)
    args.push('--snapshot-first')
  // 9.4: the notification MODE is stored in the task JSON above, but the ONE
  // place that actually notifies is the one-shot replicate endpoint — which
  // knows nothing about tasks — so the runner has to carry it there. Emitted
  // ONLY for the opt-in `always`: the endpoint already defaults to 'on-failure',
  // so a quiet task's ExecStart stays byte-identical to what it was before the
  // field existed (and a unit rewritten by a newer daemon never hands an older
  // runner a flag it cannot parse).
  if (task.notify === 'always')
    args.push('--notify', task.notify)
  // rrep.2 (#84, R10): the recursion fields ride the flag list LAST, so a task
  // without them keeps the argv (and the ExecStart) it had before the fields
  // existed, in the same order (R0). `--exclude` repeats, one per entry, in the
  // stored order — the runner forwards the list to the endpoint verbatim.
  if (task.recursive === true) {
    args.push('--recursive')
    for (const name of task.exclude ?? [])
      args.push('--exclude', name)
  }
  return args
}

// --- Unit rendering ----------------------------------------------------------
// (The ExecStart quoting + control-character refusal moved to
// systemd-unit-store.ts `quoteExecArg` — cr.51 lifted it so the snapshot,
// cloud and scrub writers refuse the same thing the same way.)

/**
 * Render the `.service` unit. The `X-ANAS-Task=` comment embeds the canonical
 * task JSON (single line) — the ONLY thing the parser reads back. ExecStart is
 * for systemd to actually run; it is never parsed by us.
 *
 * `createdAt` (own.13 0b, the store's own field) is when the unit came into
 * being, ISO 8601 UTC; the store writes it beside the task's fields so an edit
 * (an atomic rename that gives the file a new birth) keeps the task's journal
 * history. A caller rendering for a parse proof may omit it, and no task schema
 * ever sees it (zod strips it on the way back in).
 *
 * Injection refusal (cr.51r / review C1 possibles): the ExecStart tokens have
 * refused control characters since cr.51 (via {@link quoteExecArg}); `name`
 * lands in `Description=` and now asks too — the unit file is a security
 * boundary in its own right, so a direct renderer call refuses like the route
 * does. Throws — the caller writes NOTHING.
 */
export function renderServiceUnit(task: ReplicationTask, createdAt?: string): string {
  refuseControlChars(task.name, 'task name')
  const execStart = [RUNNER_NODE, RUNNER_SCRIPT, ...runnerArgs(task).map(quoteExecArg)].join(' ')
  return [
    '[Unit]',
    `Description=ANAS replication task ${task.name}`,
    `# ${TASK_MARKER}${JSON.stringify(createdAt === undefined ? task : { ...task, createdAt })}`,
    '',
    '[Service]',
    'Type=oneshot',
    `ExecStart=${execStart}`,
    '',
  ].join('\n')
}

/**
 * Render the `.timer` unit for a task's schedule. Same refusals as the service
 * (cr.51r): `name` in `Description=`, and the raw OnCalendar expression — the
 * route validates it with `systemd-analyze calendar`, but the writer asks
 * again about control characters before it lands on its line.
 */
export function renderTimerUnit(task: ReplicationTask): string {
  refuseControlChars(task.name, 'task name')
  refuseControlChars(task.schedule, 'OnCalendar expression')
  return [
    '[Unit]',
    `Description=ANAS replication timer ${task.name}`,
    '',
    '[Timer]',
    `OnCalendar=${task.schedule}`,
    'Persistent=true',
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n')
}

/**
 * Parse the canonical ReplicationTask out of a `.service` unit's body by reading
 * its `X-ANAS-Task=` line (with or without the leading `# `) and validating the
 * JSON.
 *
 * Strict-on-write, LENIENT-ON-READ (the store's timer keeps firing whatever we
 * think): a stored task that fails STRICT validation but parses under the
 * lenient variant (a dataset that no longer matches the narrowed regex, say) is
 * returned FLAGGED `invalid` — never silently dropped — so the UI shows it and
 * the operator can delete/repair it. Returns null only when the marker is
 * absent, the JSON is malformed, or it fails even lenient parsing (the caller
 * skips those, logging to journald).
 */
export function parseServiceUnit(content: string): ReplicationTask | null {
  const markerRe = markerRegex(TASK_MARKER)
  for (const line of content.split('\n')) {
    const m = line.match(markerRe)
    if (!m)
      continue
    let json: unknown
    try {
      json = JSON.parse(m[1])
    }
    catch {
      return null
    }
    const strict = ReplicationTaskSchema.safeParse(json)
    if (strict.success)
      return strict.data
    // Strict failed — keep it visible if it parses leniently, flagged for repair.
    const lenient = LenientReplicationTaskSchema.safeParse(json)
    if (lenient.success) {
      return {
        ...lenient.data,
        invalid: true,
        invalidReason: strict.error.issues[0]?.message ?? 'failed strict validation',
      }
    }
    return null
  }
  return null
}

// --- The store object (own.13) ----------------------------------------------

/**
 * Replication's task store (own.13): the factory object with REPLICATION_UNIT_KIND,
 * the LENIENT parseServiceUnit, the unit rendering and the directory bound ONCE,
 * plus the members this store adds — its ZFS lag/drift status on top of the
 * shared systemd derivation. Reads, writes and removes are all the store's
 * (own.13 2a: the module's private writer and remover are gone).
 */
export function replicationTasks(dir: string) {
  const store = taskStore<ReplicationTask>({
    kind: REPLICATION_UNIT_KIND,
    parse: parseServiceUnit,
    keyOf: task => task.name,
    render: (task, createdAt) => ({ service: renderServiceUnit(task, createdAt), timer: renderTimerUnit(task) }),
    runOperation: 'replication.task.run',
  }, dir)
  return {
    ...store,
    deriveStatus: (executor: CommandExecutor, task: ReplicationTask, remoteTargetSnapshots?: TargetSnapshotsResolver, remoteTargetZfs?: TargetZfsRunner, opts: ReplicationStatusOptions = {}) =>
      deriveTaskStatus(store, executor, task, remoteTargetSnapshots, remoteTargetZfs, opts),
    collectStatuses: (executor: CommandExecutor, tasks: ReplicationTask[], remoteTargetSnapshots?: TargetSnapshotsResolver, remoteTargetZfs?: TargetZfsRunner) =>
      collectTaskStatuses(store, executor, tasks, remoteTargetSnapshots, remoteTargetZfs),
  }
}

/** The replication task store as a consumer sees it (the factory's object, one kind). */
export type ReplicationTaskStore = ReturnType<typeof replicationTasks>

/** Options for replication's status derivation. */
export interface ReplicationStatusOptions {
  /**
   * repl.drift, the dashboard: a peer or remote target is never read here
   * (no ssh); its drift is what the task's last run recorded, as of then.
   */
  remoteDriftFromLastRun?: boolean
}

// --- Status derivation ------------------------------------------------------

/**
 * The full ZFS names a task's source and target resolve to (mirrors the
 *  stage-1 endpoint's target resolution).
 *
 * An EMPTY target dataset is the same instruction as an absent one ("the
 * source's own relative path" — the schema says '' is the default, and the
 * runner and `endpoints()` already drop it). rrep.2 fold D2: this used `??`,
 * so a task stored with `''` was guarded, lag-derived and hold-named against
 * `<pool>/` while its run replicated to `<pool>/<source rel>`.
 */
export function resolveTaskDatasets(task: ReplicationTask): { sourceFull: string, targetFull: string } {
  const sourceFull = task.source.dataset ? `${task.source.pool}/${task.source.dataset}` : task.source.pool
  const targetRel = task.target.dataset || (task.source.dataset || task.source.pool)
  return { sourceFull, targetFull: `${task.target.pool}/${targetRel}` }
}

/**
 * A dataset's snapshots newest-first (by createtxg), `[]` when ZFS says the
 * dataset does not exist, or null when the listing could not be read (cr3
 * REPLICATION-L6 / INVENTED-STATE-M5). Before, every failure was `[]`: a
 * LOCAL target whose listing failed read as "never replicated" and the grid
 * showed every source snapshot behind and "Last replicated —".
 */
async function listSnapshots(executor: CommandExecutor, fullDataset: string): Promise<ListedSnapshot[] | null> {
  const r = await readLocalSnapshots(executor, fullDataset)
  if (!r.ok)
    return null
  return r.exists ? r.snapshots : []
}

/**
 * Derive one task's live status. lastReplicated* and snapshotsBehind come from
 * ZFS (the newest source snapshot also on the target); lastRunResult from
 * systemd; nextRunAt from the timer. Source with no snapshots (or gone) → nulls.
 */
/**
 * How a caller supplies the TARGET's snapshots for a task whose target is
 * non-local (stage 3): NEWEST FIRST, each with its guid (cr5.rg: the lag
 * counts a snapshot as replicated only when the target has the same snapshot,
 * name and guid), or null when the remote could not be read (transport down ≠
 * "nothing replicated" — status must show unknown, never a false "N behind").
 */
export type TargetSnapshotsResolver
  = (task: ReplicationTask, targetFull: string) => Promise<SnapshotIdentity[] | null>

/**
 * repl.drift: run `zfs <args>` where a NON-local task's target lives (the
 * transport's ssh argv).
 */
export type TargetZfsRunner = (task: ReplicationTask, args: string[]) => Promise<ExecResult>

/**
 * repl.drift: what the task's LAST RUN recorded about its target — the
 * newest runner result line in the unit's journal, taken only when it is the
 * last run's own line (its time within {@link TRIGGER_SLACK_MS} of the run's
 * end), with a state and names the shared schemas accept. Changed (worst)
 * first. Null when the last run recorded nothing.
 */
function recordedDrift(journal: string, lastRunAt: string | null): ReplicationTargetDrift | null {
  const newest = newestHelperResult(journal)
  if (!newest || newest.at === null || lastRunAt === null)
    return null
  if (Math.abs(Date.parse(lastRunAt) - Date.parse(newest.at)) > TRIGGER_SLACK_MS)
    return null
  const list = newest.result.targetDrift
  if (!Array.isArray(list))
    return null
  const valid = list.filter((r): r is { state: 'modified' | 'exposed', dataset: string, base: string } =>
    !!r && typeof r === 'object'
    && ((r as { state?: unknown }).state === 'modified' || (r as { state?: unknown }).state === 'exposed')
    && DatasetPath.safeParse((r as { dataset?: unknown }).dataset).success
    && SnapshotName.safeParse((r as { base?: unknown }).base).success)
  const pick = valid.find(r => r.state === 'modified') ?? valid[0]
  return pick ? { state: pick.state, dataset: pick.dataset, base: pick.base, asOf: newest.at } : null
}

/** A task's lag and target state, read from ZFS (no systemd). */
interface TaskTargetRead {
  lastReplicatedSnapshot: string | null
  lastReplicatedAt: string | null
  snapshotsBehind: number | null
  targetDrift?: ReplicationTargetDrift
  /**
   * repl.drift review P4: re-reads the target's snapshot listing the verdict
   * was judged against and answers whether it is UNCHANGED — false when it
   * changed (a receive landed between the listing and the `written@` read)
   * or could not be read. Set whenever `targetDrift` was read; the daily
   * check alerts only on a `modified` verdict this confirms. Nothing is kept:
   * the first listing lives only in this closure for the one check.
   */
  confirmUnchanged?: () => Promise<boolean>
}

/** A tree's per-dataset snapshots (names and guids) as one comparable value. */
function treeSnapshotsKey(snaps: Map<string, SnapshotIdentity[]>): string {
  return JSON.stringify([...snaps])
}

/**
 * The ZFS half of a task's status (repl.drift: shared by the status read and
 * the daily drift check): the lag from the source and target listings, and
 * the target's state against the snapshot its next incremental starts from.
 * A peer/remote target is read only through the readers given (none: the lag
 * and the drift stay unknown/absent, and nothing is opened).
 */
export async function readTaskTarget(
  executor: CommandExecutor,
  task: ReplicationTask,
  remoteTargetSnapshots?: TargetSnapshotsResolver,
  remoteTargetZfs?: TargetZfsRunner,
): Promise<TaskTargetRead> {
  const { sourceFull, targetFull } = resolveTaskDatasets(task)
  // newest-first. ⚠ Transient backup snapshots (`anas-backup-<task>-<ts>`) are
  // dropped here as well as in the base discovery (backup2.3): they are never
  // replicated by design, so counting them would report a healthy task as N
  // behind for as long as a backup run is in flight — and the count would then
  // silently fix itself when the run's `finally` destroyed them.
  // A source listing that could not be read leaves all three unknown (null),
  // exactly as a source with no snapshots does: no lag is derived from it.
  const allSourceSnaps = (await listSnapshots(executor, sourceFull)) ?? []
  const sourceSnaps = allSourceSnaps.filter(s => !isTransientRunSnapshot(s.snapshotName))
  let lastReplicatedSnapshot: string | null = null
  let lastReplicatedAt: string | null = null
  let snapshotsBehind: number | null = null
  let targetDrift: ReplicationTargetDrift | undefined
  let confirmUnchanged: (() => Promise<boolean>) | undefined

  if (sourceSnaps.length > 0) {
    // Local target → list locally. Non-local target → the injected resolver
    // reads the REMOTE's snapshots over SSH (stage 3); without a resolver the
    // remote is unreadable here, so the lag honestly stays unknown (nulls).
    const isLocalTarget = !task.target.location || task.target.location.kind === 'local'
    // cr3: a target listing that could not be read is UNKNOWN (null), never
    // "nothing replicated"; a target ZFS says does not exist is the truth
    // "nothing replicated yet" (an empty list).
    const readTarget = async (): Promise<SnapshotIdentity[] | null> => {
      if (isLocalTarget) {
        const listed = await listSnapshots(executor, targetFull)
        return listed === null ? null : listed.map(identityOf)
      }
      return remoteTargetSnapshots ? remoteTargetSnapshots(task, targetFull) : null
    }
    const targetIds = await readTarget()
    /** The target's names newest first (repl.drift). */
    const targetOrder = targetIds === null ? null : snapshotNames(targetIds)
    // cr5.rg: which source snapshots the target holds as the SAME snapshot. A
    // guid that could not be read leaves the lag and the target state
    // unknown, exactly as a listing that could not be read does.
    const sourceIds = allSourceSnaps.map(identityOf)
    const identity = targetIds === null ? null : sharedSnapshots(sourceIds, targetIds)

    // repl.drift: the snapshot the next incremental starts from, and whether
    // the target still matches it (`written@<base>`) and is read-only — ONE
    // read where the target lives. A READ only: nothing here notifies (the
    // alert comes from runs and the daily check). A recursive task's LAG is
    // its root's; its target state is the worst of its copies' (P1, below).
    const next = targetIds === null ? null : nextIncrementalBase(sourceIds, targetIds)
    const base = next?.ok ? next.base : undefined
    if (base !== undefined && targetOrder !== null) {
      const runTarget = isLocalTarget
        ? (args: string[]) => executor.exec(ZFS, args)
        : remoteTargetZfs ? (args: string[]) => remoteTargetZfs(task, args) : null
      const where = isLocalTarget ? '' : ` on ${task.target.location!.kind} '${task.target.location!.name ?? ''}'`
      if (runTarget === null) {
        targetDrift = { state: 'unknown', dataset: targetFull, base, message: `Could not check whether target '${targetFull}'${where} was changed since '@${base}': the target is not reachable from this read` }
      }
      else {
        const tag = replicationHoldTag(task.target.location, targetFull)
        const runSource = (args: string[]) => executor.exec(ZFS, args)
        const readHeld = (sourceDs: string, targetDs: string, at: string) => () => readBaseHeld(runSource, runTarget, `${sourceDs}@${at}`, `${targetDs}@${at}`, tag)
        // repl.drift P1: a RECURSIVE task's target is every copy its run
        // receives into or finds up to date — judged by the run's own
        // per-copy judgement over the run's own tree read, so a changed
        // child shows here and alerts at the daily check. Review 2, defect 1
        // (a read that could not see never says clean): a tree that cannot
        // be read or planned leaves the copies UNCHECKED — the task's state
        // is `unknown` with what could not be read, unless the root's own
        // read below finds the root itself `modified`.
        let treeUnchecked: TreeUnchecked | undefined
        if (task.recursive === true) {
          const tree = await readTreeFactsWith({ source: runSource, target: runTarget }, { sourceRoot: sourceFull, targetRoot: targetFull, exclude: task.exclude ?? [], localTarget: isLocalTarget })
          if (!tree.ok) {
            treeUnchecked = { read: readFailureReason(tree.message) }
          }
          else {
            const copies = await judgeTreeTargets({ runTarget, where, readHeld: (ds, tgt, at) => readHeld(ds, tgt, at)() }, tree.facts)
            if (copies.ok)
              targetDrift = worstTargetDrift(copies.drifts)
            else
              treeUnchecked = { refusals: copies.refusals }
          }
          if (tree.ok && targetDrift !== undefined) {
            const first = treeSnapshotsKey(tree.facts.targetSnaps)
            confirmUnchanged = async () => {
              try {
                const again = await runTarget(zfsTreeSnapshotsArgs(targetFull))
                return again.exitCode === 0 && treeSnapshotsKey(parseTreeSnapshots(again.stdout)) === first
              }
              catch {
                return false
              }
            }
          }
        }
        if (targetDrift === undefined) {
          const root = await checkTargetDrift(runTarget, {
            target: targetFull,
            where,
            base,
            targetSnaps: targetOrder,
            readHeld: readHeld(sourceFull, targetFull, base),
          })
          if (treeUnchecked === undefined)
            targetDrift = root
          else if (root.state === 'modified')
            targetDrift = { ...root, message: `${root.message} ${treeUncheckedClause({ target: targetFull, why: treeUnchecked })}` }
          else
            targetDrift = { state: 'unknown', dataset: targetFull, base, message: treeUncheckedSentence({ target: targetFull, where, why: treeUnchecked }) }
          const first = JSON.stringify(targetIds)
          confirmUnchanged = async () => {
            try {
              const again = await readTarget()
              return again !== null && JSON.stringify(again) === first
            }
            catch {
              return false
            }
          }
        }
      }
    }

    if (identity?.ok) {
      // First (newest) source snapshot the target holds as the same snapshot
      // = last successful sync.
      const idx = sourceSnaps.findIndex(s => identity.shared.has(s.snapshotName))
      if (idx !== -1) {
        lastReplicatedSnapshot = sourceSnaps[idx].snapshotName
        lastReplicatedAt = sourceSnaps[idx].created
        snapshotsBehind = idx // source snapshots newer than the last replicated one
      }
      else {
        // Nothing replicated yet: every source snapshot is behind.
        snapshotsBehind = sourceSnaps.length
      }
    }
  }

  return { lastReplicatedSnapshot, lastReplicatedAt, snapshotsBehind, ...(targetDrift ? { targetDrift } : {}), ...(confirmUnchanged ? { confirmUnchanged } : {}) }
}

/**
 * What a status read asks of its store (own.13 2a fold b): the journal read
 * that bounds a task's history. It is the factory object's own member —
 * nowhere else can a journal read come from. The statuses are derived over the
 * list the CALLER read (its one list answer), never a list the store hands back.
 */
interface ReplicationStatusStore {
  readRecentJournal: (executor: CommandExecutor, name: string) => Promise<string>
}

async function deriveTaskStatus(
  store: ReplicationStatusStore,
  executor: CommandExecutor,
  task: ReplicationTask,
  remoteTargetSnapshots?: TargetSnapshotsResolver,
  remoteTargetZfs?: TargetZfsRunner,
  opts: ReplicationStatusOptions = {},
): Promise<ReplicationTaskStatus> {
  const read = await readTaskTarget(executor, task, remoteTargetSnapshots, remoteTargetZfs)
  const { lastReplicatedSnapshot, lastReplicatedAt, snapshotsBehind } = read
  let targetDrift = read.targetDrift

  // taskstatus.1: the shared run-status derivation (unit-run-status.ts) —
  // live service props, else the runner's journal result line, else the
  // timer's last trigger. Replication's row carries the verdict and the next
  // run; its "when" is the ZFS-derived lastReplicatedAt above, not the unit's.
  const isRemote = !!task.target.location && task.target.location.kind !== 'local'
  const fromLastRun = opts.remoteDriftFromLastRun === true && isRemote
  // own.13 2a fold (b): the STORE's journal read is the only one — its bound is
  // asked of the unit file in the store's own directory, so no caller can hand
  // in a second, differently-bounded read.
  const readJournal = readOnce(() => store.readRecentJournal(executor, task.name))
  const run = await deriveUnitRunStatus(executor, {
    serviceUnit: serviceUnitName(task.name),
    timerUnit: timerUnitName(task.name),
    enabled: task.enabled,
    readJournal,
  })
  if (fromLastRun && targetDrift === undefined) {
    const recorded = recordedDrift(await readJournal(), run.lastRunAt)
    if (recorded)
      targetDrift = recorded
  }

  return {
    task,
    lastReplicatedSnapshot,
    lastReplicatedAt,
    snapshotsBehind,
    lastRunResult: toSystemdRunResult(run.lastRunResult),
    nextRunAt: run.nextRunAt,
    ...(run.lastRunNote ? { lastRunNote: run.lastRunNote } : {}),
    // cr3.followup: a `systemctl show` that could not answer is a failed
    // read, never the `unknown` result it derives to.
    ...(run.statusUnreadable ? { statusUnreadable: true as const } : {}),
    ...(targetDrift ? { targetDrift } : {}),
  }
}

/**
 * How a status read reaches a NON-local task's target (the task list route
 * and the dashboard collector share it): the snapshots with their guids over
 * ssh, NEWEST FIRST (`readRemoteSnapshots`: a failed listing is null — unknown, never
 * "nothing replicated"; a target ZFS says does not exist is `[]`), and
 * `zfs <args>` there for the drift read (repl.drift). A location that does
 * not resolve answers null / a failed read.
 */
export function remoteTargetReaders(transport: Transport): { snapshots: TargetSnapshotsResolver, zfs: TargetZfsRunner } {
  const snapshots: TargetSnapshotsResolver = async (task, targetFull) => {
    try {
      const res = await transport.resolveLocation(task.target.location!)
      if (!res.ok)
        return null
      const read = await readRemoteSnapshots(cmd => transport.sshExec(res.resolved, cmd), targetFull)
      if (!read.ok)
        return null
      return read.exists ? read.snapshots : []
    }
    catch {
      return null
    }
  }
  const zfs: TargetZfsRunner = async (task, args) => {
    const res = await transport.resolveLocation(task.target.location!)
    if (!res.ok)
      return { stdout: '', stderr: res.error, exitCode: 1 }
    return transport.sshExec(res.resolved, ['zfs', ...args])
  }
  return { snapshots, zfs }
}

/** Derive statuses for every task in the store (fail-open per task) — the store's `collectStatuses`. */
async function collectTaskStatuses(
  store: ReplicationStatusStore,
  executor: CommandExecutor,
  tasks: ReplicationTask[],
  remoteTargetSnapshots?: TargetSnapshotsResolver,
  remoteTargetZfs?: TargetZfsRunner,
): Promise<ReplicationTaskStatus[]> {
  return Promise.all(tasks.map(t => deriveTaskStatus(store, executor, t, remoteTargetSnapshots, remoteTargetZfs)))
}

/**
 * Dashboard warnings for failed replication tasks (category 'replication'). One
 * per task whose last run failed; the ref is the task name so the UI can
 * deep-link into the Replication view.
 */
export function buildReplicationWarnings(statuses: ReplicationTaskStatus[]): DashboardWarning[] {
  const out: DashboardWarning[] = []
  for (const s of statuses) {
    const drift = s.targetDrift
    // repl.drift: a target changed since its base is said by name, and one
    // that is not read-only gets its own card while its runs still succeed.
    // A state a run recorded (a peer or remote target, which the dashboard
    // never reads) names that run's time (review N5: the record is taken from
    // the newest result line near the last run's end, which two runs a few
    // seconds apart can blur, so the card names the time, never "the last
    // run").
    const runAt = drift?.asOf ? `its run at ${drift.asOf.slice(0, 16).replace('T', ' ')} UTC found ` : ''
    if (drift?.state === 'modified') {
      out.push({
        level: 'warning',
        category: 'replication',
        message: runAt
          ? `Replication task '${s.task.name}': ${runAt}its target '${drift.dataset}' changed since '@${drift.base}'; replication into it stops until those changes are discarded — check the Replication view`
          : `Replication task '${s.task.name}': its target '${drift.dataset}' has been changed since '@${drift.base}'; replication into it stops until those changes are discarded — check the Replication view`,
        ref: s.task.name,
      })
    }
    // Review N5: the failed-run card is left out only when the failed run's
    // own record says it was refused for the changed target (a recorded
    // `modified`); a target read live says nothing about why the last run
    // failed, so both cards stand.
    const failedOnTheChange = drift?.state === 'modified' && drift.asOf !== undefined
    if (s.lastRunResult === 'failure' && !failedOnTheChange) {
      out.push({
        level: 'warning',
        category: 'replication',
        message: `Replication task '${s.task.name}' last run failed — check the Replication view`,
        ref: s.task.name,
      })
    }
    if (drift?.state === 'exposed') {
      out.push({
        level: 'warning',
        category: 'replication',
        message: runAt
          ? `Replication task '${s.task.name}': ${runAt}its target '${drift.dataset}' not read-only, and ${writeOrAtimeRead('stops the next send')} — check the Replication view`
          : `Replication task '${s.task.name}': its target '${drift.dataset}' is not read-only, and ${writeOrAtimeRead('stops the next send')} — check the Replication view`,
        ref: s.task.name,
      })
    }
  }
  return out
}

/** repl.drift: the rows whose target state could not be read (the dashboard reports them incomplete). */
export function driftUnreadTasks(statuses: ReplicationTaskStatus[]): string[] {
  return statuses.filter(s => s.targetDrift?.state === 'unknown').map(s => s.task.name)
}
