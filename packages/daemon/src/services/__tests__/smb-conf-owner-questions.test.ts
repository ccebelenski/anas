import type { CreateSmbShareRequest } from '@anas/shared'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { smbShares } from '../smb-conf-owner.js'

/**
 * The smb.conf owner's text and file QUESTIONS (own.12 b): the one door a
 * consumer reaches instead of importing the parser. Each question is pinned
 * over the four states that decide its answer — an absent file, an unreadable
 * file (a directory at the path), a file that loads other configuration (an
 * `include`), and a file with two sections of one name (Samba merges them into
 * one service) — so a change in the parser cannot move an answer silently.
 * Behaviour is today's parser behaviour; what moved is only the door.
 */

const MERGED = [
  '[global]',
  '   workgroup = WORKGROUP',
  '',
  '[media]',
  '   path = /tank/media',
  '   valid users = alice',
  '',
  '[media]',
  '   comment = the operator\'s second copy',
  '',
].join('\n')

const INCLUDE = [
  '[global]',
  '   workgroup = WORKGROUP',
  '   include = /etc/samba/extra.conf',
  '   include = registry',
  '   config file = /etc/samba/other.conf',
  '',
  '[media]',
  '   path = /tank/media',
].join('\n')

const PATHLESS = [
  '[scanner]',
  '   comment = an operator keeps this',
  '',
].join('\n')

const RECYCLE = [
  '[bin]',
  '   path = /tank/bin',
  '   recycle:repository = #recycle',
  '   # anas:recycle-purge-days = 30',
  '',
].join('\n')

const CUSTOM_VFS = [
  '[media]',
  '   path = /tank/media',
  '   vfs objects = acl_xattr',
  '',
].join('\n')

const NO_VFS = [
  '[media]',
  '   path = /tank/media',
  '',
].join('\n')

const QUOTED = [
  '[media]',
  '   path = /tank/media',
  '   valid users = "@DOMAIN\\Domain Users", "vuser"',
  '',
].join('\n')

