import type { AhrExpansionIntent, AhrPool, AhrPoolCapacity, AhrReplacePair, JobRef } from '@anas/shared'
import type { CommandExecutor } from '../executor/types.js'
import type { JobQueue } from '../jobs/queue.js'
import type { Gate, GuardPass, GuardSpec } from '../safety/guard.js'
import type { ExpansionHooks } from './ahr-expand-exec.js'
import type { AhrExpansionPlan, AhrLayoutDisk, AhrReplacement } from './ahr-layout.js'
import type { DiskIdentityCache } from './disk-identity-cache.js'
import { isComposableDisk } from '@anas/shared'
import { collectDisks } from '../routes/disks.js'
import { guarded } from '../safety/guard.js'
import { inventoryUnreadableMessage, isDiskStatusUnknown } from './ahr-disk-recheck.js'
import { executeExpansion, executeReplace, expansionHotSpares, haltWithFailure, owedLvmSteps, projectExistingBands, pvCatchUpSteps, readDiskTree, readPoolBandPvs, syncCompletionSteps, syncingAhrBands } from './ahr-expand-exec.js'
import { matchPartitionLabel } from './ahr-geometry.js'
import { ahrGuard, bandLostRefusal, expansionMembershipRefusal, expansionStateRefusal, poolArrayUuids, replaceShortBandRefusal } from './ahr-guard.js'
import { classifyPartition, readAhrPoolIdentity } from './ahr-identity.js'
import { AhrIntentConflictError, readIntent, writeIntent } from './ahr-intent.js'
import { AhrPlanError, existingLayoutUsableBytes, planExpansion } from './ahr-layout.js'
import { spareCoverageWarnings } from './ahr-spare.js'
import { kernelInfo } from './kernel-version.js'

/**
 * The shared AHR expansion resume core (Epic 11.6, docs/AHR-DESIGN.md §5.3,
 * GT-8). ONE implementation of the §5.3 recompute-and-continue sequence —
 *
 *   resolveApproved → computePlan → writeIntent(halted→running) → submit job
 *
 * — reused by BOTH the operator verb (POST /ahr/:name/expand/resume in
 * routes/ahr-expand.ts) and the daemon-start boot-time re-attach
 * (services/ahr-boot-scan.ts). Extracting it is deliberate: the two callers
 * MUST behave identically (single source of truth), so the boot path can never
 * drift from the route path's fail-closed prechecks.
 *
 * Fail-closed is the contract: a missing approved disk (§5.3 — a missing disk
 * is NEVER treated as intent) or a planner refusal returns `{ ok: false }` with
 * a reason, and NO mutation is submitted. The caller maps the reason to its own
 * surface (HTTP status for the route; halt + PVE warning for the boot scan).
 */

/** Projected before → after capacity plus the recomputed §2.3 plan. */
export interface PlanBundle {
  plan: AhrExpansionPlan
  before: AhrPoolCapacity
  after: AhrPoolCapacity
  /**
   * Band math of the CURRENT layout — the `before` side of the ahrexpand.1
   * gain guard. `before.usableBytes` above is the LIVE volume, which is what
   * the wizard shows; it is NOT what a plan is measured against (§5.2).
   */
  beforeUsableBytes: number
  /** Disk ids this plan brings INTO the pool (additions + the replacement). */
  introducedDiskIds: string[]
  /**
   * The same disks with the size the plan read for each (cr3, AHR-panel L7):
   * the confirm names every disk whose contents the expansion overwrites.
   */
  introducedDisks: { id: string, usableBytes: number }[]
}

/**
 * Why a disk that is NOT available may still be driven by a resume, or the
 * problem when it may not (story ident.3 (d), identity audit #6).
 *
 * A resume legitimately meets a disk that is no longer `available`: the
 * expansion it continues may already have partitioned it (`<pool>-d<n>-b<band>`
 * slices) or added a slice to a band. What it must never meet is a disk that
 * became something else while the expansion sat halted — a Ceph OSD, a ZFS
 * vdev, another pool's member — because the next pass writes a GPT over it. So
 * the disk passes only when it carries at least one partition, every partition
 * carries THIS pool's member label, and every md superblock inside them is one
 * of the pool's own arrays (or there is none yet).
 */
