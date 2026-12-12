import type { Job, JobRef, NotifyMode } from '@anas/shared'
import type { Requester, RunLoopOptions } from './runner-poll.js'
import { defaultSocket, errorMessage, identityHeaders, pollJobToTerminal, socketRequester } from './runner-poll.js'

/**
 * Replication task RUNNER (Epic 5.5.3) — the entrypoint each `anas-repl-<name>`
 * timer fires (via `node dist/replicate-task.js …`). It is a thin, shell-free
 * client of the stage-1 replicate endpoint: it POSTs the one-shot replicate job
 * over the daemon's unix socket with SYSTEM identity headers, polls the job to a
 * terminal state, prints the result JSON to stdout (→ journald), and exits 0 on
 * completion / nonzero on failure (so systemd's own last-result is truthful).
 *
 * No custom scheduling, no state: the timer schedules, the daemon does the work,
 * ZFS + systemd hold the truth. Everything here is I/O plumbing, with the shared
 * poll loop (interval, reconnect bound) in runner-poll.ts.
 */

export type { Requester, RunLoopOptions, RunnerResponse } from './runner-poll.js'
export { socketRequester } from './runner-poll.js'

export interface RunnerOptions {
  pool: string
  /** Source dataset path relative to the pool ('' = the pool root). */
  dataset: string
  targetPool: string
  targetDataset?: string
  /** Stage-3: where the target pool lives (absent / 'local' = same node). */
  locationKind?: 'local' | 'peer' | 'remote'
  /** Peer nodename or registered remote name (with a non-local kind). */
  locationName?: string
  snapshotFirst: boolean
  /**
   * rrep.2 (#84, R10): replicate the source's whole tree. Absent = the
   * single-dataset path (R0) — the endpoint treats an absent `recursive` as
   * "not recursive", and so does the body below.
   */
  recursive?: boolean
  /**
   * The child datasets a recursive run skips, in the stored order. Valid only
   * with `recursive` (the parser refuses a list without it).
   */
  exclude?: string[]
  /**
   * 9.4: the task's notification mode, forwarded verbatim to the endpoint that
   * actually notifies. Absent = the endpoint's own default ('on-failure') — the
   * runner has no opinion and never substitutes one.
   */
  notify?: NotifyMode
  socket: string
}

/**
 * Parse the runner's argv (already sliced past `node script`). Throws on a
 *  missing required flag or a value-less flag.
 */
export function parseRunnerArgs(argv: string[]): RunnerOptions {
  const opts: Partial<RunnerOptions> & { snapshotFirst: boolean } = { snapshotFirst: false, socket: defaultSocket() }
  const exclude: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    // The value-less flags: the parser must not consume the NEXT word as one.
    const takesValue = flag !== '--snapshot-first' && flag !== '--recursive'
    const value = takesValue ? argv[++i] : undefined
    if (takesValue && value === undefined)
      throw new Error(`Missing value for ${flag}`)
    if (flag === '--pool')
      opts.pool = value
    else if (flag === '--dataset')
      opts.dataset = value
    else if (flag === '--target-pool')
      opts.targetPool = value
    else if (flag === '--target-dataset')
      opts.targetDataset = value
    else if (flag === '--location-kind')
      opts.locationKind = value as RunnerOptions['locationKind']
    else if (flag === '--location-name')
      opts.locationName = value
    else if (flag === '--notify')
      opts.notify = value as NotifyMode
    else if (flag === '--socket')
      opts.socket = value
    else if (flag === '--snapshot-first')
      opts.snapshotFirst = true
    else if (flag === '--recursive')
      opts.recursive = true
    else if (flag === '--exclude')
      exclude.push(value!)
    else
      throw new Error(`Unknown argument: ${flag}`)
  }
  if (opts.pool === undefined)
    throw new Error('Missing required --pool')
  if (opts.dataset === undefined)
    throw new Error('Missing required --dataset (use --dataset "" for the pool root)')
  if (!opts.targetPool)
    throw new Error('Missing required --target-pool')
  if (opts.locationKind && opts.locationKind !== 'local' && !opts.locationName)
    throw new Error(`Missing --location-name for --location-kind ${opts.locationKind}`)
  // rrep.2 R10: the recursion pair must agree — an exclude list with no
  // recursive run would be silently dropped by the endpoint (R12's failure
  // mode), and snapshot-first under recursion is R3's refusal. Both are
  // authors' mistakes in a unit file, so they fail loudly here rather than
  // becoming a request the endpoint has to refuse.
  if (exclude.length > 0 && opts.recursive !== true)
    throw new Error('--exclude needs --recursive')
  if (opts.recursive === true && opts.snapshotFirst)
    throw new Error('--recursive cannot be combined with --snapshot-first')
  return {
    pool: opts.pool,
    dataset: opts.dataset,
    targetPool: opts.targetPool,
    ...(opts.targetDataset !== undefined ? { targetDataset: opts.targetDataset } : {}),
    ...(opts.locationKind !== undefined ? { locationKind: opts.locationKind } : {}),
    ...(opts.locationName !== undefined ? { locationName: opts.locationName } : {}),
    ...(opts.notify !== undefined ? { notify: opts.notify } : {}),
    ...(opts.recursive !== undefined ? { recursive: opts.recursive } : {}),
    ...(exclude.length > 0 ? { exclude } : {}),
    snapshotFirst: opts.snapshotFirst,
    socket: opts.socket ?? defaultSocket(),
  }
}

