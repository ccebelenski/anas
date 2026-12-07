import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { RetentionBucket, retentionBucketWord } from '../schemas/schedules.js'

/**
 * cr5.rt wording (ruling 2026-12-06): operator text names the 15-minute
 * cadence "15-minute", never "frequently" — "this frequently schedule" is
 * not grammatical. One function owns the display word; the other five
 * buckets read as their key. Stored values, snapshot names and unit files
 * keep `frequently` (snapshot-naming.ts pins those).
 */
describe('retentionBucketWord — the operator word for a retention bucket', () => {
  it('names the frequently bucket 15-minute', () => {
    assert.equal(retentionBucketWord('frequently'), '15-minute')
  })

  it('reads the other five buckets as their key', () => {
    for (const bucket of RetentionBucket.options.filter(b => b !== 'frequently'))
      assert.equal(retentionBucketWord(bucket), bucket)
  })
})