async function halfJoinedProblem(executor: CommandExecutor, pool: AhrPool, id: string, status: string, mdadmConfPath?: string): Promise<string | null> {
  const refused = `disk '${id}' is no longer available (status: ${status}) and does not carry only this expansion's own '${pool.name}' slices — it may have been reused while the expansion was halted`
  const tree = await readDiskTree(executor, `/dev/disk/by-id/${id}`)
  if (!tree || tree.parts.length === 0)
    return refused
  if (tree.parts.some(p => p.partlabel === null || matchPartitionLabel(pool.name, p.partlabel) === null || p.number === null))
    return refused
  const identity = await readAhrPoolIdentity(executor, pool.name, { ...(mdadmConfPath !== undefined ? { mdadmConfPath } : {}) })
  for (const part of tree.parts) {
    if (await classifyPartition(executor, identity, `/dev/disk/by-id/${id}-part${part.number}`) === 'foreign')
      return refused
  }
  return null
}

/**
 * Assemble the approved disk set with sizes: current members resolve from the
 * pool itself; disks NEW to the pool resolve from the live inventory.
 * `requireAvailable` enforces the GT-12 safety exclusions for disks being
 * brought in fresh; resume relaxes it ONLY for a disk the expansion itself
 * half-joined — see {@link halfJoinedProblem} (story ident.3 (d)).
 */
export async function resolveApproved(
  executor: CommandExecutor,
  diskCache: DiskIdentityCache,
  pool: AhrPool,
  approvedIds: string[],
  requireAvailable: boolean,
  mdadmConfPath?: string,
): Promise<{ approved: AhrLayoutDisk[], problems: string[], unreadable: string[] }> {
  const approved: AhrLayoutDisk[] = []
  const problems: string[] = []
  // cr3: disks whose inventory row could not be read — named in `problems`
  // too (the resume paths report those), and returned for the route's 409.
  const unreadable: string[] = []
  const needInventory = approvedIds.some(id => !pool.disks.some(d => d.id === id))
  const inventory = needInventory ? await collectDisks(executor, diskCache, {}, mdadmConfPath) : []
  for (const id of approvedIds) {
    // The inventory is the only source of logical sector size (AhrDisk carries
    // none), and it is loaded whenever a disk is JOINING — which is exactly
    // when a geometry mix can be introduced. Existing members are enriched from
    // it too so the mixed-geometry check compares like with like (issue #8).
    const inv = inventory.find(d => d.id === id)
    const poolDisk = pool.disks.find(d => d.id === id)
    if (poolDisk) {
      approved.push({ id, usableBytes: poolDisk.sizeBytes, logicalSectorSize: inv?.logicalSectorSize })
      continue
    }
    if (!inv) {
      problems.push(`disk '${id}' not found in the inventory`)
      continue
    }
    if (isDiskStatusUnknown(inv)) {
      unreadable.push(id)
      problems.push(inventoryUnreadableMessage([id]))
      continue
    }
    if (requireAvailable && !isComposableDisk(inv)) {
      problems.push(inv.handsOff
        ? `disk '${id}' is hands-off: ${inv.handsOffReason ?? inv.handsOff}`
        : `disk '${id}' is not available (status: ${inv.status}${inv.poolName ? `, pool '${inv.poolName}'` : ''})`)
      continue
    }
    if (!requireAvailable && !isComposableDisk(inv)) {
      // Resume: re-check that the disk is still the one the expansion took.
      const problem = inv.handsOff
        ? `disk '${id}' is hands-off: ${inv.handsOffReason ?? inv.handsOff}`
        : await halfJoinedProblem(executor, pool, id, `${inv.status}${inv.poolName ? `, pool '${inv.poolName}'` : ''}`, mdadmConfPath)
      if (problem !== null) {
        problems.push(problem)
        continue
      }
    }
    approved.push({ id, usableBytes: inv.size, logicalSectorSize: inv.logicalSectorSize })
  }
  return { approved, problems, unreadable }
}

