import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { mdadmFile } from '../mdadm-conf-file.js'

/**
 * What the mdadm.conf owner has of its own beside the contract every
 * config-file owner shares (services/config-file-owner.ts, proved once in
 * config-file-owner.test.ts): ANAS_MDADM_CONF names its file, /etc/mdadm/
 * mdadm.conf is the node's default when it does not, and a path a caller was
 * handed beats both.
 */
describe('the mdadm.conf file owner', () => {
  it('returns ANAS_MDADM_CONF when set and /etc/mdadm/mdadm.conf when not', () => {
    const saved = process.env.ANAS_MDADM_CONF
    try {
      process.env.ANAS_MDADM_CONF = '/srv/anas-mdadm.conf'
      assert.equal(mdadmFile.configuredPath(), '/srv/anas-mdadm.conf')
      delete process.env.ANAS_MDADM_CONF
      assert.equal(mdadmFile.configuredPath(), '/etc/mdadm/mdadm.conf')
    }
    finally {
      if (saved === undefined)
        delete process.env.ANAS_MDADM_CONF
      else
        process.env.ANAS_MDADM_CONF = saved
    }
  })

  it('an explicit path wins over the env and the default', () => {
    const saved = process.env.ANAS_MDADM_CONF
    try {
      process.env.ANAS_MDADM_CONF = '/env/mdadm.conf'
      assert.equal(mdadmFile.resolvedPath({ explicit: '/explicit/mdadm.conf' }), '/explicit/mdadm.conf')
    }
    finally {
      if (saved === undefined)
        delete process.env.ANAS_MDADM_CONF
      else
        process.env.ANAS_MDADM_CONF = saved
    }
  })

  it('the mock copy is asked only when the env names no file, and the default is last', () => {
    const saved = process.env.ANAS_MDADM_CONF
    try {
      delete process.env.ANAS_MDADM_CONF
      assert.equal(mdadmFile.resolvedPath({ mockPath: () => '/mock/mdadm.conf' }), '/mock/mdadm.conf')
      process.env.ANAS_MDADM_CONF = '/env/mdadm.conf'
      assert.equal(mdadmFile.resolvedPath({ mockPath: () => '/mock/mdadm.conf' }), '/env/mdadm.conf')
      delete process.env.ANAS_MDADM_CONF
      assert.equal(mdadmFile.resolvedPath(), '/etc/mdadm/mdadm.conf')
    }
    finally {
      if (saved === undefined)
        delete process.env.ANAS_MDADM_CONF
      else
        process.env.ANAS_MDADM_CONF = saved
    }
  })
})
