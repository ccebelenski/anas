import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { fstabFile } from '../fstab-file.js'

/**
 * What the fstab owner has of its own beside the contract every config-file
 * owner shares (services/config-file-owner.ts, proved once in
 * config-file-owner.test.ts): ANAS_FSTAB_PATH names its file, and /etc/fstab
 * is the node's default when it does not.
 */
describe('configuredPath', () => {
  it('returns ANAS_FSTAB_PATH when set and /etc/fstab when not', () => {
    const saved = process.env.ANAS_FSTAB_PATH
    try {
      process.env.ANAS_FSTAB_PATH = '/srv/anas-fstab'
      assert.equal(fstabFile.configuredPath(), '/srv/anas-fstab')
      delete process.env.ANAS_FSTAB_PATH
      assert.equal(fstabFile.configuredPath(), '/etc/fstab')
    }
    finally {
      if (saved === undefined)
        delete process.env.ANAS_FSTAB_PATH
      else
        process.env.ANAS_FSTAB_PATH = saved
    }
  })
})