/** Project the pool, run the §2.3 planner, and shape before → after. */
export function computePlan(pool: AhrPool, approved: AhrLayoutDisk[], replaced: AhrReplacement | undefined): PlanBundle {
  let existingBands
  try {
    existingBands = projectExistingBands(pool)
  }
  catch (err) {
    // Projection failures are refusals too — the pool's live geometry could
    // not be expressed as planner constraints.
    throw new AhrPlanError(err instanceof Error ? err.message : String(err))
  }
  const plan = planExpansion({
    poolName: pool.name,
    tier: pool.ahrType,
    existingBands,
    approvedDisks: approved,
    replaced,
    // Identical treatment to create (§4): an expansion that would introduce a
    // mixed-LBS band on a pre-floor kernel is refused at plan time.
    kernel: kernelInfo(),
  })
  // §11 expansion coupling: a spare that cannot reach the post-expansion top
  // band is named in the PLAN warnings, before any confirm — it keeps covering
  // the existing bands, but the new band gets no auto-rebuild.
  plan.preview.warnings.push(...spareCoverageWarnings(
    expansionHotSpares(pool, approved.map(d => d.id)).map(d => ({ id: d.id, usableBytes: d.usableBytes })),
    plan.preview.bands,
  ))
  const before = pool.capacity
  // The live pool's used bytes carry over; when they are unknown (unmounted,
  // or the usage read failed — cr3) so is the projected free figure.
  const after: AhrPoolCapacity = {
    ...plan.preview.capacity,
    usedBytes: before.usedBytes,
    freeBytes: before.usedBytes === null ? null : Math.max(0, plan.preview.capacity.usableBytes - before.usedBytes),
  }
  // A disk is INTRODUCED when no existing band already counts it as a member —
  // the replacement and every added disk, and nothing else. The zero-gain
  // guard uses it to keep an unrelated member's stranded sliver from becoming
  // this plan's refusal headline (ahrexpand.1).
  const members = new Set(existingBands.flatMap(b => b.members))
  return {
    plan,
    before,
    after,
    beforeUsableBytes: existingLayoutUsableBytes(existingBands, pool.ahrType),
    introducedDiskIds: approved.filter(d => !members.has(d.id)).map(d => d.id),
    introducedDisks: approved.filter(d => !members.has(d.id)).map(d => ({ id: d.id, usableBytes: d.usableBytes })),
  }
}

/**
 * Complete a RESUMED plan with the work an in-flight sync still owes
 * (issue #4). §2.3 planning is pure and state-free: it compares the approved
 * disk set against the pool's CURRENT topology, so a resume entered
 * mid-reshape sees the new disk already an md member and plans no array-grow
 * — and therefore no `reshape-wait` and no size-dependent tail either. The
 * remaining work is nonetheless real: md publishes the grown array size only
 * when the reshape ENDS, so the pv/lv/fs grow is still owed. Naming those
 * steps in the plan is what gives the operator reshape progress (percent /
 * speed / ETA) across the whole multi-day wait, exactly like a fresh expand.
 *
 * Bands the plan ALREADY waits on are left alone (their tail is planned too).
 * The executor enforces the same invariant independently — this layer is the
 * belt, that one is the braces.
 */
async function withInFlightSyncSteps(executor: CommandExecutor, pool: AhrPool, bundle: PlanBundle, mdadmConfPath?: string): Promise<PlanBundle> {
  const planned = new Set(bundle.plan.steps.filter(s => s.kind === 'reshape-wait').map(s => s.target))
  const bands = (await syncingAhrBands(executor, pool.name, mdadmConfPath))
    .filter(band => !planned.has(`md/${pool.name}-r${band}`))
  if (bands.length === 0)
    return bundle
  const base = bundle.plan.steps.length
  const steps = [
    ...bundle.plan.steps,
    ...syncCompletionSteps(pool.name, pool.lv.name, bands).map((s, i) => ({ ...s, index: base + i })),
  ]
  return { ...bundle, plan: { ...bundle.plan, steps } }
}

/**
 * Add the LVM catch-up a Resume owes, derived from what LVM reports for the
 * pool's band arrays (issue #13, cr5.pv; {@link owedLvmSteps}): a pv-create
 * for a band array with no PV, a pv-resize for a PV smaller than its grown
 * array, a vg-extend for a PV outside the pool's VG, and the lv-extend +
 * fs-grow for free space on the band PVs the volume has not taken.
 *
 * The sibling of {@link withInFlightSyncSteps}, for the window just after it:
 * that one covers "the sync is still running, its tail is still owed", this
 * one covers "the sync ended (or the band was built), the tail was never
 * delivered". Both exist because §2.3 planning reads md state and plans
 * pv-create and vg-extend only for a band it creates in this plan, and md
 * state alone cannot tell an expansion that finished from one that stopped
 * short of the filesystem.
 *
 * A band step the plan already carries is not planned again. Without a new
 * band step, a vg-extend, lv-extend or fs-grow the plan already has is not
 * planned again either; a new band step brings the whole tail again after it
 * by design, because the plan's earlier vg-extend ran before that band had
 * its PV (review F3).
 * Returns the refusal sentence instead when the read failed or the catch-up
 * may not run (fail closed: nothing is planned from it).
 */