describe('the smb.conf owner questions', () => {
  describe('over text', () => {
    it('sharesIn: one share per service, so two sections of one name are one share; empty text holds none', () => {
      const shares = smbShares.sharesIn(MERGED)
      assert.equal(shares.length, 1)
      assert.equal(shares[0].name, 'media')
      assert.equal(shares[0].path, '/tank/media')
      assert.deepEqual(smbShares.sharesIn(''), [])
    })

    it('section: a managed share, a pathless section, or absent', () => {
      const found = smbShares.section(MERGED, 'media')
      assert.equal(found.code, 'share')
      if (found.code === 'share')
        assert.equal(found.share.path, '/tank/media')
      assert.deepEqual(smbShares.section(PATHLESS, 'scanner'), { code: 'no-path', name: 'scanner' })
      assert.deepEqual(smbShares.section(MERGED, 'photos'), { code: 'absent' })
      assert.deepEqual(smbShares.section(MERGED, 'global'), { code: 'absent' })
    })

    it('share: the managed share or null, and a pathless section is not a share', () => {
      assert.equal(smbShares.share(MERGED, 'media')?.path, '/tank/media')
      assert.equal(smbShares.share(PATHLESS, 'scanner'), null)
      assert.equal(smbShares.share(MERGED, 'photos'), null)
    })

    it('global: the [global] read-model, and the default when the text holds no [global]', () => {
      assert.equal(smbShares.global(INCLUDE).workgroup, 'WORKGROUP')
      assert.equal(smbShares.global('').workgroup, '')
    })

    it('otherConfiguration: every directive that loads configuration ANAS does not read, with its file line', () => {
      assert.deepEqual(smbShares.otherConfiguration(INCLUDE), [
        { kind: 'include', value: '/etc/samba/extra.conf', line: 3 },
        { kind: 'registry', value: '', line: 4 },
        { kind: 'config-file', value: '/etc/samba/other.conf', line: 5 },
      ])
      assert.deepEqual(smbShares.otherConfiguration(MERGED), [])
    })

    it('identityReferences: a merged section reports the account once per parameter', () => {
      assert.deepEqual(smbShares.identityReferences(MERGED, 'alice', false), [{ share: 'media', parameter: 'valid users' }])
      assert.deepEqual(smbShares.identityReferences(MERGED, 'bob', false), [])
    })

    it('recycleTargets: the stanza with a repository and its purge marker', () => {
      assert.deepEqual(smbShares.recycleTargets(RECYCLE), [{ share: 'bin', path: '/tank/bin', repository: '#recycle', days: 30 }])
      assert.deepEqual(smbShares.recycleTargets(MERGED), [])
    })

    it('sectionKey: Samba\'s service identity folds to its class\'s lowest code point and collapses a whitespace run, and every [global] spelling', () => {
      assert.equal(smbShares.sectionKey('PUB  LIC'), 'PUB LIC')
      assert.equal(smbShares.sectionKey('Media'), 'MEDIA')
      assert.equal(smbShares.sectionKey('GLOBAL'), 'global')
      assert.equal(smbShares.sectionKey('Global'), 'global')
    })

    it('hasCustomVfsObjects and customVfsRefusal: a line outside the composer is custom', () => {
      const custom = smbShares.sharesIn(CUSTOM_VFS)[0]
      const plain = smbShares.sharesIn(NO_VFS)[0]
      assert.equal(smbShares.hasCustomVfsObjects(custom), true)
      assert.equal(smbShares.hasCustomVfsObjects(plain), false)
      assert.match(smbShares.customVfsRefusal('media'), /custom vfs objects line/)
    })

    it('quotedListRefused: a quoted list is refused for a changed list, never for an untouched one', () => {
      assert.equal(smbShares.quotedListRefused(QUOTED, 'media', ['someone']), true)
      assert.equal(smbShares.quotedListRefused(QUOTED, 'media', undefined), false)
      assert.equal(smbShares.quotedListRefused(NO_VFS, 'media', ['someone']), false)
      assert.match(smbShares.quotedListMessage('media'), /uses quoted names/)
    })

    it('noPathMessage and nameTakenMessage describe the section they name', () => {
      assert.match(smbShares.noPathMessage('scanner'), /section '\[scanner\]' without a path/)
      assert.match(smbShares.nameTakenMessage('scanner'), /already has a section '\[scanner\]'/)
    })

    it('addShare appends a stanza to the text', () => {
      const req: CreateSmbShareRequest = { name: 'photos', path: '/tank/photos' }
      const text = smbShares.addShare('', req)
      assert.ok(text.startsWith('[photos]\n'))
      assert.ok(text.includes('path = /tank/photos'))
    })

    it('updateShare writes the changed keys only, keeping the rest of the text', () => {
      const text = smbShares.updateShare(MERGED, 'media', { comment: 'hello' })
      assert.ok(text.includes('comment = hello'))
      assert.ok(text.includes('valid users = alice'))
      assert.ok(text.includes('workgroup = WORKGROUP'))
    })

    it('addMissingGrantParams adds the grant parameters a stanza lacks', () => {
      const text = smbShares.addMissingGrantParams(MERGED, 'media')
      assert.ok(text.includes('inherit acls = yes'))
      assert.ok(text.includes('create mask = 0664'))
      assert.ok(text.includes('directory mask = 0775'))
    })

    it('updateGlobal writes the changed [global] keys only', () => {
      const text = smbShares.updateGlobal(MERGED, { workgroup: 'OTHER' })
      assert.ok(text.includes('workgroup = OTHER'))
      assert.ok(text.includes('valid users = alice'))
    })
  })

  describe('sharesOf, the file question', () => {
    let dir: string

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'anas-smb-owner-questions-'))
    })

    afterEach(async () => {
      await rm(dir, { recursive: true, force: true })
    })

    it('answers absent for a file that is not there', async () => {
      assert.deepEqual(await smbShares.sharesOf(join(dir, 'missing.conf')), { code: 'absent' })
    })

    it('answers unreadable, with the path and reason, for a directory at the path', async () => {
      const path = join(dir, 'smb.conf')
      await mkdir(path)
      const read = await smbShares.sharesOf(path)
      assert.equal(read.code, 'unreadable')
      if (read.code === 'unreadable') {
        assert.equal(read.path, path)
        assert.match(read.reason, /EISDIR/)
      }
    })

    it('answers ok with the shares for a file that holds them', async () => {
      const path = join(dir, 'smb.conf')
      await writeFile(path, MERGED)
      const read = await smbShares.sharesOf(path)
      assert.equal(read.code, 'ok')
      if (read.code === 'ok')
        assert.deepEqual(read.shares.map(share => share.name), ['media'])
    })
  })
})
