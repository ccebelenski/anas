import type { Job } from '@anas/shared'

/**
 * ONE shared job wait for route-test teardowns (fl3, 2026-12-05).
 *
 * `server.close()` waits for nothing, and the product stays that way (no
 * shutdown drain): a test that ends on a 202 leaves its job running, and
 * that job writes into the temp directory the teardown removes — the rm then
 * fails now and then with ENOTEMPTY. So every teardown that closes a server
 * and then removes a directory asks HERE FIRST: when this returns, no job of
 * this source is `queued` or `running`, or the test fails loudly naming each
 * pending job (`operation (id, status)`).
 *
 * The source is whatever the file has on hand:
 * - a `JobQueue` — anything with `list()`; the queue keeps finished jobs, so
 *   this filters on status, never on emptiness;
 * - a Fastify server that serves `GET /v1/jobs`, asked through its own
 *   `inject` (no listen needed). A server answering anything but 200 there
 *   is an ERROR this throws — never a silent "no jobs" — and that file then
 *   passes its JobQueue instead;
 * - `undefined`: the test never built a server, so nothing is running and
 *   there is nothing to wait for.
 *
 * The bound is the one the first fix used: 200 polls x 10 ms. This does NOT
 * close the server — the caller still closes, then removes.
 *
 * NOT a `*.test.ts` file — the test glob ignores it; it is a helper module.
 */

/** Anything that answers for its jobs directly: a `JobQueue` or a stand-in with `list()`. */
export interface JobLister {
  list: () => Job[]
}

/** A server the helper can ask through its own `inject` — the shape a `FastifyInstance` (or a test's narrow stand-in) satisfies. */
interface JobsServer {
  inject: (opts: { method: 'GET', url: string }) => Promise<{ statusCode: number, body: string }>
}

const SETTLE_POLLS = 200
const SETTLE_INTERVAL_MS = 10

export async function settleJobs(source: JobsServer | JobLister | undefined): Promise<void> {
  if (source === undefined)
    return
  let pending: Job[] = []
  for (let i = 0; i < SETTLE_POLLS; i++) {
    pending = await pendingJobs(source)
    if (pending.length === 0)
      return
    await new Promise(resolve => setTimeout(resolve, SETTLE_INTERVAL_MS))
  }
  throw new Error(`jobs still queued or running after ${SETTLE_POLLS * SETTLE_INTERVAL_MS} ms: ${pending.map(j => `${j.operation} (${j.id}, ${j.status})`).join('; ')}`)
}

/** The source's jobs that have not settled. */
async function pendingJobs(source: JobsServer | JobLister): Promise<Job[]> {
  if ('list' in source)
    return source.list().filter(j => j.status === 'queued' || j.status === 'running')
  let res: { statusCode: number, body: string }
  try {
    res = await source.inject({ method: 'GET', url: '/v1/jobs' })
  }
  catch (err) {
    if ((err as { code?: string }).code === 'FST_ERR_REOPENED_CLOSE_SERVER')
      throw new Error('the server is already closed, so its jobs cannot be listed: wait BEFORE its close, or pass its JobQueue to settleJobs instead')
    throw err
  }

  if (res.statusCode !== 200)
    throw new Error(`GET /v1/jobs answered ${res.statusCode}: this server does not serve the jobs list, pass its JobQueue to settleJobs instead`)
  const data = (JSON.parse(res.body) as { data: Job[] }).data
  return data.filter(j => j.status === 'queued' || j.status === 'running')
}