async function withLvmCatchUpSteps(executor: CommandExecutor, pool: AhrPool, bundle: PlanBundle, mdadmConfPath?: string): Promise<PlanBundle | { refused: string }> {
  const answer = owedLvmSteps(pool.name, await readPoolBandPvs(executor, pool.name, mdadmConfPath))
  if (answer.status === 'refused')
    return { refused: answer.sentence }
  const steps = bundle.plan.steps
  const planned = (kind: string, band?: number) => steps.some(s => s.kind === kind && (band === undefined || s.target === `md/${pool.name}-r${band}`))
  const catchUp = pvCatchUpSteps(pool.name, pool.lv.name, {
    pvCreate: answer.owed.pvCreate.filter(band => !planned('pv-create', band)),
    pvResize: answer.owed.pvResize.filter(band => !planned('pv-resize', band)),
    vgExtend: planned('vg-extend') ? [] : answer.owed.vgExtend,
    lvExtend: answer.owed.lvExtend && !planned('lv-extend'),
    // btrfs resizes only a mounted filesystem: on a pool that is not mounted
    // the step could only halt the Resume (a replace's, too), so it is left
    // out and the next Resume of a mounted pool answers.
    fsGrow: answer.owed.fsGrow && !planned('fs-grow') && pool.mounted === true,
  })
  if (catchUp.length === 0)
    return bundle
  const base = steps.length
  return { ...bundle, plan: { ...bundle.plan, steps: [...steps, ...catchUp.map((s, i) => ({ ...s, index: base + i }))] } }
}

/** Collaborators the driving job needs (shared by every expansion caller). */
export interface ExpansionDeps {
  executor: CommandExecutor
  jobQueue: JobQueue
  /** AhrExpansionIntent store directory (§5.3 — the ONLY persisted state). */
  intentDir: string
  /** The inventory cache the job's composability gate reads (cr.38). */
  diskCache: DiskIdentityCache
  /** mdadm.conf location (ANAS_MDADM_CONF, else the node's file) — the guard's pool read and the array-create pin. */
  mdadmConfPath?: string
}

/** The expansion job's guard object (cr.38): the pool as it is now, with its expansion intent. */
export type ExpansionObject = AhrPool & { intent: AhrExpansionIntent | null }

/**
 * The guard spec of the job that drives an expansion, a guided replace or a
 * resume (story cr.38 session B, WAVE3-DESIGN §2.3 "expand", "resume",
 * "replace"; ruling (j)). The route has already confirmed, written the intent
 * and submitted; the job re-reads everything against the pool as it is NOW,
 * when it starts and again before every act step (`reguard`):
 *
 *  - id: the pool's VG UUID plus every band array the pool had when the job
 *    was submitted (bands the expansion creates are its own, not a change of
 *    pool) — a pool destroyed and re-created under the name is another pool,
 *    and IDENTITY_MISMATCH ends the run before anything is written;
 *  - revision: the intent's id and state — the job drives the intent it was
 *    submitted for while it is `running`; one abandoned, halted or replaced
 *    meanwhile fails STATE_CHANGED (the job never drives somebody else's);
 *  - gates: every approved disk is still the one the expansion took
 *    (`resolveApproved` in its resume form: a disk new to the pool must still
 *    be composable, or carry nothing but this pool's own slices — what a
 *    partition step leaves) and, for `ahr.expand`, the §4 degraded refusal:
 *    never start or go on with a reshape the operator did not confirm on a
 *    degraded pool. A member failing mid-expansion halts it before the next
 *    step, and Resume is the operator's say-so to go on — resume and replace
 *    never refused a degraded pool at their route, and replace exists for one.
 *    What Resume does NOT override (cr5.gr): a grow or convert is never issued
 *    on a band that is degraded or that md is busy on with work this
 *    expansion did not start. That is decided per band by the step itself
 *    (`bandActRefusal`, services/ahr-expand-exec.ts), on every door, because
 *    only the step can tell its own reshape from somebody else's.
 *
 * The locks: the pool's key exclusive (§4.2 "expand step, replace step") and
 * every disk the run partitions or retires.
 */
