import type { FastifyInstance, FastifyReply } from 'fastify'
import type { CommandExecutor } from '../executor/types.js'
import type { JobQueue } from '../jobs/queue.js'
import type { GuardSpec, ObjectView, Refusal } from '../safety/guard.js'
import type { PoolExistence, Transport } from '../services/replication-transport.js'
import type { ReplicationTaskStore } from '../services/replication-units.js'
import type { TaskUnitEntryTask, TaskUnitRead } from '../services/task-units.js'
import { ReplicationTask, ReplicationTaskFields, ReplicationTaskName } from '@anas/shared'
import { currentLane } from '../executor/deadline.js'
import { parseTreeList } from '../parsers/zfs-tree.js'
import { guardCheck, guarded, sendRefusal, taskClaim } from '../safety/guard.js'
import { loadPveFootprint, ownershipRefusal, pveDescendantsUnlistedMessage } from '../services/pve-footprint.js'
import { syncDriftCheckUnits } from '../services/replication-check-units.js'
import { guardReplicationTarget, memoisePoolExists, readLocalPoolExistence } from '../services/replication-target.js'
import { ownedMessage } from '../services/replication-tree-gate.js'
import { treePlacementRefusals, treeTargetName, treeTargetNameRefusals } from '../services/replication-tree.js'
import {
  remoteTargetReaders,
  resolveTaskDatasets,
  serviceUnitName,
} from '../services/replication-units.js'
import { activeRunDeleteRefusal, runStateUnreadableRefusal, taskEntryOrThrow, TaskUnitUnreadableError, unreadableUnitRows, validateSchedule } from '../services/task-units.js'
import { isRunActive, showUnitPropsStrict } from '../services/unit-run-status.js'
import { isAtOrUnder, sweepSet, zfsTreeListArgs } from '../services/zfs-snapshot.js'
import { requireIdentity } from './identity.js'

const ZFS = '/usr/sbin/zfs'

/**
 * A `zfs list -H` tree listing as names, or null when a line is one `zfs -H`
 * would not print (parsers/zfs-tree.ts). The caller has already judged the
 * EXIT CODE; a listing that does not parse is a read that did not answer, and
 * never "nothing there".
 */
function parseTreeOrNull(stdout: string): string[] | null {
  try {
    return parseTreeList(stdout)
  }
  catch {
    return null
  }
}

/**
 * Recurring replication TASKS (Epic 5.5.3). The store IS the systemd units
 * (see services/replication-units.ts) — these routes generate/parse/rewrite
 * them; there is no second config source.
 *
 *   GET    /v1/replication/tasks          → derived statuses (ZFS + systemd)
 *   POST   /v1/replication/tasks          → create (write units, enable timer)
 *   PUT    /v1/replication/tasks/:name    → update/rewrite (incl. toggle enabled)
 *   DELETE /v1/replication/tasks/:name    → remove units (NEVER touches data)
 *   POST   /v1/replication/tasks/:name/run→ fire the real unit (systemctl start)
 *
 * These are CONFIG mutations (surgical unit-file writes), not storage mutations.
 * They are identity-gated and journald-audited exactly like the share routes:
 * each write runs through the job queue as a quick job (202 → { job }); the
 * run trigger answers its job reference the same way (cr.64b2-ii — it used to
 * answer { started: true } with nothing to poll). Reads are plain (no job, no
 * identity), and every guard reuses the stage-1 reasoning.
 */
export interface ReplicationTaskRouteOptions {
  executor: CommandExecutor
  jobQueue: JobQueue
  /** The replication task store, built once on the systemd unit directory (own.13); its `unitDir` is the directory the daily check's pair lives in. */
  store: ReplicationTaskStore
  /**
   * Stage-3 SSH transport. It lets task STATUS read a non-local target's
   * snapshots (so lag/last-replicated are real for remote tasks) AND it is how
   * a task's target is validated where it actually lives — a peer's pool is not
   * in this node's `zpool list` (issue #46). Required: without it a non-local
   * task could only be judged against the wrong machine.
   */
  transport: Transport
}

