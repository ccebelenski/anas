import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import Fastify from 'fastify'
import { JobQueue } from '../../jobs/queue.js'
import { settleJobs } from './settle-jobs.js'

/**
 * The shared teardown wait (settle-jobs.ts): what it waits on, what it
 * refuses. A parked job costs a test the full bound (200 x 10 ms), so the
 * slow case is one test here, not every teardown.
 */

async function noop(): Promise<void> {}
function forever(): Promise<void> {
  return new Promise(() => {})
}

describe('settleJobs', () => {
  it('waits a real JobQueue dry: the submitted job is finished when it returns', async () => {
    const queue = new JobQueue()
    queue.submit('ahr.scrub', { user: 'u', uid: 0, params: { name: 'tank' } }, noop)
    await settleJobs(queue)
    assert.deepEqual(queue.list('queued'), [])
    assert.deepEqual(queue.list('running'), [])
  })

  it('throws naming the job that never settles', async () => {
    const queue = new JobQueue()
    const ref = queue.submit('ahr.repair', { user: 'u', uid: 0, params: { name: 'tank' } }, forever)
    await assert.rejects(
      settleJobs(queue),
      (err: unknown) => err instanceof Error
        && err.message.includes(`ahr.repair (${ref.id}, `)
        && err.message.includes('still queued or running'),
    )
  })

  it('a server without the jobs route is an error, never a silent "no jobs"', async () => {
    const app = Fastify({ logger: false })
    try {
      await assert.rejects(
        settleJobs(app),
        (err: unknown) => err instanceof Error
          && err.message.includes('GET /v1/jobs answered 404')
          && err.message.includes('JobQueue'),
      )
    }
    finally {
      await app.close()
    }
  })

  it('reads the jobs through the server: a route that clears mid-wait settles it', async () => {
    let reads = 0
    const app = Fastify({ logger: false })
    app.get('/v1/jobs', () => {
      reads++
      return { data: [{ id: 'j1', operation: 'test.settling', status: reads > 1 ? 'completed' : 'running' }] }
    })
    await settleJobs(app)
    assert.ok(reads >= 2, `the wait polled ${reads} time(s); it must poll until the job clears`)
    await app.close()
  })

  it('nothing to wait for when the test never built a server', async () => {
    await settleJobs(undefined)
  })
})