export function expansionGuard(
  deps: ExpansionDeps,
  args: { pool: AhrPool, intent: AhrExpansionIntent, operation: string, replace?: AhrReplacePair, confirmed?: boolean },
): { spec: GuardSpec<ExpansionObject>, pass: GuardPass<ExpansionObject> } {
  const { executor, intentDir, diskCache } = deps
  const { pool, intent, operation, replace } = args
  const guard = ahrGuard({ executor, intentDir, iscsiPaths: () => ({}), mdadmConfPath: deps.mdadmConfPath })
  const submittedArrays = poolArrayUuids(pool)
  const idOf = (o: AhrPool) => {
    const now = new Set(poolArrayUuids(o))
    return {
      arrays: submittedArrays.filter(u => now.has(u)).join(','),
      ...(o.vg.uuid ? { vgUuid: o.vg.uuid } : {}),
    }
  }
  const revisionOf = (i: AhrExpansionIntent | null) => i ? `${i.id}:${i.state}` : null

  const composableGate: Gate<ExpansionObject> = async (o) => {
    const { problems } = await resolveApproved(executor, diskCache, o, o.intent?.approvedDisks ?? intent.approvedDisks, false, deps.mdadmConfPath)
    return problems.length > 0
      ? { status: 409, code: 'CONFLICT', message: `${problems.join('; ')} — nothing more was done to pool '${o.name}'. Reattach or free the disk and Resume, or Abandon the expansion.` }
      : null
  }
  const stateGate: Gate<ExpansionObject> = async o => expansionStateRefusal(o)
  const bandLostVerb = operation === 'ahr.replace' ? 'replace a disk' : 'resume the expansion'
  const bandLostGate: Gate<ExpansionObject> = async o => bandLostRefusal(o, bandLostVerb)
  // cr5.rg: before the first act and before each band's, on every door of a replace.
  const shortBandGate: Gate<ExpansionObject> = async o => replace ? replaceShortBandRefusal(o, replace, 'Resume the replace') : null

  const disks = [...intent.approvedDisks, ...(replace ? [replace.oldDiskId] : [])]
  const spec: GuardSpec<ExpansionObject> = {
    operation,
    object: {
      what: `AHR pool '${pool.name}'`,
      read: async (reads) => {
        const now = (await guard.reads.pools(reads)).find(p => p.name === pool.name)
        return now ? { ...now, intent: (await guard.reads.intent(reads, now)).intent } : null
      },
      id: async o => idOf(o),
      revision: async o => revisionOf(o.intent),
      unbound: () => `Could not read the identity of AHR pool '${pool.name}' — refusing an expansion that cannot be bound to it`,
    },
    // ahr.ro: the conf gate leads the family's list at the job door too — an
    // expansion whose mdadm.conf broke while it waited fails with S-refuse
    // before its next act (the halted-intent machinery then leaves it
    // resumable, exactly as the other refusals here do).
    // cr5 C1: no member of the family adds a disk to a band that cannot
    // rebuild one — the Resume and the Replace included, which carry no state
    // gate of their own.
    gates: operation === 'ahr.expand' ? [guard.confGate, stateGate, shortBandGate, composableGate] : [guard.confGate, bandLostGate, shortBandGate, composableGate],
    locks: async (o, bound) => guard.claims(o, bound, 'exclusive', { disks }),
  }
  // The confirm happened on the ROUTE's bound; this job door rebuilds its
  // own, so the mark the operator's confirm left rides across (ruling
  // 2026-11-20): the job's sentences say "confirm again" only on a door
  // that asked. The boot re-attach resumes an expansion the operator
  // confirmed when it started, and says so.
  const bound = { id: idOf(pool), revision: `${intent.id}:${intent.state}`, ...(args.confirmed === true ? { confirmed: true as const } : {}) }
  return {
    spec,
    pass: {
      object: { ...pool, intent },
      bound,
      advisories: [],
      locks: guard.claims(pool, bound, 'exclusive', { disks }),
    },
  }
}