export async function replicationTaskRoutes(
  server: FastifyInstance,
  opts: ReplicationTaskRouteOptions,
) {
  const { executor, jobQueue, store, transport } = opts

  /**
   * Resolve a NON-local task target's snapshots (names and guids, cr5.rg) over the SSH transport.
   * Any transport/resolution failure → null (unknown), never a false
   * "everything is behind". cr3: so is a listing that FAILED — before, the
   * ssh listing answered `[]` on any failure (`remoteSnapshotNames`), and the
   * comment here was not true of it; a target ZFS says does not exist is an
   * empty list (nothing replicated yet, the truth). repl.drift: they come
   * newest first, and the drift read runs `zfs` over the same ssh argv
   * (`remoteTargetReaders`, shared with the dashboard collector).
   */
  const remoteReaders = remoteTargetReaders(transport)

  /**
   * repl.drift, ruling 3: the node-wide daily target check comes with the
   * first task and goes with the last. Its failure never fails the task's own
   * change: the job's result says what happened to it.
   */
  async function syncDailyCheck(): Promise<{ dailyCheck?: string, dailyCheckWarning?: string }> {
    try {
      const r = await syncDriftCheckUnits(executor, store)
      return r === 'unchanged' ? {} : { dailyCheck: r }
    }
    catch (err) {
      return { dailyCheckWarning: `The daily replication target check timer could not be updated: ${err instanceof Error ? err.message : String(err)}` }
    }
  }

  /**
   * Does the named pool exist on THIS node — three-valued (cr3): a failing
   * `zpool list` is "could not list the pools on this node: <line>", never
   * "does not exist" (the remote probe's shape since repl.r2). Before, both
   * probes here read a failed listing as "no pools".
   */
  const localPoolExists = (poolName: string): Promise<PoolExistence> => readLocalPoolExistence(executor, poolName)

  /**
   * Story pvepool.1: the ONE footprint service answers "does PVE own this
   * dataset?" for the target guard — the target DATASET is judged, not the
   * pool (the old pool-level `isPveManagedPool` probe is gone).
   */
  const pveFootprint = () => loadPveFootprint(executor)

  /**
   * The create/update guards: the schedule must be valid systemd calendar
   * syntax, the SOURCE pool must exist HERE, and the target must pass the
   * location-aware target guards. Sends the appropriate 4xx and returns false on
   * the first failure.
   *
   * ⚠ The target guards are NOT re-derived here (issue #46). They used to be a
   * stage-1 copy that asked `zpool list` — this node's pools — about EVERY
   * target, so a task replicating to a peer or a registered remote was rejected
   * with "Target pool 'x' does not exist" whenever that pool's name did not also
   * exist locally, and could be rejected as PVE-managed or as replicating "onto
   * itself" on the strength of a same-named LOCAL dataset. One-shot replicate
   * and recurring task now call the SAME guard, which resolves the location
   * first and asks the machine the target actually lives on.
   */
  async function guardTask(task: ReplicationTask, reply: FastifyReply, priorExclude: string[] = []): Promise<boolean> {
    const schedule = await validateSchedule(executor, task.schedule)
    if (!schedule.ok) {
      reply.code(400)
      reply.send({ error: { code: 'VALIDATION_ERROR', message: `Invalid schedule '${task.schedule}': ${schedule.error}` } })
      return false
    }
    // The SOURCE is always local (a task reads from this node and sends outward),
    // so `zpool list` is authoritative for it. It was never checked: a task could
    // be written pointing at a pool that does not exist, and only fail at 03:00
    // in a timer run.
    const sourcePool = await localPoolExists(task.source.pool)
    if (!sourcePool.ok) {
      reply.code(400)
      reply.send({ error: { code: 'VALIDATION_ERROR', message: `Could not list the pools on this node: ${sourcePool.error}` } })
      return false
    }
    if (!sourcePool.exists) {
      reply.code(400)
      reply.send({ error: { code: 'VALIDATION_ERROR', message: `Source pool '${task.source.pool}' does not exist` } })
      return false
    }
    const { sourceFull, targetFull } = resolveTaskDatasets(task)
    const guard = await guardReplicationTarget(
      { transport, poolExists: localPoolExists, pveFootprint },
      { target: task.target, sourceFull, targetFull },
    )
    if (!guard.ok) {
      reply.code(400)
      reply.send({ error: { code: 'VALIDATION_ERROR', message: guard.message } })
      return false
    }
    // rrep.2 (R10, R5a–c at the task's door): a RECURSIVE task asks the
    // tree's questions too. A task without `recursive` answers exactly what it
    // answered before and issues exactly the commands it issued (R0).
    if (task.recursive === true)
      return guardRecursiveTask(task, sourceFull, targetFull, guard.placement, priorExclude, reply)
    return true
  }

  /**
   * The create/update gates a RECURSIVE task must pass, in order, first
   * failure answering (rrep.2, R10/R5a–c). They are the DIALOG's fast
   * feedback, not the gate: the run re-reads and re-asks everything on every
   * fire (services/replication-tree-gate.ts, ruling (j)). Deliberately NOT
   * asked here — a task may be created before its source has a recursive
   * snapshot: snapshots (R4), keys (R5f), `written` (R5g) and divergence
   * (R5e).
   *
   *   1. the source DATASET exists (the pool check above only proves the pool);
   *   2. every exclude exists in the source tree, unless the STORED task
   *      already carried it (the schedule's rule: a child destroyed after the
   *      task was saved must not turn an unrelated edit into a 400);
   *   3. R5a — no swept dataset (the source itself included) is PVE-owned, on
   *      a footprint loaded fresh for this request;
   *   4. R5b (names) and R5c (placement), through the planner's own two rules;
   *   5. R5b's local half — every swept dataset's target name passes the ONE
   *      target guard (the root pair was judged above).
   *
   * `priorExclude` is the stored list on a PUT and empty at create.
   */
  async function guardRecursiveTask(
    task: ReplicationTask,
    sourceFull: string,
    targetFull: string,
    placement: { isRemote: boolean },
    priorExclude: string[],
    reply: FastifyReply,
  ): Promise<boolean> {
    const refuse = (message: string): false => {
      reply.code(400)
      reply.send({ error: { code: 'VALIDATION_ERROR', message } })
      return false
    }

    const sourceTree = await readRecursiveSourceTree(task.source.pool, sourceFull, reply)
    if (sourceTree === null)
      return false

    const exclude = task.exclude ?? []
    for (const name of exclude) {
      if (!priorExclude.includes(name) && !sourceTree.includes(name))
        return refuse(`Exclude '${name}' does not exist under '${sourceFull}'`)
    }

    const sweep = sweepSet({ target: { kind: 'zfs', dataset: sourceFull }, recursive: true, exclude }, sourceTree)

    // R5a, on a footprint loaded fresh for THIS request (never a cached one:
    // the ownership verdict is the config's of this moment). The root itself
    // is judged beside the sweep — `ownedDescendant` walks strict descendants.
    const pve = await pveFootprint()
    const rootOwned = pve.ownershipOf(sourceFull)
    if (rootOwned) {
      reply.send(sendRefusal(reply, ownershipRefusal(rootOwned, ownedMessage(sourceFull, { name: sourceFull, ownership: rootOwned }))))
      return false
    }
    const ownedHit = pve.ownedDescendant(sweep, sourceFull)
    if (ownedHit) {
      reply.send(sendRefusal(reply, ownershipRefusal(ownedHit.ownership, ownedMessage(sourceFull, ownedHit))))
      return false
    }

    // R5b names + R5c placement: the planner's own two rules, so the task's
    // door and the run's door can never drift apart. First refusal answers.
    const localTarget = !placement.isRemote
    const ruleRefusals = [
      ...treeTargetNameRefusals(sourceFull, targetFull, sweep),
      // Only a LIVE exclude excuses a local target inside the source tree —
      // the run's rule (replication-tree-gate.ts). A stored entry that is
      // gone excludes nothing, and a task saved on its strength would be
      // refused by every run (review of the rrep.2 fold).
      ...treePlacementRefusals({ sourceRoot: sourceFull, targetRoot: targetFull, exclude: exclude.filter(name => sourceTree.includes(name)), localTarget }),
    ]
    if (ruleRefusals.length > 0)
      return refuse(ruleRefusals[0])

    // R5b's LOCAL half: every swept dataset's TARGET name passes the same
    // guard the root pair did (the root pair itself is skipped — already
    // judged above). A remote target skips this: its storage.cfg is neither
    // readable nor ours. The fresh footprint is handed to the guard, so this
    // pass adds no second load, and (fold P2) the target pool's existence is
    // asked once for the pass, not once per swept dataset.
    if (localTarget) {
      const guardDeps = memoisePoolExists({ transport, poolExists: localPoolExists, pveFootprint, pveFootprintPreloaded: pve })
      for (const dataset of sweep) {
        if (dataset === sourceFull)
          continue
        const guard = await guardReplicationTarget(guardDeps, {
          target: task.target,
          sourceFull: dataset,
          targetFull: treeTargetName(sourceFull, targetFull, dataset),
        })
        if (!guard.ok)
          return refuse(guard.message)
      }
    }
    return true
  }

  /**
   * The source DATASET's tree, or a refusal (rrep.2 gate 1). A read that did
   * not answer — a non-zero exit, a line the parser refuses, a listing that
   * does not start with the dataset (a `-r` listing starts at its operand) —
   * is never taken as "absent". Which refusal it is comes from the POOL's own
   * listing, never from stderr text: an unreadable pool listing means the read
   * failed (`pveDescendantsUnlistedMessage`); a readable one that lacks the
   * dataset's row means the dataset does not exist. The pool listing then
   * carries the tree, filtered to the source.
   */
  async function readRecursiveSourceTree(pool: string, sourceFull: string, reply: FastifyReply): Promise<string[] | null> {
    const refuse = (message: string): null => {
      reply.code(400)
      reply.send({ error: { code: 'VALIDATION_ERROR', message } })
      return null
    }
    const unlisted = (): null => refuse(pveDescendantsUnlistedMessage('replication task', sourceFull))

    const read = await executor.exec(ZFS, zfsTreeListArgs(sourceFull)).catch(() => null)
    if (read !== null && read.exitCode === 0) {
      const rows = parseTreeOrNull(read.stdout)
      if (rows !== null && rows[0] === sourceFull)
        return rows
    }

    const poolRead = await executor.exec(ZFS, zfsTreeListArgs(pool)).catch(() => null)
    if (poolRead === null || poolRead.exitCode !== 0)
      return unlisted()
    const rows = parseTreeOrNull(poolRead.stdout)
    // The listing must be the pool's own (its first row is the pool): an
    // exit 0 that does not start with the pool did not answer the question.
    if (rows === null || rows[0] !== pool)
      return unlisted()
    if (!rows.includes(sourceFull))
      return refuse(`Source dataset '${sourceFull}' does not exist`)
    return rows.filter(name => isAtOrUnder(name, sourceFull))
  }

  /**
   * A task's DATA IDENTITY: what it reads and where it writes. Rendered as one
   * comparable string so an edit can be checked against the stored task without
   * caring about key order or an absent-vs-'local' location.
   *
   * rrep.2 (R10): whether the task takes the whole TREE is part of that
   * identity — a single-dataset send and a recursive send of the same root
   * write a different set of datasets — so toggling `recursive` needs
   * `?retarget=true` like a moved source or target. The exclude LIST is not:
   * which children a run skips is policy, and an edit may change it freely.
   */
  function endpoints(task: ReplicationTask): { source: string, target: string, recursive: boolean } {
    const loc = task.target.location
    const where = loc && loc.kind !== 'local' ? `${loc.kind}:${loc.name ?? ''}` : 'local'
    const sourceRel = task.source.dataset || ''
    // An absent and an empty target dataset are the SAME instruction ("the
    // source's own relative path"), so they must compare equal — a round-trip
    // through a client that drops the empty string is not a move.
    const targetRel = task.target.dataset || sourceRel
    return {
      source: sourceRel ? `${task.source.pool}/${sourceRel}` : task.source.pool,
      target: `${where}:${task.target.pool}${targetRel ? `/${targetRel}` : ''}`,
      recursive: task.recursive === true,
    }
  }

  /**
   * The guard specs of the replication-task verbs (story cr.41, WAVE3-DESIGN
   * §3.3 Unit-store row + the operator's Q1 ruling). One spec per verb, both
   * doors; locks are `task:replication:<name>` — exclusive for create, update
   * and delete, shared for a run trigger (§4.2).
   */
  const replicationTaskView = (name: string): ObjectView<TaskUnitEntryTask<ReplicationTask>> => ({
    what: `Replication task '${name}'`,
    // own.13 2a (C4): an edit is bound to the parsed task. A unit that is THERE
    // and cannot be read, does not parse, or names another task throws
    // TaskUnitUnreadableError, which the server answers 503 naming the file
    // (services/task-units.ts) — the same answer backup's update door gives,
    // never the 404 "not found" a failed read would fake.
    read: async () => taskEntryOrThrow(await store.entry(name), r => store.says.unreadableMessage(name, r)),
    id: async o => ({ task: o.task.name }),
    notFound: () => ({ status: 404, code: 'NOT_FOUND', message: `Replication task '${name}' not found` }),
    unbound: () => `Could not read replication task '${name}' — refusing`,
  })

  /**
   * The Q1 active-run gate. A replication run's only durable "active" signal is
   * the unit systemd reports in a still-running state — the trigger job
   * (`replication.task.run`) is a fire-and-return, and the send itself is a
   * `zfs.replicate` job that carries no task name. The unit check covers both
   * (the runner keeps the unit active while it polls the send). cr.41b: the
   * read FAILS CLOSED — a `systemctl show` that cannot answer refuses (a
   * `zfs.replicate` send can run for hours and shows only as the unit), because
   * an unreadable run state is not evidence the run is over.
   */
  async function replicationTaskActiveRunRefusal(name: string, selfJobId?: string): Promise<Refusal | null> {
    // `selfJobId` (cr.64b2-ii): the RUN door's own job re-runs this gate, and
    // the operation it asks about is the one it IS. Only a job submitted
    // BEFORE it counts (ahr-mutate's cr.38 idiom) — one that counted itself
    // would refuse every run. At the route there is no own job yet.
    const runJob = jobQueue.findActive('replication.task.run', name, 'task', undefined, selfJobId ? { before: selfJobId } : {})
    if (runJob)
      return activeRunDeleteRefusal(`Replication task '${name}'`, { job: runJob })
    try {
      const props = await showUnitPropsStrict(executor, serviceUnitName(name), 'ActiveState')
      if (isRunActive(props))
        return activeRunDeleteRefusal(`Replication task '${name}'`, { unit: { service: serviceUnitName(name), since: null } })
      return null
    }
    catch {
      return runStateUnreadableRefusal(`Replication task '${name}'`)
    }
  }

  function replicationTaskCreateSpec(name: string): GuardSpec<{ existing: TaskUnitRead<ReplicationTask> }> {
    return {
      operation: 'replication.task.create',
      object: {
        what: `Replication task '${name}'`,
        // own.13 2a (C1): the read is three-valued — a unit file that is THERE
        // and could not be read, does not parse, or names another task refuses
        // the create (409, naming the file) instead of passing as absent and
        // being overwritten. The way out is the delete door, which reads the
        // raw text and works.
        read: async () => ({ existing: await store.get(name) }),
        id: async () => ({ task: name }),
        unbound: () => `Could not read replication tasks — refusing`,
      },
      gates: [async (o) => {
        if (o.existing.state === 'unreadable')
          return store.says.unreadableRefusal(name, o.existing)
        return o.existing.state === 'task'
          ? { status: 409, code: 'CONFLICT', message: `Replication task '${name}' already exists` }
          : null
      }],
      locks: async () => [taskClaim('replication', name, 'exclusive')],
    }
  }

  function replicationTaskUpdateSpec(name: string): GuardSpec<TaskUnitEntryTask<ReplicationTask>> {
    return {
      operation: 'replication.task.update',
      object: { ...replicationTaskView(name), revision: async o => o.revision },
      gates: [],
      locks: async () => [taskClaim('replication', name, 'exclusive')],
    }
  }

  /**
   * The unit AS STORED — the stores' own existence (a `.service` on disk),
   * never the parsed task. A unit whose X-ANAS-Task no longer parses (a hand
   * edit; a task an older ANAS wrote) is skipped by the list AND by a
   * parsed-object read, which would answer 404 on exactly the unit the
   * operator needs to remove — this read makes it deletable (cr.41b). The
   * UPDATE spec above stays bound to the parsed object: an edit cannot be
   * bound to bytes that do not parse, and own.13 2a (C4) answers that 503
   * naming the file — never a 404 saying it is not there. The DELETE and RUN
   * doors ride this one view (cr.64b2-ii: the run is a mutation of the task
   * like the delete is, judged against the same fact — the unit on disk — so a
   * task removed while the run waited is refused).
   */
  const replicationTaskStoreView = (name: string): ObjectView<{ unit: string, timer: string }> => ({
    what: `Replication task '${name}'`,
    read: () => store.entry(name).then(e => e.state === 'present' ? e : null),
    id: async () => ({ task: name }),
    notFound: () => ({ status: 404, code: 'NOT_FOUND', message: `Replication task '${name}' not found` }),
    unbound: () => `Could not read replication task '${name}' — refusing`,
  })

  function replicationTaskDeleteSpec(name: string): GuardSpec<{ unit: string, timer: string }> {
    return {
      operation: 'replication.task.remove',
      object: replicationTaskStoreView(name),
      gates: [async () => replicationTaskActiveRunRefusal(name)],
      locks: async () => [taskClaim('replication', name, 'exclusive')],
    }
  }

  /**
   * The run trigger's spec (cr.64b2-ii): the delete door's object and gates,
   * with the SHARED task claim §4.2 gives the direct run — the trigger and a
   * queued delete serialise, and the job re-gates at its turn, so a task
   * deleted (or a run started) between the route and the job is seen.
   */
  function replicationTaskRunSpec(name: string): GuardSpec<{ unit: string, timer: string }> {
    return {
      operation: 'replication.task.run',
      object: replicationTaskStoreView(name),
      gates: [async () => replicationTaskActiveRunRefusal(name, currentLane().jobId)],
      locks: async () => [taskClaim('replication', name, 'shared')],
    }
  }

  // --- GET /replication/tasks — derived statuses (read-only) ----------------
  server.get('/replication/tasks', async () => {
    // own.13 change 5: the grid keeps listing the tasks it can read, and the
    // reply names the units the store could not use, as the backup grid's does.
    // own.13 fold: the store is read ONCE; the statuses derive from its `items`,
    // the unreadable note from its `unreadable`, and its skip line is written
    // once here. A directory that could not be listed is a 503 with the list's
    // sentence — a read that could not see never says "there are none".
    const list = await store.list()
    if (list.code === 'unlistable')
      throw new TaskUnitUnreadableError(list.reason)
    store.warnSkippedUnits(list.unreadable)
    const data = await store.collectStatuses(executor, list.items, remoteReaders.snapshots, remoteReaders.zfs)
    return { data, ...(list.unreadable.length ? { unreadableTasks: unreadableUnitRows(list.unreadable) } : {}) }
  })

  // --- POST /replication/tasks — create -------------------------------------
  server.post('/replication/tasks', async (request, reply) => {
    const bodyParsed = ReplicationTask.safeParse(request.body ?? {})
    if (!bodyParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid replication task: ${bodyParsed.error.issues[0]?.message}` } }
    }
    const task = bodyParsed.data

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // Story cr.41: the create's existence gate runs here AND again in the job
    // under the `task:replication:<name>` name key — two creates of one name
    // cannot both pass a check made before either wrote.
    const spec = replicationTaskCreateSpec(task.name)
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    if (!(await guardTask(task, reply)))
      return reply

    const job = jobQueue.submit(
      'replication.task.create',
      { ...identity, params: { task: task.name } },
      guarded(spec, pre, async () => {
        await store.put(executor, task)
        return { created: task.name, ...(await syncDailyCheck()) }
      }),
      { locks: pre.locks },
    )
    reply.code(202)
    return { job }
  })

  // --- PUT /replication/tasks/:name — update / rewrite ----------------------
  // A PUT that MOVES the task's source or target must say so: `?retarget=true`.
  // Editing a schedule or a notify mode is routine; changing where the data
  // comes from or goes is a different operation wearing the same clothes, and an
  // edit dialog that silently substitutes a value it could not find in a
  // freshly-loaded inventory would otherwise rewrite the destination without
  // anyone deciding to. The flag is the CLIENT DECLARING INTENT, and it is
  // opt-in so that a client which knows nothing about it cannot retarget at all.
  server.put<{ Params: { name: string }, Querystring: { retarget?: string } }>('/replication/tasks/:name', async (request, reply) => {
    const nameParsed = ReplicationTaskName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid task name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const name = nameParsed.data

    // rrep.2 fold D1: the body's FIELD SHAPES only. The cross-field rules
    // (R3's pairing, R10's "exclude requires recursive" and the exclude shape)
    // judge the MERGED task below, once — a body that omits `recursive` is
    // not a non-recursive body, it is "keep the stored value".
    const bodyParsed = ReplicationTaskFields.safeParse(request.body ?? {})
    if (!bodyParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid replication task: ${bodyParsed.error.issues[0]?.message}` } }
    }
    const task = bodyParsed.data
    // The URL is the identity; a body renaming the task is rejected (rename =
    // delete + create, not an in-place edit).
    if (task.name !== name) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Task name in body ('${task.name}') does not match URL ('${name}')` } }
    }

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // Story cr.41: the update is BOUND to the stored task's revision (the
    // actual service unit bytes' sha256) — an edit whose unit changed meanwhile
    // refuses STATE_CHANGED, and one whose task was deleted refuses not-found,
    // so an update can never resurrect a deleted replication task.
    const spec = replicationTaskUpdateSpec(name)
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)
    const stored = pre.object.task

    // rrep.2 R10: a PUT that OMITS `recursive` keeps the stored value, and one
    // that omits `exclude` keeps the stored list while the result is recursive.
    // A PRESENT key stands — `false` and `[]` included. The schedule dialog's
    // contract, stated for the same reason (routes/schedules.ts): an older
    // client rebuilds the body without a key it does not know, and a full
    // replace would silently strip it.
    //
    // WHERE the merge happens (fold D1): the body was parsed above for field
    // SHAPES only; the stored values fill the OMITTED keys here; the merged
    // task is then parsed ONCE by the strict schema, before the retarget
    // guard, which must compare the task that would actually be written. So
    // the merge can never produce a task the create door would have refused,
    // a body sending only `exclude` keeps the stored recursion, and the
    // version-skew case answers with R3's own sentence instead of a silently
    // flipped field — an older client that knows nothing of `recursive`
    // sends `snapshotFirst: true`, which merged with a stored recursive task
    // is exactly R3's forbidden pair (R12). (cr3: one that OMITS it keeps the
    // stored `false` below, and the stored recursion with it.)
    //
    // cr3 (the EPICS candidate "a PUT that omits snapshotFirst, enabled or
    // notify resets them to the defaults"): the same rule for the three
    // DEFAULTED fields. The shape parse above fills an omitted one with its
    // schema default (true / true / on-failure), so a body that omits
    // `enabled` re-enabled a disabled task and one that omits `snapshotFirst`
    // turned it back on; an omitted key now keeps the STORED value. These
    // three take no `null` (the schema has no "cleared" value for them): a
    // client that wants the default sends it.
    const rawBody = request.body as Record<string, unknown> | null | undefined
    const sent = (key: 'recursive' | 'exclude' | 'snapshotFirst' | 'enabled' | 'notify'): boolean => rawBody !== null && typeof rawBody === 'object' && Object.hasOwn(rawBody, key)
    const recursive = sent('recursive') ? task.recursive === true : stored.recursive === true
    const exclude = sent('exclude') ? task.exclude : recursive ? stored.exclude : undefined
    const mergedParse = ReplicationTask.safeParse({
      ...task,
      ...(sent('snapshotFirst') ? {} : { snapshotFirst: stored.snapshotFirst }),
      ...(sent('enabled') ? {} : { enabled: stored.enabled }),
      ...(sent('notify') ? {} : { notify: stored.notify }),
      ...(sent('recursive') || stored.recursive === undefined ? {} : { recursive: stored.recursive }),
      ...(exclude === undefined ? {} : { exclude }),
    })
    if (!mergedParse.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid replication task: ${mergedParse.error.issues[0]?.message}` } }
    }
    const merged = mergedParse.data

    // Retarget guard: compare against the STORED task, not against what the
    // client believes it loaded (cr.41: an unparseable unit now reads not-found
    // — an edit cannot be bound to bytes the guard could not read).
    if (request.query.retarget !== 'true') {
      const was = endpoints(stored)
      const now = endpoints(merged)
      const moved = [
        ...(was.source !== now.source ? [`source ${was.source} → ${now.source}`] : []),
        ...(was.target !== now.target ? [`target ${was.target} → ${now.target}`] : []),
        ...(was.recursive !== now.recursive ? [`recursive ${was.recursive ? 'on' : 'off'} → ${now.recursive ? 'on' : 'off'}`] : []),
      ]
      if (moved.length) {
        reply.code(400)
        return {
          error: {
            code: 'VALIDATION_ERROR',
            message: `This edit would move replication task '${name}' (${moved.join('; ')}). `
              + 'Retargeting changes where data is read from and written to — resend with ?retarget=true to confirm it is intended.',
          },
        }
      }
    }

    if (!(await guardTask(merged, reply, stored.exclude)))
      return reply

    const job = jobQueue.submit(
      'replication.task.update',
      { ...identity, params: { task: name } },
      guarded(spec, pre, async () => {
        // Rewrite both units and re-sync the timer to `enabled` (toggle support).
        await store.put(executor, merged)
        return { updated: name, ...(await syncDailyCheck()) }
      }),
      { locks: pre.locks },
    )
    reply.code(202)
    return { job }
  })

  // --- DELETE /replication/tasks/:name — remove the units -------------------
  // Removes the service + timer only. It DOES NOT touch replicated data,
  // snapshots, or the `anas-repl` holds — deleting a schedule is not deleting a
  // backup. The target dataset and its snapshots remain exactly as they are.
  server.delete<{ Params: { name: string } }>('/replication/tasks/:name', async (request, reply) => {
    const nameParsed = ReplicationTaskName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid task name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const name = nameParsed.data

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // Q1 (cr.41): a delete during an ACTIVE run refuses at the route AND again
    // in the job — a run that started while the delete waited is seen and
    // refused, not removed under. The sentence names the run and how to cancel.
    const spec = replicationTaskDeleteSpec(name)
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    const job = jobQueue.submit(
      'replication.task.remove',
      { ...identity, params: { task: name } },
      guarded(spec, pre, async () => {
        await store.remove(executor, name)
        return { removed: name, ...(await syncDailyCheck()) }
      }),
      { locks: pre.locks },
    )
    reply.code(202)
    return { job }
  })

  // --- POST /replication/tasks/:name/run — fire the real unit now -----------
  // Triggers the actual systemd service so systemd records this run (and the
  // job history / lag update flow from the same units the timer uses).
  server.post<{ Params: { name: string } }>('/replication/tasks/:name/run', async (request, reply) => {
    const nameParsed = ReplicationTaskName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid task name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const name = nameParsed.data

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // own.13 2a (C4): Run-Now reads the task as the edit door does. A unit
    // that is present and cannot be read, does not parse or names another
    // task answers the edit door's 503 naming the file (TaskUnitUnreadableError);
    // absent falls through to the guard, which answers the delete door's 404.
    // Replication's LENIENT parse keeps a task whose record is `invalid`
    // runnable — that record is a task, and it fires on its timer today.
    const read = await store.get(name)
    if (read.state === 'unreadable')
      throw new TaskUnitUnreadableError(store.says.unreadableMessage(name, read))

    // Fire-and-return: `--no-block` starts the oneshot without waiting for it to
    // finish, so the trigger is instant and systemd owns the run. cr.41: the
    // trigger holds the task's key briefly (shared), so a delete queued between
    // the trigger and the run it starts serialises. cr.64b2-ii (L22): the door
    // rides the delete door's spec — the unit as stored, the active-run gate,
    // re-gated in the job — and answers its job reference like every other 202
    // here, so the operator has the job to poll and the run is audited through
    // it. Before, a task deleted between this route and the trigger simply
    // started, and `{ started: true }` named nothing.
    const spec = replicationTaskRunSpec(name)
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    const job = jobQueue.submit(
      'replication.task.run',
      { ...identity, params: { task: name } },
      guarded(spec, pre, async () => {
        await store.startService(executor, name)
        return { started: name }
      }),
      { locks: pre.locks },
    )
    reply.code(202)
    return { job }
  })
}
