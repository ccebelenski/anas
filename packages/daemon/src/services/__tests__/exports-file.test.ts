import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { exportsFile } from '../exports-file.js'

/**
 * What the exports owner has of its own beside the contract every config-file
 * owner shares (services/config-file-owner.ts, proved once in
 * config-file-owner.test.ts): ANAS_EXPORTS_PATH names its file, and
 * /etc/exports is the node's default when it does not.
 */
describe('configuredPath', () => {
  it('returns ANAS_EXPORTS_PATH when set and /etc/exports when not', () => {
    const saved = process.env.ANAS_EXPORTS_PATH
    try {
      process.env.ANAS_EXPORTS_PATH = '/srv/anas-exports'
      assert.equal(exportsFile.configuredPath(), '/srv/anas-exports')
      delete process.env.ANAS_EXPORTS_PATH
      assert.equal(exportsFile.configuredPath(), '/etc/exports')
    }
    finally {
      if (saved === undefined)
        delete process.env.ANAS_EXPORTS_PATH
      else
        process.env.ANAS_EXPORTS_PATH = saved
    }
  })
})