/**
 * A job the guard refused BEFORE its first step leaves the intent it was
 * submitted for `running` with nothing driving it — resume refuses a running
 * intent and abandon refuses one being driven, so the pool would be stuck
 * until the next daemon start. Halt it with the executor's own bookkeeping —
 * but only while the file still holds THIS intent, still running: one
 * abandoned, halted or replaced meanwhile is somebody else's to keep.
 */
async function haltUnstarted(executor: CommandExecutor, intentDir: string, pool: AhrPool, intent: AhrExpansionIntent, err: unknown, mdadmConfPath?: string): Promise<void> {
  const current = await readIntent(pool.name, intentDir)
  if (current?.id !== intent.id || current.state !== 'running')
    return
  const message = err instanceof Error ? err.message : String(err)
  await haltWithFailure(executor, { pool, intent: current }, intentDir, 'the re-check before the first step', message, mdadmConfPath)
}

/**
 * Submit the driving job for an expansion/replace/resume. The plan is already
 * recomputed; the executor detects already-realized steps as no-ops (§5.1
 * detect-then-delta). Used by every expansion entry point (initial expand,
 * guided replace, operator resume, boot re-attach) so the job shape is one.
 */
export function submitExpansion(
  deps: ExpansionDeps,
  args: {
    pool: AhrPool
    bundle: PlanBundle
    intent: AhrExpansionIntent
    identity: { user: string, uid: number, requestId?: string }
    operation: string
    params: Record<string, unknown>
    replace?: AhrReplacePair
    /** True when the route's `guardConfirm` verified this request's code. */
    confirmed?: boolean
  },
): JobRef {
  const { executor, jobQueue, intentDir, mdadmConfPath } = deps
  const { pool, bundle, intent, identity, operation, params, replace, confirmed } = args
  const { spec, pass } = expansionGuard(deps, { pool, intent, operation, replace, confirmed })
  let started = false
  const run = guarded(spec, pass, async (live, ctx) => {
    started = true
    const hooks: ExpansionHooks = {
      release: ctx.release,
      reguard: async () => ctx.reguard(),
      reacquire: ctx.reacquire,
    }
    const input = { pool: live, intent, plan: bundle.plan }
    const outcome = replace
      ? await executeReplace(executor, { ...input, oldDiskId: replace.oldDiskId, newDiskId: replace.newDiskId }, ctx.updateProgress, { intentDir, hooks, ...(mdadmConfPath !== undefined ? { mdadmConfPath } : {}) })
      : await executeExpansion(executor, input, ctx.updateProgress, { intentDir, hooks, ...(mdadmConfPath !== undefined ? { mdadmConfPath } : {}) })
    if (!outcome.ok) {
      // A refusal from a reguard keeps its own code (IDENTITY_MISMATCH,
      // STATE_CHANGED, CONFLICT); any other failure is the step's message.
      const cause = outcome.cause
      if (cause instanceof Error && typeof (cause as Error & { jobErrorCode?: unknown }).jobErrorCode === 'string')
        throw cause
      throw new Error(outcome.error ?? 'expansion failed')
    }
    return { before: bundle.before, after: bundle.after }
  })
  return jobQueue.submit(operation, { ...identity, params }, async (updateProgress, ctx) => {
    try {
      return await run(updateProgress, ctx)
    }
    catch (err) {
      if (!started)
        await haltUnstarted(executor, intentDir, pool, intent, err, mdadmConfPath)
      throw err
    }
  }, { locks: pass.locks, lane: 'long' })
}

/** Why an auto-/operator resume could not proceed (all fail closed). */
export type ResumeFailure = 'not-halted' | 'membership-changed' | 'missing-disk' | 'plan-error' | 'conflict'

/** Discriminated result of {@link resumeExpansion}. */
export type ResumeResult
  = | { ok: true, job: JobRef, bundle: PlanBundle }
    | { ok: false, reason: ResumeFailure, message: string }

export interface ResumeExpansionInput extends ExpansionDeps {
  /** The live pool topology (already loaded by the caller). */
  pool: AhrPool
  /** The halted intent to continue. */
  intent: AhrExpansionIntent
  diskCache: DiskIdentityCache
  identity: { user: string, uid: number, requestId?: string }
  /** True when the resume route's `guardConfirm` verified, and for the boot re-attach of a confirmed expansion. */
  confirmed?: boolean
}