/**
 * The stage-1 replicate URL for a source dataset (pool-root → no path segment,
 *  matching the wildcard route's empty-tail case).
 */
export function replicatePath(pool: string, dataset: string): string {
  return dataset === ''
    ? `/v1/pools/${pool}/datasets/replicate`
    : `/v1/pools/${pool}/datasets/${dataset}/replicate`
}

/**
 * The replicate request body (newest source snapshot; optional snapshot-first).
 * 9.4: `notify` is forwarded only when the unit passed one — omitting it lets
 * the endpoint's schema apply the default, which is also what an OLD unit
 * (written before the flag existed) produces.
 */
export function replicateBody(opts: RunnerOptions): Record<string, unknown> {
  // R0: a runner invocation without `--recursive` builds the body it always
  // built, key for key. With it, the body says so explicitly and carries
  // `snapshotFirst: false`: R3 makes the pair mutually exclusive, and the task
  // store already refuses the combination — the body states the pair rather
  // than leaving the endpoint to infer it from an absent snapshot-first.
  return {
    ...(opts.notify !== undefined ? { notify: opts.notify } : {}),
    target: {
      pool: opts.targetPool,
      ...(opts.targetDataset !== undefined && opts.targetDataset !== '' ? { dataset: opts.targetDataset } : {}),
      // Stage 3: pass the target LOCATION through so the endpoint replicates to a
      // peer/remote. Absent or 'local' → the endpoint's default (same node).
      ...(opts.locationKind && opts.locationKind !== 'local'
        ? { location: { kind: opts.locationKind, ...(opts.locationName ? { name: opts.locationName } : {}) } }
        : {}),
    },
    ...(opts.recursive === true ? { recursive: true, snapshotFirst: false } : { snapshotFirst: opts.snapshotFirst }),
    ...(opts.exclude !== undefined ? { exclude: opts.exclude } : {}),
  }
}

/**
 * Submit the replicate job and poll it to a terminal state. Resolves with the
 * finished Job (completed OR failed); rejects only on transport/protocol
 * failures (non-202 submit, missing job id, poll exhaustion).
 */
export async function runReplication(
  requester: Requester,
  opts: RunnerOptions,
  loop: RunLoopOptions = {},
): Promise<Job> {
  const submit = await requester({
    method: 'POST',
    path: replicatePath(opts.pool, opts.dataset),
    headers: identityHeaders(),
    body: replicateBody(opts),
  })
  if (submit.statusCode !== 202) {
    const detail = errorMessage(submit.body) ?? JSON.stringify(submit.body)
    throw new Error(`replicate submit failed (HTTP ${submit.statusCode}): ${detail}`)
  }
  const jobRef = (submit.body as { job?: JobRef }).job
  if (!jobRef?.id)
    throw new Error(`replicate submit returned no job id: ${JSON.stringify(submit.body)}`)

  return pollJobToTerminal(requester, jobRef, 'replicate', loop)
}

/**
 * What the runner prints for a finished job (journald keeps it): a completed
 * job's `{task, result}` line on stdout, as always; a failed job's error on
 * stderr, as always — and, repl.drift, when the failed job recorded the
 * target it found changed (`detail.targetDrift`), a result line on stdout
 * too, `{task, result: {status: 'failure', targetDrift}}`, so the dashboard
 * can say so for a peer or remote target without reading it over ssh.
 */
export function runnerOutput(job: Job, opts: Pick<RunnerOptions, 'pool' | 'dataset'>): { stdout?: string, stderr?: string } {
  const task = `${opts.pool}/${opts.dataset}`
  if (job.status === 'completed')
    return { stdout: `${JSON.stringify({ task, result: job.result })}\n` }
  const detail = job.detail as { targetDrift?: unknown } | null | undefined
  const drift = detail && Array.isArray(detail.targetDrift) && detail.targetDrift.length > 0 ? detail.targetDrift : undefined
  return {
    ...(drift ? { stdout: `${JSON.stringify({ task, result: { status: 'failure', targetDrift: drift } })}\n` } : {}),
    stderr: `${job.error?.message ?? 'replication job failed'}\n`,
  }
}

/** CLI entrypoint. Exits 0 on completed, 1 on job failure, 2 on bad args/transport. */
export async function main(argv: string[]): Promise<number> {
  let opts: RunnerOptions
  try {
    opts = parseRunnerArgs(argv)
  }
  catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    return 2
  }

  try {
    const job = await runReplication(socketRequester(opts.socket), opts)
    const out = runnerOutput(job, opts)
    if (out.stdout)
      process.stdout.write(out.stdout)
    if (out.stderr)
      process.stderr.write(out.stderr)
    return job.status === 'completed' ? 0 : 1
  }
  catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    return 2
  }
}

// Run only when invoked directly (not when imported by a test).
if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then(code => process.exit(code)).catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(2)
  })
}