/**
 * §5.3 recompute-and-continue: recompute the plan from the CURRENT topology +
 * the intent's approved disk set, flip the intent halted→running, and submit
 * the driving job. Idempotent and FAIL-CLOSED — a missing approved disk or a
 * planner refusal returns `{ ok: false, reason }` and submits NOTHING.
 *
 * Precondition: the on-disk intent is 'halted' (the boot path flips a stale
 * 'running' orphan to 'halted' first, then calls this). The halted→running
 * write is expectation-guarded, so a concurrent mutation can never double-drive.
 */
export async function resumeExpansion(input: ResumeExpansionInput): Promise<ResumeResult> {
  const { pool, intent, executor, jobQueue, diskCache, intentDir, identity, confirmed } = input

  if (intent.state !== 'halted')
    return { ok: false, reason: 'not-halted', message: `expansion intent for pool '${pool.name}' is in state '${intent.state}', not halted` }

  // cr5.rm: md took a disk this expansion does not know into a band. Asked
  // before the missing-disk check: when both hold, this one is the true one.
  const changed = expansionMembershipRefusal(pool, intent)
  if (changed)
    return { ok: false, reason: 'membership-changed', message: changed.message }

  // §5.3: resume = recompute-and-continue. Plan is recomputed from the CURRENT
  // topology + the intent's approved disk set; realized steps are executor no-ops.
  const { approved, problems } = await resolveApproved(executor, diskCache, pool, intent.approvedDisks, false, input.mdadmConfPath)
  if (problems.length > 0)
    return { ok: false, reason: 'missing-disk', message: `${problems.join('; ')} — a missing disk is never treated as intent (§5.3); reattach it or Abandon the expansion.` }

  const replace: AhrReplacePair | undefined = intent.replacedDisk && intent.replacementDisk
    ? { oldDiskId: intent.replacedDisk, newDiskId: intent.replacementDisk }
    : undefined

  let bundle: PlanBundle
  try {
    bundle = computePlan(pool, approved, replace)
  }
  catch (err) {
    if (err instanceof AhrPlanError)
      return { ok: false, reason: 'plan-error', message: err.message }
    throw err
  }
  try {
    // Complete the recomputed plan with whatever an in-flight sync still owes
    // (issue #4) — a mid-reshape resume otherwise plans NOTHING at all.
    bundle = await withInFlightSyncSteps(executor, pool, bundle, input.mdadmConfPath)
  }
  catch (err) {
    // md's sync state could not be read, so we cannot tell whether a reshape
    // is in flight. Fail closed (§5.3): refuse rather than drive a plan that
    // might declare itself complete mid-reshape.
    return { ok: false, reason: 'plan-error', message: `could not read md sync state: ${err instanceof Error ? err.message : String(err)}` }
  }
  // And with the LVM steps the pool's band arrays still owe (issue #13,
  // cr5.pv). Fail closed: an unreadable `pvs` plans nothing and halts the
  // Resume with the sentence that names it, as does a band PV of another VG.
  let caughtUp: PlanBundle | { refused: string }
  try {
    caughtUp = await withLvmCatchUpSteps(executor, pool, bundle, input.mdadmConfPath)
  }
  catch (err) {
    // The band arrays could not be resolved (an unreadable mdstat): the same
    // refusal as the md sync-state read above.
    return { ok: false, reason: 'plan-error', message: `could not read the pool's band arrays: ${err instanceof Error ? err.message : String(err)}` }
  }
  if ('refused' in caughtUp)
    return { ok: false, reason: 'plan-error', message: caughtUp.refused }
  bundle = caughtUp

  const running: AhrExpansionIntent = { ...intent, state: 'running' }
  try {
    await writeIntent(pool.name, running, { dir: intentDir, expect: 'halted' })
  }
  catch (err) {
    if (err instanceof AhrIntentConflictError)
      return { ok: false, reason: 'conflict', message: err.message }
    throw err
  }

  const job = submitExpansion({ executor, jobQueue, intentDir, diskCache, ...(input.mdadmConfPath !== undefined ? { mdadmConfPath: input.mdadmConfPath } : {}) }, {
    pool,
    bundle,
    intent: running,
    identity,
    operation: 'ahr.expand.resume',
    params: { pool: pool.name, intent: intent.id },
    replace,
    confirmed,
  })
  return { ok: true, job, bundle }
}
