import type { SmbShare, UpdateSmbShareRequest } from '@anas/shared'
import type { SmbSection } from '../smb-conf.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { quotedListMessage } from '../../services/smb-share.js'
import {
  addMissingGrantParams,
  addShare,
  composeVfsObjects,
  customVfsRefusal,
  findIdentityReferences,
  formatMaxSize,
  getShare,
  hasCustomVfsObjects,
  hasShare,
  normalizeKey,
  parseDoc,
  parseMaxSize,
  parseShadowFormatBucket,
  parseSmbConf,
  quotedValidUsersEditRefused,
  recyclePurgeTargets,
  removeShare,
  serializeDoc,
  shadowFormatFor,
  smbOtherConfiguration,
  smbSection,
  smbSectionKey,
  updateGlobal,
  updateShare,
} from '../smb-conf.js'

// A deliberately gnarly, realistic fixture: leading comments, [global] with an
// unknown directive, two shares, odd/tab/space whitespace, both `#` and `;`
// comments, an alternate spelling (`browsable`), a line continuation, a blank
// line inside a stanza, and NO trailing newline is added below on purpose in
// one variant. This is the round-trip torture test.
const FIXTURE = [
  '# ANAS test smb.conf',
  '; a semicolon comment',
  '',
  '[global]',
  '\tworkgroup = WORKGROUP',
  '   server string = Odd   Whitespace   Server',
  '\tinterfaces = lo eth0 10.0.0.0/24',
  '\tbind interfaces only = yes',
  '\t# unknown-to-ANAS directive, must survive verbatim',
  '\tlog level = 2',
  '',
  '[media]',
  '\tcomment = Media library',
  '\tpath = /tank/media',
  '\tBrowseable = Yes',
  '\tRead Only = No',
  '\tvalid users = alice bob \\',
  '\t\t@staff',
  '',
  '[archive]',
  '\tpath = /tank/archive',
  '\tbrowsable = no',
  '\tread only = yes',
  '\thosts allow = 10.0.0.0/24, 192.168.1.',
  '',
].join('\n')

describe('smb-conf round-trip fidelity', () => {
  it('parse → serialize is byte-identical (LF)', () => {
    assert.equal(serializeDoc(parseDoc(FIXTURE)), FIXTURE)
  })

  it('parse → serialize is byte-identical with a file that has NO trailing newline', () => {
    const noTrailing = FIXTURE.replace(/\n+$/, '')
    assert.equal(serializeDoc(parseDoc(noTrailing)), noTrailing)
  })

  it('parse → serialize preserves CRLF line endings exactly', () => {
    const crlf = FIXTURE.replace(/\n/g, '\r\n')
    assert.equal(serializeDoc(parseDoc(crlf)), crlf)
  })

  it('parse → serialize preserves an empty file', () => {
    assert.equal(serializeDoc(parseDoc('')), '')
  })

  it('parse → serialize preserves a comments-only (headerless) file', () => {
    const only = '# just a comment\n; another\n\n'
    assert.equal(serializeDoc(parseDoc(only)), only)
  })
})

describe('parseSmbConf typed model', () => {
  it('extracts the global config, including a space-separated interfaces list', () => {
    const { global } = parseSmbConf(FIXTURE)
    assert.equal(global.workgroup, 'WORKGROUP')
    // cr3.shares H1: Samba's reader collapses a whitespace run to its first
    // character — testparm 4.25 prints `server string = Odd Whitespace Server`
    // for this line, so the read model says what Samba serves.
    assert.equal(global.serverString, 'Odd Whitespace Server')
    assert.deepEqual(global.interfaces, ['lo', 'eth0', '10.0.0.0/24'])
    assert.equal(global.bindInterfacesOnly, true)
  })

  it('lists all path-based shares (case/space-insensitive keys, alt spellings)', () => {
    const { shares } = parseSmbConf(FIXTURE)
    const names = shares.map(s => s.name).sort()
    assert.deepEqual(names, ['archive', 'media'])

    const media = shares.find(s => s.name === 'media')!
    assert.equal(media.path, '/tank/media')
    assert.equal(media.comment, 'Media library')
    assert.equal(media.browseable, true) // "Browseable = Yes"
    assert.equal(media.readOnly, false) // "Read Only = No"
    assert.equal(media.guestOk, false) // absent → default no
    // valid users spans a line continuation.
    assert.deepEqual(media.validUsers, ['alice', 'bob', '@staff'])

    const archive = shares.find(s => s.name === 'archive')!
    assert.equal(archive.browseable, false) // "browsable = no" (alt spelling)
    assert.equal(archive.readOnly, true)
    assert.deepEqual(archive.hostsAllow, ['10.0.0.0/24', '192.168.1.'])
  })

  it('getShare / hasShare are case-insensitive', () => {
    assert.equal(hasShare(FIXTURE, 'MEDIA'), true)
    assert.equal(hasShare(FIXTURE, 'nope'), false)
    assert.equal(hasShare(FIXTURE, 'global'), false) // global is not a share
    assert.equal(getShare(FIXTURE, 'Archive')!.path, '/tank/archive')
    assert.equal(getShare(FIXTURE, 'global'), null)
  })

  it('normalizeKey folds case and whitespace', () => {
    assert.equal(normalizeKey('Read Only'), 'readonly')
    assert.equal(normalizeKey('read only'), 'readonly')
    assert.equal(normalizeKey('readonly'), 'readonly')
    assert.equal(normalizeKey('  Guest   OK '), 'guestok')
  })
})

// own.5 c: one answer to "does a section of this name exist". The table runs
// the OLD `getShare`/`hasShare` expectations over every shape beside the new
// three-code answer — the views changed, the behaviour did not.
describe('smbSection — a managed share, a pathless section, or absent (own.5 c)', () => {
  // The own.5 c defect input: Debian's default smb.conf holds such sections.
  const PATHLESS = '[global]\n\tworkgroup = W\n[printers]\n\tprintable = yes\n'

  interface SectionCase {
    name: string
    ask: string
    text: string
    code: SmbSection['code']
    /** The section name as written in the file (the first of a merged service). */
    written: string | null
    /** null: the door finds no path-based share — the old `getShare` null. */
    path: string | null
    /** The old `hasShare` answer. */
    has: boolean
  }

  const cases: SectionCase[] = [
    { name: 'a normal share', ask: 'media', text: FIXTURE, code: 'share', written: 'media', path: '/tank/media', has: true },
    { name: 'a pathless section', ask: 'printers', text: PATHLESS, code: 'no-path', written: 'printers', path: null, has: true },
    { name: 'an absent name', ask: 'nope', text: FIXTURE, code: 'absent', written: null, path: null, has: false },
    { name: 'global is not a share', ask: 'global', text: FIXTURE, code: 'absent', written: null, path: null, has: false },
    { name: '[ GLOBAL ] asked spelled loud', ask: 'GLOBAL', text: '[ GLOBAL ]\n\tworkgroup = W\n', code: 'absent', written: null, path: null, has: false },
    { name: '[ GLOBAL ] asked with the spaces', ask: ' Global ', text: '[ GLOBAL ]\n\tworkgroup = W\n', code: 'absent', written: null, path: null, has: false },
    // The fold is case- and whitespace-RUN-blind; a space is part of the
    // name, so `public` is a service of its own beside `pub lic`.
    { name: '[pub lic] asked as public is a different name', ask: 'public', text: '[global]\n\n[pub lic]\n\tpath = /tank/pub\n', code: 'absent', written: null, path: null, has: false },
    { name: '[pub lic] asked as PUB  LIC (case and a whitespace run)', ask: 'PUB  LIC', text: '[pub lic]\n\tpath = /tank/pub\n', code: 'share', written: 'pub lic', path: '/tank/pub', has: true },
    { name: 'a pathless [pub lic] names itself as written', ask: 'PUB LIC', text: '[pub lic]\n\tcomment = an operator keeps this\n', code: 'no-path', written: 'pub lic', path: null, has: true },
    { name: 'one service written twice, the path in the second', ask: 'x', text: '[x]\n\tcomment = first\n[x]\n\tpath = /tank/x\n', code: 'share', written: 'x', path: '/tank/x', has: true },
    { name: 'one service written twice, the path in the first', ask: 'Y', text: '[y]\n\tpath = /tank/y\n[Y]\n\tcomment = second\n', code: 'share', written: 'y', path: '/tank/y', has: true },
  ]

  for (const c of cases) {
    it(c.name, () => {
      const section = smbSection(c.text, c.ask)
      assert.equal(section.code, c.code)
      if (section.code === 'no-path')
        assert.equal(section.name, c.written, 'the name as written in the file, not as asked')
      const share = getShare(c.text, c.ask)
      if (c.path === null) {
        assert.equal(share, null, 'getShare: the old null for anything that is not a managed share')
      }
      else {
        assert.equal(share!.name, c.written)
        assert.equal(share!.path, c.path)
      }
      assert.equal(hasShare(c.text, c.ask), c.has)
    })
  }

  it('a pathless section stays out of the share list (the list does not show it)', () => {
    assert.deepEqual(parseSmbConf(PATHLESS).shares, [])
  })
})

describe('addShare — appends only, existing bytes untouched', () => {
  it('leaves all prior content byte-identical and appends the new stanza', () => {
    const next = addShare(FIXTURE, {
      name: 'photos',
      path: '/tank/photos',
      comment: 'Family photos',
    })
    assert.ok(next.startsWith(FIXTURE), 'existing content must be a verbatim prefix')
    const appended = next.slice(FIXTURE.length)
    assert.equal(appended, [
      '',
      '[photos]',
      '\tpath = /tank/photos',
      '\tcomment = Family photos',
      '\tbrowseable = yes',
      '\tread only = no',
      '\tguest ok = no',
      '\tinherit acls = yes',
      '\tcreate mask = 0664',
      '\tdirectory mask = 0775',
      '',
    ].join('\n'))
    // And the new share round-trips through the typed model.
    const share = getShare(next, 'photos')!
    assert.equal(share.path, '/tank/photos')
    assert.equal(share.readOnly, false)
  })

  it('writes explicit lists and non-default booleans', () => {
    const next = addShare('', {
      name: 'secure',
      path: '/tank/secure',
      readOnly: true,
      guestOk: false,
      validUsers: ['alice', '@admins'],
      hostsAllow: ['10.0.0.0/8'],
    })
    const share = getShare(next, 'secure')!
    assert.equal(share.readOnly, true)
    assert.deepEqual(share.validUsers, ['alice', '@admins'])
    assert.deepEqual(share.hostsAllow, ['10.0.0.0/8'])
  })
})

describe('the grant parameters — what one user saves over SMB the others can change (live proof 0.4.3 F2, re-proof RF1)', () => {
  const GRANT_LINES = ['\tinherit acls = yes', '\tcreate mask = 0664', '\tdirectory mask = 0775']

  it('a created stanza always carries inherit acls, create mask 0664 and directory mask 0775, in that order after guest ok', () => {
    for (const req of [
      { name: 'plain', path: '/tank/plain' },
      { name: 'ro', path: '/tank/ro', readOnly: true, validUsers: ['alice'] },
      { name: 'pub', path: '/tank/pub', guestOk: true },
    ]) {
      const lines = addShare('', req).split('\n')
      const at = lines.findIndex(l => l.startsWith('\tguest ok = '))
      assert.deepEqual(lines.slice(at + 1, at + 4), GRANT_LINES, `${req.name}: ${lines.join('\n')}`)
    }
  })

  it('an edit with a grant adds all three to a stanza that lacks them, after its last line, touching nothing else', () => {
    const text = ['[global]', '\tworkgroup = WG', '', '[media]', '\tpath = /tank/media', '\tvalid users = alice', '', '[next]', '\tpath = /tank/next', ''].join('\n')
    const next = addMissingGrantParams(text, 'media')
    assert.equal(next, ['[global]', '\tworkgroup = WG', '', '[media]', '\tpath = /tank/media', '\tvalid users = alice', ...GRANT_LINES, '', '[next]', '\tpath = /tank/next', ''].join('\n'))
  })

  it('an edit with a grant leaves an explicit inherit acls = no alone (any spelling) and adds only the two masks', () => {
    for (const line of ['\tinherit acls = no', '\tInherit ACLs = No', '\tinheritacls = false']) {
      const text = ['[media]', '\tpath = /tank/media', line, '\tvalid users = alice', ''].join('\n')
      assert.equal(addMissingGrantParams(text, 'media'), ['[media]', '\tpath = /tank/media', line, '\tvalid users = alice', '\tcreate mask = 0664', '\tdirectory mask = 0775', ''].join('\n'), line)
    }
  })

  it('an edit with a grant never touches a mask the operator set (any spelling) and adds only what is missing', () => {
    // `create mode` is Samba's synonym of `create mask`: it stands, and only `directory mask` is added.
    const createMode = ['[media]', '\tpath = /tank/media', '\tinherit acls = no', '\tcreate mode = 0700', '\tvalid users = alice', ''].join('\n')
    assert.equal(addMissingGrantParams(createMode, 'media'), ['[media]', '\tpath = /tank/media', '\tinherit acls = no', '\tcreate mode = 0700', '\tvalid users = alice', '\tdirectory mask = 0775', ''].join('\n'))
    // `directory mode` is the synonym of `directory mask`; spacing and case fold like every parameter.
    const dirMode = ['[media]', '\tpath = /tank/media', '\tDirectory Mode = 0700', '\tcreatemask = 0600', ''].join('\n')
    assert.equal(addMissingGrantParams(dirMode, 'media'), ['[media]', '\tpath = /tank/media', '\tDirectory Mode = 0700', '\tcreatemask = 0600', '\tinherit acls = yes', ''].join('\n'))
  })

  it('a stanza that defines all three, whatever the values, is returned byte-identical', () => {
    for (const body of [
      ['\tinherit acls = yes', '\tcreate mask = 0664', '\tdirectory mask = 0775'],
      ['\tinherit acls = no', '\tcreate mode = 0744', '\tdirectory mode = 0755'],
    ]) {
      const text = ['[media]', '\tpath = /tank/media', ...body, '\tvalid users = alice', '', '[next]', '\tpath = /tank/next', ''].join('\n')
      assert.equal(addMissingGrantParams(text, 'media'), text, body.join(' | '))
    }
  })

  it('an edit without a grant leaves a stanza lacking the three byte-identical', () => {
    const text = ['[media]', '\tpath = /tank/media', '\tread only = no', '\tvalid users = alice', ''].join('\n')
    // updateShare is the whole of a grant-less edit: it never adds the keys.
    assert.equal(updateShare(text, 'media', { readOnly: false, validUsers: ['alice'] }), text)
    const commented = updateShare(text, 'media', { comment: 'Media' })
    for (const key of ['inherit acls', 'create mask', 'directory mask'])
      assert.equal(commented.includes(key), false, key)
  })

  it('addMissingGrantParams never conjures a share or edits [global]', () => {
    const text = ['[global]', '\tworkgroup = WG', ''].join('\n')
    assert.equal(addMissingGrantParams(text, 'missing'), text)
    assert.equal(addMissingGrantParams(text, 'global'), text)
  })
})

describe('updateShare — changes ONLY the target key line', () => {
  it('rewrites a single value and leaves every other byte identical', () => {
    const next = updateShare(FIXTURE, 'media', { readOnly: true })
    const before = FIXTURE.split('\n')
    const after = next.split('\n')
    assert.equal(before.length, after.length, 'no lines added or removed')
    const changed = before.map((l, i) => [i, l, after[i]] as const).filter(([, b, a]) => b !== a)
    assert.equal(changed.length, 1, 'exactly one line changed')
    const [idx, oldLine, newLine] = changed[0]
    assert.equal(oldLine, '\tRead Only = No')
    // Only the value flips; the original key spelling + spacing are preserved.
    assert.equal(newLine, '\tRead Only = yes')
    assert.equal(after[idx - 1], before[idx - 1])
    assert.equal(after[idx + 1], before[idx + 1])
    assert.equal(getShare(next, 'media')!.readOnly, true)
  })

  it('adds a missing key inside the stanza without disturbing siblings', () => {
    const next = updateShare(FIXTURE, 'archive', { guestOk: true })
    assert.equal(getShare(next, 'archive')!.guestOk, true)
    // media + global are untouched.
    assert.equal(getShare(next, 'media')!.validUsers.join(' '), 'alice bob @staff')
    assert.equal(parseSmbConf(next).global.workgroup, 'WORKGROUP')
    // Only one line added, in the archive stanza.
    assert.equal(next.split('\n').length, FIXTURE.split('\n').length + 1)
  })

  it('removes a key when a list is set empty', () => {
    const next = updateShare(FIXTURE, 'media', { validUsers: [] })
    assert.deepEqual(getShare(next, 'media')!.validUsers, [])
    // The continuation line went too.
    assert.ok(!next.includes('@staff'))
  })

  it('is a no-op for an absent share', () => {
    assert.equal(updateShare(FIXTURE, 'nope', { readOnly: true }), FIXTURE)
  })
})

describe('removeShare — removes only that stanza', () => {
  it('drops the [media] stanza and keeps everything else byte-identical', () => {
    const next = removeShare(FIXTURE, 'media')
    assert.ok(!hasShare(next, 'media'))
    assert.ok(hasShare(next, 'archive'))
    // The other stanzas survive verbatim.
    assert.ok(next.includes('[global]'))
    assert.ok(next.includes('\tworkgroup = WORKGROUP'))
    assert.ok(next.includes('[archive]'))
    assert.ok(next.includes('\thosts allow = 10.0.0.0/24, 192.168.1.'))
    // Reconstruct the expectation: original minus the media block (header +
    // body + trailing blank up to the next header).
    const lines = FIXTURE.split('\n')
    const start = lines.indexOf('[media]')
    const end = lines.indexOf('[archive]')
    const expected = [...lines.slice(0, start), ...lines.slice(end)].join('\n')
    assert.equal(next, expected)
  })

  it('is a no-op for an absent share and refuses to remove [global]', () => {
    assert.equal(removeShare(FIXTURE, 'nope'), FIXTURE)
    assert.equal(removeShare(FIXTURE, 'global'), FIXTURE)
  })
})

describe('updateGlobal', () => {
  it('changes only the target [global] key line', () => {
    const next = updateGlobal(FIXTURE, { workgroup: 'ANASDOM' })
    const changed = FIXTURE.split('\n')
      .map((l, i) => [l, next.split('\n')[i]] as const)
      .filter(([b, a]) => b !== a)
    assert.equal(changed.length, 1)
    assert.equal(changed[0][0], '\tworkgroup = WORKGROUP')
    assert.equal(parseSmbConf(next).global.workgroup, 'ANASDOM')
  })

  it('serialises an interfaces list and preserves bind-interfaces-only', () => {
    const next = updateGlobal(FIXTURE, { interfaces: ['bond0', '10.1.0.0/16'] })
    assert.deepEqual(parseSmbConf(next).global.interfaces, ['bond0', '10.1.0.0/16'])
    assert.equal(parseSmbConf(next).global.bindInterfacesOnly, true)
  })

  it('creates a [global] section when none exists', () => {
    const noGlobal = '[media]\n\tpath = /tank/media\n'
    const next = updateGlobal(noGlobal, { workgroup: 'NEWDOM' })
    assert.equal(parseSmbConf(next).global.workgroup, 'NEWDOM')
    assert.ok(hasShare(next, 'media'), 'existing share survives')
    assert.equal(getShare(next, 'media')!.path, '/tank/media')
  })
})

// ============================================================================
// Issue #36 — a removal + an insert in ONE call must not leak into the NEXT
// stanza. Section spans are indexes into the line array: they go stale the
// moment a removal splices it, so the insert scan has to work from recomputed
// spans. The UI ALWAYS sends the full field set, so this shape is the norm,
// not an edge case.
// ============================================================================

/** Lines of `text` that are NOT part of `[name]`'s stanza, as a prefix/suffix pair. */
function outsideStanza(text: string, name: string): { prefix: string[], suffix: string[] } {
  const lines = text.split('\n')
  const start = lines.findIndex(l => l.trim().toLowerCase() === `[${name.toLowerCase()}]`)
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\[.+\]\s*$/.test(lines[i].trim())) {
      end = i
      break
    }
  }
  return { prefix: lines.slice(0, start), suffix: lines.slice(end) }
}

/** Assert nothing outside `[name]` moved a byte. */
function assertOnlyStanzaTouched(before: string, after: string, name: string): void {
  const { prefix, suffix } = outsideStanza(before, name)
  const got = after.split('\n')
  assert.deepEqual(got.slice(0, prefix.length), prefix, `lines before [${name}] changed`)
  assert.deepEqual(got.slice(got.length - suffix.length), suffix, `lines after [${name}] changed`)
}

describe('updateShare — removal + insert in one call (issue #36)', () => {
  const THREE = [
    '# preamble',
    '',
    '[global]',
    '\tworkgroup = WORKGROUP',
    '',
    '[media]',
    '\tpath = /tank/media',
    '\tvalid users = alice bob',
    '',
    '[archive]',
    '\tpath = /tank/archive',
    '\thosts allow = 10.0.0.0/24',
    '',
  ].join('\n')

  it('writes the inserted directive into the EDITED stanza, not the next one', () => {
    // Removal (valid users cleared) + insert (guest ok absent) in one call.
    const next = updateShare(THREE, 'media', { validUsers: [], guestOk: true })
    assert.equal(getShare(next, 'media')!.guestOk, true)
    assert.deepEqual(getShare(next, 'media')!.validUsers, [])
    // The neighbouring share did NOT get guest access.
    assert.equal(getShare(next, 'archive')!.guestOk, false)
    assert.deepEqual(getShare(next, 'archive')!.hostsAllow, ['10.0.0.0/24'])
    assertOnlyStanzaTouched(THREE, next, 'media')
  })

  it('handles the same shape on the LAST stanza (no crash past the end of file)', () => {
    const next = updateShare(THREE, 'archive', { hostsAllow: [], guestOk: true })
    assert.deepEqual(getShare(next, 'archive')!.hostsAllow, [])
    assert.equal(getShare(next, 'archive')!.guestOk, true)
    // media and global are untouched.
    assert.deepEqual(getShare(next, 'media')!.validUsers, ['alice', 'bob'])
    assert.equal(getShare(next, 'media')!.guestOk, false)
    assertOnlyStanzaTouched(THREE, next, 'archive')
  })

  it('handles the full field set the UI always sends (edit dialog shape)', () => {
    const next = updateShare(THREE, 'media', {
      path: '/tank/media',
      comment: '',
      browseable: true,
      readOnly: false,
      guestOk: true,
      validUsers: [],
      hostsAllow: [],
      hostsDeny: [],
    })
    const media = getShare(next, 'media')!
    assert.equal(media.guestOk, true)
    assert.equal(media.readOnly, false)
    assert.deepEqual(media.validUsers, [])
    // Nothing bled into [archive].
    assert.equal(getShare(next, 'archive')!.guestOk, false)
    assert.equal(getShare(next, 'archive')!.readOnly, true)
    assertOnlyStanzaTouched(THREE, next, 'media')
  })

  it('applies the SMB Settings shape to [global], not to the share below it', () => {
    // Removal (interfaces cleared) + insert (server string absent) in one call.
    const next = updateGlobal(THREE, {
      workgroup: 'ANASDOM',
      serverString: 'ANAS box',
      interfaces: [],
      bindInterfacesOnly: false,
    })
    const { global } = parseSmbConf(next)
    assert.equal(global.workgroup, 'ANASDOM')
    assert.equal(global.serverString, 'ANAS box')
    assert.deepEqual(global.interfaces, [])
    assert.equal(global.bindInterfacesOnly, false)
    // The shares below are untouched — no `server string` in [media].
    assert.equal(getShare(next, 'media')!.path, '/tank/media')
    assert.deepEqual(getShare(next, 'media')!.validUsers, ['alice', 'bob'])
    assertOnlyStanzaTouched(THREE, next, 'global')
  })

  it('handles the same shape on a last stanza with NO trailing newline', () => {
    const noTrailing = THREE.replace(/\n+$/, '')
    const next = updateShare(noTrailing, 'archive', { hostsAllow: [], guestOk: true })
    assert.deepEqual(getShare(next, 'archive')!.hostsAllow, [])
    assert.equal(getShare(next, 'archive')!.guestOk, true)
    assert.deepEqual(getShare(next, 'media')!.validUsers, ['alice', 'bob'])
  })

  it('handles a removal + insert on a [global] that is the LAST stanza', () => {
    const globalLast = [
      '[media]',
      '\tpath = /tank/media',
      '',
      '[global]',
      '\tinterfaces = lo eth0',
      '',
    ].join('\n')
    const next = updateGlobal(globalLast, { interfaces: [], workgroup: 'ANASDOM' })
    const { global } = parseSmbConf(next)
    assert.deepEqual(global.interfaces, [])
    assert.equal(global.workgroup, 'ANASDOM')
    assert.equal(getShare(next, 'media')!.path, '/tank/media')
    assertOnlyStanzaTouched(globalLast, next, 'global')
  })
})

// ============================================================================
// Issue #42 — honesty: blank means "not set" (remove the directive), and every
// documented Samba synonym spelling is editable in place.
// ============================================================================

describe('blank values remove the directive rather than write an empty one', () => {
  const STOCK = [
    '[global]',
    '\tlog level = 1',
    '',
    '[media]',
    '\tpath = /tank/media',
    '\tbrowseable = yes',
    '\tread only = no',
    '\tguest ok = no',
    '',
  ].join('\n')

  it('saving a stock [global] with blank workgroup / server string writes nothing', () => {
    const next = updateGlobal(STOCK, {
      workgroup: '',
      serverString: '',
      interfaces: [],
      bindInterfacesOnly: false,
    })
    assert.ok(!next.includes('workgroup ='), 'no empty workgroup directive')
    assert.ok(!next.includes('server string ='), 'no empty server string directive')
    // Only the explicit boolean is added; nothing else moves.
    assert.equal(parseSmbConf(next).global.workgroup, '')
    assert.equal(parseSmbConf(next).global.serverString, '')
  })

  it('clears an existing workgroup instead of leaving `workgroup = `', () => {
    const withWg = STOCK.replace('\tlog level = 1', '\tlog level = 1\n\tworkgroup = OLD')
    const next = updateGlobal(withWg, { workgroup: '' })
    assert.ok(!next.includes('workgroup'), 'the directive is gone, not blanked')
    assert.equal(parseSmbConf(next).global.workgroup, '')
  })

  it('a blank comment does not litter a commentless stanza', () => {
    const next = updateShare(STOCK, 'media', {
      path: '/tank/media',
      comment: '',
      browseable: true,
      readOnly: false,
      guestOk: false,
      validUsers: [],
      hostsAllow: [],
      hostsDeny: [],
    })
    assert.ok(!next.includes('comment'), 'no empty comment directive was injected')
    assert.equal(next, STOCK, 'an untouched save is byte-identical')
  })

  it('a blanked comment removes the existing comment line', () => {
    const withComment = STOCK.replace('\tpath = /tank/media', '\tcomment = Media library\n\tpath = /tank/media')
    const next = updateShare(withComment, 'media', { comment: '' })
    assert.equal(getShare(next, 'media')!.comment, null)
    assert.ok(!next.includes('Media library'))
    assert.ok(!next.includes('comment'))
  })

  it('createShare omits a blank comment', () => {
    const next = addShare('', { name: 'x', path: '/tank/x', comment: '   ' })
    assert.ok(!next.includes('comment'))
  })
})

describe('synonym spellings are read AND edited in place', () => {
  const SYNONYMS = [
    '[legacy]',
    '\tdirectory = /tank/legacy',
    '\tbrowsable = yes',
    '\twritable = yes',
    '\tpublic = yes',
    '\tallow hosts = 10.0.0.0/24',
    '\tdeny hosts = 1.2.3.4',
    '',
    '[after]',
    '\tpath = /tank/after',
    '',
  ].join('\n')

  it('reads every synonym', () => {
    const share = getShare(SYNONYMS, 'legacy')!
    assert.equal(share.path, '/tank/legacy')
    assert.equal(share.browseable, true)
    assert.equal(share.readOnly, false) // writable = yes
    assert.equal(share.guestOk, true) // public = yes
    assert.deepEqual(share.hostsAllow, ['10.0.0.0/24'])
    assert.deepEqual(share.hostsDeny, ['1.2.3.4'])
  })

  it('CLEARS hosts allow / hosts deny written as `allow hosts` / `deny hosts`', () => {
    const next = updateShare(SYNONYMS, 'legacy', { hostsAllow: [], hostsDeny: [] })
    assert.deepEqual(getShare(next, 'legacy')!.hostsAllow, [], 'allow hosts really cleared')
    assert.deepEqual(getShare(next, 'legacy')!.hostsDeny, [])
    assert.ok(!next.includes('allow hosts'))
    assert.ok(!next.includes('deny hosts'))
    assertOnlyStanzaTouched(SYNONYMS, next, 'legacy')
  })

  it('rewrites the alternate spelling in place instead of shadowing it', () => {
    const next = updateShare(SYNONYMS, 'legacy', { hostsAllow: ['192.168.1.0/24'] })
    assert.deepEqual(getShare(next, 'legacy')!.hostsAllow, ['192.168.1.0/24'])
    assert.ok(next.includes('\tallow hosts = 192.168.1.0/24'), 'the user\'s spelling survives')
    assert.ok(!next.includes('hosts allow'), 'no duplicate canonical line')
  })

  it('flips an INVERTED synonym (`writable`) in its own sense', () => {
    const next = updateShare(SYNONYMS, 'legacy', { readOnly: true })
    assert.equal(getShare(next, 'legacy')!.readOnly, true)
    assert.ok(next.includes('\twritable = no'), 'writes the inverse spelling in place')
    assert.ok(!next.includes('read only'), 'no contradictory second directive')
  })

  it('edits `directory`, `browsable` and `public` in place', () => {
    const next = updateShare(SYNONYMS, 'legacy', {
      path: '/tank/moved',
      browseable: false,
      guestOk: false,
    })
    const share = getShare(next, 'legacy')!
    assert.equal(share.path, '/tank/moved')
    assert.equal(share.browseable, false)
    assert.equal(share.guestOk, false)
    assert.ok(next.includes('\tdirectory = /tank/moved'))
    assert.ok(next.includes('\tbrowsable = no'))
    assert.ok(next.includes('\tpublic = no'))
    assert.equal(next.split('\n').length, SYNONYMS.split('\n').length, 'no lines added')
  })

  it('removes EVERY definition when a list is cleared (both spellings)', () => {
    const doubled = [
      '[dup]',
      '\tpath = /tank/dup',
      '\thosts allow = 10.0.0.0/24',
      '\tallow hosts = 192.168.1.0/24',
      '',
    ].join('\n')
    const next = updateShare(doubled, 'dup', { hostsAllow: [] })
    assert.deepEqual(getShare(next, 'dup')!.hostsAllow, [], 'no earlier definition survives')
    assert.ok(!next.includes('10.0.0.0/24'))
    assert.ok(!next.includes('192.168.1.0/24'))
  })

  it('the LAST definition wins, as Samba does', () => {
    const contradictory = [
      '[mixed]',
      '\tpath = /tank/mixed',
      '\tread only = yes',
      '\twriteable = yes',
      '',
    ].join('\n')
    assert.equal(getShare(contradictory, 'mixed')!.readOnly, false, 'writeable = yes came last')
  })
})

// ============================================================================
// Class guards — the property-style matrix and the byte-identical round-trip.
// These are what keep the whole family of "edit wrote somewhere it shouldn't"
// bugs from coming back in a shape nobody wrote a case for.
// ============================================================================

/** Stanza bodies covering canonical, synonym, sparse and gnarly spellings. */
const STANZA_BODIES: { label: string, lines: string[] }[] = [
  {
    label: 'canonical',
    lines: [
      '\tpath = /tank/target',
      '\tcomment = Target share',
      '\tbrowseable = yes',
      '\tread only = no',
      '\tguest ok = no',
      '\tvalid users = alice bob',
      '\thosts allow = 10.0.0.0/24',
      '\thosts deny = 1.2.3.4',
    ],
  },
  {
    label: 'synonym spellings',
    lines: [
      '\tdirectory = /tank/target',
      '\tcomment = Target share',
      '\tbrowsable = no',
      '\twritable = yes',
      '\tpublic = yes',
      '\tallow hosts = 10.0.0.0/24',
      '\tdeny hosts = 1.2.3.4',
    ],
  },
  {
    label: 'sparse (path only)',
    lines: ['\tpath = /tank/target'],
  },
  {
    label: 'odd whitespace, mixed case, continuation, comment, blank line',
    lines: [
      '   Path   =   /tank/target',
      '\t# hand-written note',
      '\tRead Only= No',
      '',
      '\tvalid users = alice bob \\',
      '\t\t@staff',
      '\t; a semicolon comment',
    ],
  },
]

/** Edit shapes: removals only, inserts only, combined, and the full UI set. */
const EDIT_SHAPES: { label: string, req: UpdateSmbShareRequest }[] = [
  { label: 'removals only', req: { validUsers: [], hostsAllow: [], hostsDeny: [], comment: '' } },
  { label: 'inserts only', req: { guestOk: true, hostsDeny: ['9.9.9.9'] } },
  { label: 'combined removal + insert', req: { validUsers: [], guestOk: true } },
  { label: 'single value change', req: { readOnly: true } },
  {
    label: 'full UI field set',
    req: {
      path: '/tank/moved',
      comment: 'Edited',
      browseable: false,
      readOnly: true,
      guestOk: true,
      validUsers: ['carol'],
      hostsAllow: [],
      hostsDeny: [],
    },
  },
  { label: 'no-op (same values, blank comment)', req: { comment: '' } },
]

/** The share state an edit asks for, applied to the state it started from. */
function requestedState(before: SmbShare, req: UpdateSmbShareRequest): SmbShare {
  const comment = req.comment === undefined
    ? before.comment
    : (req.comment.trim() === '' ? null : req.comment)
  return {
    ...before,
    path: req.path ?? before.path,
    comment,
    browseable: req.browseable ?? before.browseable,
    readOnly: req.readOnly ?? before.readOnly,
    guestOk: req.guestOk ?? before.guestOk,
    validUsers: req.validUsers ?? before.validUsers,
    hostsAllow: req.hostsAllow ?? before.hostsAllow,
    hostsDeny: req.hostsDeny ?? before.hostsDeny,
  }
}

/** Build a file with `[target]` at the given position among real neighbours. */
function buildConf(body: string[], position: 'first' | 'middle' | 'last'): string {
  const target = ['[target]', ...body, '']
  const before = ['[before]', '\tpath = /tank/before', '\tvalid users = dave', '\thosts allow = 172.16.0.0/12', '']
  const after = ['[after]', '\tpath = /tank/after', '\tguest ok = no', '']
  const head = ['# a file that was here before ANAS', '', '[global]', '\tworkgroup = WORKGROUP', '\tlog level = 3', '']
  const stanzas = position === 'first'
    ? [...target, ...before, ...after]
    : position === 'middle'
      ? [...before, ...target, ...after]
      : [...before, ...after, ...target]
  return [...head, ...stanzas].join('\n')
}

describe('class guard — every write lands inside its own section', () => {
  for (const body of STANZA_BODIES) {
    for (const shape of EDIT_SHAPES) {
      for (const position of ['first', 'middle', 'last'] as const) {
        it(`${body.label} / ${shape.label} / ${position} stanza`, () => {
          const text = buildConf(body.lines, position)
          const beforeView = parseSmbConf(text)
          const beforeTarget = beforeView.shares.find(s => s.name === 'target')!
          const next = updateShare(text, 'target', shape.req)

          // 1. Nothing outside the [target] stanza moved a byte.
          assertOnlyStanzaTouched(text, next, 'target')

          // 2. Re-parsing yields EXACTLY the requested state.
          assert.deepEqual(getShare(next, 'target'), requestedState(beforeTarget, shape.req))

          // 3. Every neighbour — and [global] — reads back unchanged.
          const nextView = parseSmbConf(next)
          assert.deepEqual(nextView.global, beforeView.global)
          for (const name of ['before', 'after']) {
            assert.deepEqual(
              nextView.shares.find(s => s.name === name),
              beforeView.shares.find(s => s.name === name),
              `[${name}] changed`,
            )
          }

          // 4. The file still round-trips (no structural damage).
          assert.equal(serializeDoc(parseDoc(next)), next)
        })
      }
    }
  }
})

describe('class guard — an untouched save is byte-identical', () => {
  for (const body of STANZA_BODIES) {
    for (const position of ['first', 'middle', 'last'] as const) {
      it(`${body.label} / ${position} stanza round-trips its own state`, () => {
        const text = buildConf(body.lines, position)
        const share = getShare(text, 'target')!
        // Exactly what the UI submits after opening the edit dialog and
        // pressing Save without changing anything.
        const next = updateShare(text, 'target', {
          path: share.path,
          comment: share.comment ?? '',
          browseable: share.browseable,
          readOnly: share.readOnly,
          guestOk: share.guestOk,
          validUsers: share.validUsers,
          hostsAllow: share.hostsAllow,
          hostsDeny: share.hostsDeny,
        })
        assert.equal(next, text, 'saving the parsed state changed the file')
      })
    }
  }

  it('an untouched SMB Settings save leaves [global] byte-identical', () => {
    const { global } = parseSmbConf(FIXTURE)
    const next = updateGlobal(FIXTURE, {
      workgroup: global.workgroup,
      serverString: global.serverString,
      interfaces: global.interfaces,
      bindInterfacesOnly: global.bindInterfacesOnly,
    })
    assert.equal(next, FIXTURE)
  })

  it('an untouched save of the torture fixture leaves every share byte-identical', () => {
    let text = FIXTURE
    for (const share of parseSmbConf(FIXTURE).shares) {
      text = updateShare(text, share.name, {
        path: share.path,
        comment: share.comment ?? '',
        browseable: share.browseable,
        readOnly: share.readOnly,
        guestOk: share.guestOk,
        validUsers: share.validUsers,
        hostsAllow: share.hostsAllow,
        hostsDeny: share.hostsDeny,
      })
    }
    assert.equal(text, FIXTURE)
  })
})

// ============================================================================
// Self-service features (smbsvc.1–3): the `vfs objects` composer, the managed
// feature keys, the recycle purge marker, and custom-line detection. DESIGN
// "Self-service on SMB shares" — one composer for all three features, the
// stanza is the only store.
// ============================================================================

/** A plain two-share config nothing in these tests touches but [media]. */
const SS_BASE = [
  '[global]',
  '\tworkgroup = WORKGROUP',
  '',
  '[media]',
  '\tpath = /tank/media',
  '\tread only = no',
  '',
  '[archive]',
  '\tpath = /tank/archive',
  '\tread only = yes',
  '',
].join('\n')

const PV_ZFS = { bucket: 'hourly', snapdir: '.zfs/snapshot', snapdirseverywhere: true }
const PV_AHR = { bucket: 'daily', snapdir: '/mnt/anas-ahr-snapshots/tank', snapdirseverywhere: false }

function stanzaOf(text: string, name: string): string {
  const start = text.indexOf(`[${name}]`)
  const rest = text.slice(start)
  const nextSection = rest.slice(1).search(/\n\[/)
  return nextSection === -1 ? rest : rest.slice(0, nextSection + 1)
}

describe('vfs objects composer (smbsvc.1–3)', () => {
  // Every subset of the three features → the ground-truthed module order
  // (catia/fruit/streams_xattr ride together; shadow_copy2 then recycle).
  const CASES: { label: string, pv: boolean, rc: boolean, tm: boolean, want: string | null }[] = [
    { label: 'no feature on', pv: false, rc: false, tm: false, want: null },
    { label: 'timeMachine only', pv: false, rc: false, tm: true, want: 'catia fruit streams_xattr' },
    { label: 'previousVersions only', pv: true, rc: false, tm: false, want: 'shadow_copy2' },
    { label: 'recycle only', pv: false, rc: true, tm: false, want: 'recycle' },
    { label: 'previousVersions + recycle', pv: true, rc: true, tm: false, want: 'shadow_copy2 recycle' },
    { label: 'timeMachine + previousVersions', pv: true, rc: false, tm: true, want: 'catia fruit streams_xattr shadow_copy2' },
    { label: 'timeMachine + recycle', pv: false, rc: true, tm: true, want: 'catia fruit streams_xattr recycle' },
    { label: 'all three', pv: true, rc: true, tm: true, want: 'catia fruit streams_xattr shadow_copy2 recycle' },
  ]

  for (const c of CASES) {
    it(`${c.label} → ${c.want ?? '(line removed)'}`, () => {
      assert.equal(composeVfsObjects({ previousVersions: c.pv, recycle: c.rc, timeMachine: c.tm }), c.want)
    })
  }
})

describe('shadow:format ↔ bucket (smbsvc.1)', () => {
  it('round-trips every retention bucket', () => {
    for (const bucket of ['frequently', 'hourly', 'daily', 'weekly', 'monthly', 'yearly'])
      assert.equal(parseShadowFormatBucket(shadowFormatFor(bucket)), bucket)
  })

  it('rejects foreign formats and unknown buckets', () => {
    assert.equal(parseShadowFormatBucket('%Y-%m-%d'), null)
    assert.equal(parseShadowFormatBucket('anas-hourly-20260922T000000Z'), null)
    assert.equal(parseShadowFormatBucket('anas-minutely-%Y-%m-%dT%H%M%SZ'), null)
    assert.equal(parseShadowFormatBucket('anas-hourly-%Y-%m-%dT%H%M%SZ extra'), null)
  })
})

describe('managed self-service keys (smbsvc.1)', () => {
  it('enabling Previous Versions on a ZFS share writes the composer line + full key set', () => {
    const next = updateShare(SS_BASE, 'media', {}, { previousVersions: PV_ZFS })
    const stanza = stanzaOf(next, 'media')
    assert.match(stanza, /\tvfs objects = shadow_copy2\n/)
    assert.match(stanza, /\tshadow:format = anas-hourly-%Y-%m-%dT%H%M%SZ\n/)
    assert.match(stanza, /\tshadow:snapdir = \.zfs\/snapshot\n/)
    assert.match(stanza, /\tshadow:snapdirseverywhere = yes\n/)
    assert.match(stanza, /\tshadow:localtime = no\n/)
    assert.match(stanza, /\tshadow:sort = desc\n/)
    // The read model derives the feature FROM the stanza.
    const share = getShare(next, 'media')!
    assert.deepEqual(share.previousVersions, { bucket: 'hourly' })
    assert.deepEqual(share.vfsObjects, ['shadow_copy2'])
    assert.equal(hasCustomVfsObjects(share), false)
    // Every other byte (the [archive] stanza included) is untouched.
    assert.ok(next.endsWith(SS_BASE.slice(SS_BASE.indexOf('[archive]'))))
  })

  it('the AHR shape writes the absolute snapdir and NO snapdirseverywhere = yes', () => {
    const next = updateShare(SS_BASE, 'media', {}, { previousVersions: PV_AHR })
    const stanza = stanzaOf(next, 'media')
    assert.match(stanza, /\tshadow:snapdir = \/mnt\/anas-ahr-snapshots\/tank\n/)
    assert.match(stanza, /\tshadow:snapdirseverywhere = no\n/)
    assert.deepEqual(getShare(next, 'media')!.previousVersions, { bucket: 'daily' })
  })

  it('re-enabling with the same values is byte-identical (no-op save)', () => {
    const enabled = updateShare(SS_BASE, 'media', {}, { previousVersions: PV_ZFS })
    const again = updateShare(enabled, 'media', {}, { previousVersions: PV_ZFS })
    assert.equal(again, enabled)
  })

  it('a full-field save on an enabled share leaves the file byte-identical', () => {
    const enabled = updateShare(SS_BASE, 'media', {}, { previousVersions: PV_ZFS, recycle: { purgeDays: 30 } })
    const share = getShare(enabled, 'media')!
    const next = updateShare(enabled, 'media', {
      path: share.path,
      comment: share.comment ?? '',
      browseable: share.browseable,
      readOnly: share.readOnly,
      guestOk: share.guestOk,
      validUsers: share.validUsers,
      hostsAllow: share.hostsAllow,
      hostsDeny: share.hostsDeny,
    })
    assert.equal(next, enabled)
  })

  it('stacking: enabling recycle on a previousVersions share composes BOTH modules in order', () => {
    const enabled = updateShare(SS_BASE, 'media', {}, { previousVersions: PV_ZFS })
    const both = updateShare(enabled, 'media', {}, { recycle: { purgeDays: 14 } })
    const stanza = stanzaOf(both, 'media')
    assert.match(stanza, /\tvfs objects = shadow_copy2 recycle\n/)
    // The shadow keys survive untouched.
    assert.match(stanza, /\tshadow:format = anas-hourly-%Y-%m-%dT%H%M%SZ\n/)
    assert.deepEqual(getShare(both, 'media')!.vfsObjects, ['shadow_copy2', 'recycle'])
  })

  it('disabling the last feature removes the composed line and the feature keys', () => {
    const enabled = updateShare(SS_BASE, 'media', {}, { previousVersions: PV_ZFS })
    const off = updateShare(enabled, 'media', {}, { previousVersions: null })
    const stanza = stanzaOf(off, 'media')
    assert.ok(!stanza.includes('vfs objects'), 'the composed line is gone')
    assert.ok(!stanza.includes('shadow:'), 'the shadow keys are gone')
    assert.equal(getShare(off, 'media')!.previousVersions, undefined)
    // The untouched parts of the stanza stay put.
    assert.match(stanza, /\tpath = \/tank\/media\n/)
    assert.match(stanza, /\tread only = no\n/)
  })

  it('a CLEAR against a feature that never read as on leaves a foreign stanza untouched', () => {
    // A hand-made stanza: the module is there, the format is NOT ANAS's — the
    // feature does not read as on, so a disable request must not strip keys
    // ANAS never wrote (guest philosophy, Principle 12).
    const foreign = SS_BASE.replace('\tpath = /tank/media\n', '\tpath = /tank/media\n\tvfs objects = shadow_copy2\n\tshadow:format = %Y%m%d\n')
    const next = updateShare(foreign, 'media', {}, { previousVersions: null })
    assert.equal(next, foreign)
    assert.equal(hasCustomVfsObjects(getShare(next, 'media')!), true)
  })

  it('enabling on a custom line throws the refusal sentence', () => {
    const foreign = SS_BASE.replace('\tpath = /tank/media\n', '\tpath = /tank/media\n\tvfs objects = vfs_fruit_extras\n')
    assert.throws(() => updateShare(foreign, 'media', {}, { previousVersions: PV_ZFS }), (err: Error) => {
      return err.message === customVfsRefusal('media')
    })
    assert.equal(customVfsRefusal('media'), 'share \'media\' has a custom vfs objects line — remove it before enabling self-service features')
  })

  it('addShare writes the full self-service stanza at create time', () => {
    const text = addShare('', {
      name: 'photos',
      path: '/tank/photos',
      browseable: true,
      readOnly: false,
      guestOk: false,
      validUsers: [],
      hostsAllow: [],
      hostsDeny: [],
    }, { previousVersions: PV_ZFS })
    assert.equal(text, [
      '[photos]',
      '\tpath = /tank/photos',
      '\tbrowseable = yes',
      '\tread only = no',
      '\tguest ok = no',
      '\tinherit acls = yes',
      '\tcreate mask = 0664',
      '\tdirectory mask = 0775',
      '\tvfs objects = shadow_copy2',
      '\tshadow:format = anas-hourly-%Y-%m-%dT%H%M%SZ',
      '\tshadow:snapdir = .zfs/snapshot',
      '\tshadow:snapdirseverywhere = yes',
      '\tshadow:localtime = no',
      '\tshadow:sort = desc',
      '',
    ].join('\n'))
  })
})

describe('the recycle purge marker (smbsvc.2 keys, smbsvc.1 contract)', () => {
  it('enabling recycle writes the marker with the purge age; never is `never`', () => {
    const withDays = updateShare(SS_BASE, 'media', {}, { recycle: { purgeDays: 14 } })
    assert.match(stanzaOf(withDays, 'media'), /^\t# anas:recycle-purge-days = 14$/m)
    const never = updateShare(SS_BASE, 'media', {}, { recycle: { purgeDays: null } })
    assert.match(stanzaOf(never, 'media'), /^\t# anas:recycle-purge-days = never$/m)
    assert.deepEqual(getShare(never, 'media')!.recycle, { purgeDays: null })
    assert.deepEqual(getShare(withDays, 'media')!.recycle, { purgeDays: 14 })
  })

  it('an existing marker is preserved verbatim on an unrelated edit', () => {
    const enabled = updateShare(SS_BASE, 'media', {}, { recycle: { purgeDays: 30 } })
    const edited = updateShare(enabled, 'media', { comment: 'new comment' })
    assert.ok(edited.includes('\tcomment = new comment\n'))
    assert.ok(edited.includes('\t# anas:recycle-purge-days = 30\n'), 'marker line untouched, indent kept')
    assert.equal(edited.split('anas:recycle-purge-days').length, 2)
  })

  it('the marker is rewritten ONLY when the value changes', () => {
    const enabled = updateShare(SS_BASE, 'media', {}, { recycle: { purgeDays: 30 } })
    const same = updateShare(enabled, 'media', {}, { recycle: { purgeDays: 30 } })
    assert.equal(same, enabled, 'same age → byte-identical')
    const changed = updateShare(enabled, 'media', {}, { recycle: { purgeDays: 90 } })
    assert.match(stanzaOf(changed, 'media'), /^\t# anas:recycle-purge-days = 90$/m)
    assert.ok(!changed.includes('= 30'), 'the old age is gone')
  })

  it('turning recycle off removes the marker; the feature keys go with it', () => {
    const enabled = updateShare(SS_BASE, 'media', {}, { recycle: { purgeDays: 30 } })
    const off = updateShare(enabled, 'media', {}, { recycle: null })
    const stanza = stanzaOf(off, 'media')
    assert.ok(!stanza.includes('recycle:'), 'the recycle keys are gone')
    assert.ok(!stanza.includes('anas:recycle-purge-days'), 'the marker is gone')
    assert.ok(!stanza.includes('vfs objects'), 'the composed line is gone (last feature off)')
    assert.equal(getShare(off, 'media')!.recycle, undefined)
  })

  it('a marker outside the policy values reads as custom, never as a purge age', () => {
    const foreign = SS_BASE.replace('\tpath = /tank/media\n', '\tpath = /tank/media\n\tvfs objects = recycle\n\trecycle:repository = #recycle\n\trecycle:keeptree = yes\n\trecycle:versions = yes\n\trecycle:touch = yes\n\t# anas:recycle-purge-days = 45\n')
    const share = getShare(foreign, 'media')!
    assert.equal(share.recycle, undefined)
    assert.equal(hasCustomVfsObjects(share), true)
  })
})

describe('hasCustomVfsObjects (smbsvc.1)', () => {
  it('a share with no vfs objects line is never custom', () => {
    assert.equal(hasCustomVfsObjects(getShare(SS_BASE, 'media')!), false)
  })

  it('a fully composer-written stanza is not custom', () => {
    const enabled = updateShare(SS_BASE, 'media', {}, { previousVersions: PV_ZFS, recycle: { purgeDays: 7 }, timeMachine: { maxSize: 536_870_912_000 } })
    const share = getShare(enabled, 'media')!
    assert.deepEqual(share.vfsObjects, ['catia', 'fruit', 'streams_xattr', 'shadow_copy2', 'recycle'])
    assert.deepEqual(share.timeMachine, { maxSize: 536_870_912_000 })
    assert.equal(hasCustomVfsObjects(share), false)
  })

  it('a foreign module makes the line custom', () => {
    const foreign = SS_BASE.replace('\tpath = /tank/media\n', '\tpath = /tank/media\n\tvfs objects = shadow_copy2 audit_pvfs\n\tshadow:format = %Y%m%d\n')
    assert.equal(hasCustomVfsObjects(getShare(foreign, 'media')!), true)
  })

  it('the right modules with an INCOMPLETE key set reads custom', () => {
    // shadow_copy2 without the managed companions: ANAS did not write this.
    const partial = SS_BASE.replace('\tpath = /tank/media\n', '\tpath = /tank/media\n\tvfs objects = shadow_copy2\n\tshadow:format = anas-daily-%Y-%m-%dT%H%M%SZ\n')
    assert.equal(hasCustomVfsObjects(getShare(partial, 'media')!), true)
  })

  it('the right modules with ANAS keys but a foreign spelling order reads custom', () => {
    const enabled = updateShare(SS_BASE, 'media', {}, { previousVersions: PV_ZFS, recycle: { purgeDays: 7 } })
    const reordered = enabled.replace('vfs objects = shadow_copy2 recycle', 'vfs objects = recycle shadow_copy2')
    assert.equal(hasCustomVfsObjects(getShare(reordered, 'media')!), true)
  })

  it('recycle keys with no marker reads custom (the runner would never purge it)', () => {
    const noMarker = SS_BASE.replace('\tpath = /tank/media\n', '\tpath = /tank/media\n\tvfs objects = recycle\n\trecycle:repository = #recycle\n\trecycle:keeptree = yes\n\trecycle:versions = yes\n\trecycle:touch = yes\n')
    assert.equal(hasCustomVfsObjects(getShare(noMarker, 'media')!), true)
  })

  it('fruit keys without the size cap reads custom', () => {
    const noCap = SS_BASE.replace('\tpath = /tank/media\n', '\tpath = /tank/media\n\tvfs objects = catia fruit streams_xattr\n\tfruit:time machine = yes\n')
    assert.equal(hasCustomVfsObjects(getShare(noCap, 'media')!), true)
  })

  it('fruit keys with a ZERO cap reads custom — 0 means unlimited, never a cap', () => {
    const zero = SS_BASE.replace('\tpath = /tank/media\n', '\tpath = /tank/media\n\tvfs objects = catia fruit streams_xattr\n\tfruit:time machine = yes\n\tfruit:time machine max size = 0\n')
    const share = getShare(zero, 'media')!
    assert.equal(share.timeMachine, undefined)
    assert.equal(hasCustomVfsObjects(share), true)
  })
})

// ============================================================================
// Time Machine cap (smbsvc.3): the byte cap's unit form in the stanza — the
// LARGEST unit that divides it exactly, else MiB floored — and the parse-back
// to bytes. `fruit:time machine max size` carries Samba's binary suffixes;
// a value of 0 means unlimited, so zero is never written or read.
// ============================================================================

describe('fruit max-size unit choice + round-trip (smbsvc.3)', () => {
  const GIB = 1024 ** 3
  const MIB = 1024 ** 2

  it('the largest exact unit wins: TiB, then GiB, then MiB', () => {
    assert.equal(formatMaxSize(2 * 1024 ** 4), '2T')
    assert.equal(formatMaxSize(500 * GIB), '500G')
    assert.equal(formatMaxSize(250 * MIB), '250M')
  })

  it('a byte count no unit divides exactly writes MiB floored — never below 1M', () => {
    assert.equal(formatMaxSize(500_000_000), '476M') // 476.8 MiB → down
    assert.equal(formatMaxSize(500_000), '1M') // < 1 MiB: 0 would lift the cap
  })

  it('round-trips through the stanza value', () => {
    for (const bytes of [1024 ** 4, 500 * GIB, 250 * MIB, 1 * MIB]) {
      assert.equal(parseMaxSize(formatMaxSize(bytes)), bytes)
    }
    // The inexact shapes parse back to what the stanza actually says.
    assert.equal(parseMaxSize(formatMaxSize(500_000_000)), 476 * MIB)
    assert.equal(parseMaxSize('1048576'), 1048576, 'a bare byte count (hand-written stanza) reads as bytes')
    assert.equal(parseMaxSize('500g'), 500 * GIB, 'Samba accepts the lowercase suffix')
  })

  it('rejects non-caps and garbage', () => {
    assert.equal(parseMaxSize('0'), null, '0 = unlimited in Samba, never a cap')
    assert.equal(parseMaxSize(''), null)
    assert.equal(parseMaxSize('abc'), null)
    assert.equal(parseMaxSize('-5'), null)
    assert.equal(parseMaxSize('10X'), null)
    assert.equal(parseMaxSize('10 G'), null)
  })

  it('enabling Time Machine writes the fruit keys with the unit cap; the read model parses back to bytes', () => {
    const next = updateShare(SS_BASE, 'media', {}, { timeMachine: { maxSize: 536_870_912_000 } })
    const stanza = stanzaOf(next, 'media')
    assert.match(stanza, /\tvfs objects = catia fruit streams_xattr\n/)
    assert.match(stanza, /\tfruit:time machine = yes\n/)
    assert.match(stanza, /\tfruit:time machine max size = 500G\n/)
    assert.deepEqual(getShare(next, 'media')!.timeMachine, { maxSize: 536_870_912_000 })
    assert.equal(hasCustomVfsObjects(getShare(next, 'media')!), false)
    assert.ok(next.endsWith(SS_BASE.slice(SS_BASE.indexOf('[archive]'))))
  })

  it('re-enabling with the same cap is byte-identical (the unit form compares equal)', () => {
    const enabled = updateShare(SS_BASE, 'media', {}, { timeMachine: { maxSize: 536_870_912_000 } })
    const again = updateShare(enabled, 'media', {}, { timeMachine: { maxSize: 536_870_912_000 } })
    assert.equal(again, enabled)
  })

  it('a cap change rewrites ONLY the max-size value', () => {
    const enabled = updateShare(SS_BASE, 'media', {}, { timeMachine: { maxSize: 536_870_912_000 } })
    const changed = updateShare(enabled, 'media', {}, { timeMachine: { maxSize: 250 * MIB } })
    const stanza = stanzaOf(changed, 'media')
    assert.match(stanza, /\tfruit:time machine max size = 250M\n/)
    assert.ok(!changed.includes('500G'), 'the old cap is gone')
    assert.equal(changed.replace('= 250M', '= 500G'), enabled, 'every other byte stands')
  })

  it('stacking onto previousVersions + recycle composes all five modules in order', () => {
    const enabled = updateShare(SS_BASE, 'media', {}, { previousVersions: PV_ZFS, recycle: { purgeDays: 30 } })
    const all = updateShare(enabled, 'media', {}, { timeMachine: { maxSize: 536_870_912_000 } })
    const stanza = stanzaOf(all, 'media')
    assert.match(stanza, /\tvfs objects = catia fruit streams_xattr shadow_copy2 recycle\n/)
    assert.match(stanza, /\tshadow:format = anas-hourly-%Y-%m-%dT%H%M%SZ\n/, 'the shadow keys survive')
    assert.match(stanza, /\trecycle:repository = #recycle\n/, 'the recycle keys survive')
    assert.deepEqual(getShare(all, 'media')!.timeMachine, { maxSize: 536_870_912_000 })
  })

  it('disabling removes the fruit keys and the composed line', () => {
    const enabled = updateShare(SS_BASE, 'media', {}, { timeMachine: { maxSize: 536_870_912_000 } })
    const off = updateShare(enabled, 'media', {}, { timeMachine: null })
    const stanza = stanzaOf(off, 'media')
    assert.ok(!stanza.includes('fruit:'), 'the fruit keys are gone')
    assert.ok(!stanza.includes('vfs objects'), 'the composed line is gone (last feature off)')
    assert.equal(getShare(off, 'media')!.timeMachine, undefined)
  })

  it('addShare writes the Time Machine stanza at create time', () => {
    const text = addShare('', {
      name: 'timemachine',
      path: '/tank/tm',
      browseable: true,
      readOnly: false,
      guestOk: false,
      validUsers: [],
      hostsAllow: [],
      hostsDeny: [],
    }, { timeMachine: { maxSize: 536_870_912_000 } })
    assert.equal(text, [
      '[timemachine]',
      '\tpath = /tank/tm',
      '\tbrowseable = yes',
      '\tread only = no',
      '\tguest ok = no',
      '\tinherit acls = yes',
      '\tcreate mask = 0664',
      '\tdirectory mask = 0775',
      '\tvfs objects = catia fruit streams_xattr',
      '\tfruit:time machine = yes',
      '\tfruit:time machine max size = 500G',
      '',
    ].join('\n'))
  })
})

// ============================================================================
// recyclePurgeTargets (smbsvc.2) — what the `anas-recycle` runner sees. The
// SAME parser answers the runner and the read-model, so they can never
// disagree about which stanza purges and at what age.
// ============================================================================

describe('recyclePurgeTargets — the purge runner\'s view of smb.conf', () => {
  it('a stanza with a repository and a numeric marker is a target, with its path and age', () => {
    const enabled = updateShare(SS_BASE, 'media', {}, { recycle: { purgeDays: 30 } })
    assert.deepEqual(recyclePurgeTargets(enabled), [
      { share: 'media', path: '/tank/media', repository: '#recycle', days: 30 },
    ])
  })

  it('`never` and a marker-less (or foreign-marker) stanza are targets with days: null', () => {
    const never = updateShare(SS_BASE, 'media', {}, { recycle: { purgeDays: null } })
    assert.deepEqual(recyclePurgeTargets(never), [
      { share: 'media', path: '/tank/media', repository: '#recycle', days: null },
    ])
    const bare = SS_BASE.replace('\tpath = /tank/media\n', '\tpath = /tank/media\n\tvfs objects = recycle\n\trecycle:repository = #recycle\n')
    assert.deepEqual(recyclePurgeTargets(bare), [
      { share: 'media', path: '/tank/media', repository: '#recycle', days: null },
    ])
  })

  it('a stanza without recycle:repository is not a target at all', () => {
    assert.deepEqual(recyclePurgeTargets(SS_BASE), [])
  })

  it('a pathless stanza is still listed (with path: null) — the runner skips it, audibly', () => {
    const pathless = SS_BASE.replace('\t\tpath = /tank/media\n', '\t\t')
      .replace('\tpath = /tank/media\n', '')
      .replace('[media]\n', '[media]\n\tvfs objects = recycle\n\trecycle:repository = #recycle\n\trecycle:keeptree = yes\n\trecycle:versions = yes\n\trecycle:touch = yes\n\t# anas:recycle-purge-days = 30\n')
    assert.deepEqual(recyclePurgeTargets(pathless), [
      { share: 'media', path: null, repository: '#recycle', days: 30 },
    ])
  })

  it('[global] and non-share noise never surface, and a custom repository value is honoured as written', () => {
    const conf = [
      '[global]',
      '\trecycle:repository = #global-noise',
      '\t# anas:recycle-purge-days = 30',
      '',
      '[odd]',
      '\tpath = /tank/odd',
      '\trecycle:repository = .回收站',
      '\t# anas:recycle-purge-days = 90',
      '',
    ].join('\n')
    assert.deepEqual(recyclePurgeTargets(conf), [
      { share: 'odd', path: '/tank/odd', repository: '.回收站', days: 90 },
    ])
  })
})

// --- cr.30 — findIdentityReferences (WAVE2-DESIGN §6 C4) -------------------
describe('identity references (cr.30)', () => {
  const fixturePath = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures/samba/smb-identity-refs.conf')
  const fixture = readFileSync(fixturePath, 'utf8')

  it('the identity-refs fixture round-trips byte-identically', () => {
    assert.equal(serializeDoc(parseDoc(fixture)), fixture)
  })

  interface Case { share: string, parameter: string, user?: string, group?: string }
  const CASES: Case[] = [
    { share: 'valid-users', parameter: 'valid users', user: 'vuser', group: 'vgroup' },
    { share: 'invalid-users', parameter: 'invalid users', user: 'iuser', group: 'igroup' },
    { share: 'read-list', parameter: 'read list', user: 'ruser', group: 'rgroup' },
    { share: 'write-list', parameter: 'write list', user: 'wuser', group: 'wgroup' },
    { share: 'admin-users', parameter: 'admin users', user: 'auser', group: 'agroup' },
    { share: 'force-user', parameter: 'force user', user: 'fuser' },
    { share: 'force-group-at', parameter: 'force group', group: 'fgroupat' },
    { share: 'force-group-bare', parameter: 'force group', group: 'fgroupbare' },
  ]

  for (const c of CASES) {
    if (c.user !== undefined) {
      const user = c.user
      it(`a user named in '${c.parameter}' of [${c.share}] hits exactly that pair`, () => {
        assert.deepEqual(findIdentityReferences(fixture, user, false), [{ share: c.share, parameter: c.parameter }])
      })
    }
    if (c.group !== undefined) {
      const group = c.group
      it(`a group named in '${c.parameter}' of [${c.share}] hits exactly that pair`, () => {
        assert.deepEqual(findIdentityReferences(fixture, group, true), [{ share: c.share, parameter: c.parameter }])
      })
    }
  }

  it('matches case-folded, both sides', () => {
    assert.deepEqual(findIdentityReferences(fixture, 'VUSER', false), [{ share: 'valid-users', parameter: 'valid users' }])
    assert.deepEqual(findIdentityReferences(fixture, 'VGROUP', true), [{ share: 'valid-users', parameter: 'valid users' }])
  })

  it('the FORM decides: bare names are users, sigiled are groups — except force group', () => {
    // `@vgroup` names a group; a USER of that name is nobody's reference.
    assert.deepEqual(findIdentityReferences(fixture, 'vgroup', false), [])
    // A bare `vuser` names a user; a GROUP of that name is not its reference…
    assert.deepEqual(findIdentityReferences(fixture, 'vuser', true), [])
    // while `force group = fgroupbare` names the GROUP bare, and nobody.
    assert.deepEqual(findIdentityReferences(fixture, 'fgroupbare', true), [{ share: 'force-group-bare', parameter: 'force group' }])
    assert.deepEqual(findIdentityReferences(fixture, 'fgroupbare', false), [])
    // A user is never `force group`'s reference and a group is never `force user`'s.
    assert.deepEqual(findIdentityReferences(fixture, 'fuser', true), [])
    assert.deepEqual(findIdentityReferences(fixture, 'fgroupat', false), [])
  })

  it('a stanza without a path is not a share (mirrors the read model)', () => {
    assert.deepEqual(findIdentityReferences('[note]\n\tvalid users = vuser\n', 'vuser', false), [])
  })

  it('[global] user-list parameters ARE scanned — Samba applies them to every share (reports the name global)', () => {
    assert.deepEqual(findIdentityReferences('[global]\n\tvalid users = vuser\n', 'vuser', false), [{ share: 'global', parameter: 'valid users' }])
    assert.deepEqual(findIdentityReferences('[global]\n\tvalid users = vuser\n', 'someone-else', false), [])
    // [global] needs no path — it is not a share, it scopes to the shares.
    assert.deepEqual(findIdentityReferences('[global]\n\tread list = ruser\n', 'ruser', false), [{ share: 'global', parameter: 'read list' }])
  })

  it('quoted entries hold their spaces (smb.conf(5) list syntax), quotes are not part of the name', () => {
    // `"@DOMAIN\Domain Users"` is ONE group whose name has a space; `"vuser"`
    // is the user vuser. parseList would split both over the space.
    const text = [
      '[media]',
      '\tpath = /tank/media',
      '\tvalid users = "@DOMAIN\\Domain Users", "vuser"',
      '',
    ].join('\n')
    assert.deepEqual(findIdentityReferences(text, 'DOMAIN\\Domain Users', true), [{ share: 'media', parameter: 'valid users' }])
    // The quoted entry keeps its space — the trailing fragment does not match.
    assert.deepEqual(findIdentityReferences(text, 'Domain Users', true), [])
    assert.deepEqual(findIdentityReferences(text, 'Users', true), [])
    assert.deepEqual(findIdentityReferences(text, 'vuser', false), [{ share: 'media', parameter: 'valid users' }])
    assert.deepEqual(findIdentityReferences(text, 'vuser', true), [])
  })

  it('%S names the section (share) itself — the one % token that is a concrete account', () => {
    const text = [
      '[data]',
      '\tpath = /tank/data',
      '\tvalid users = alice %S',
      '',
    ].join('\n')
    assert.deepEqual(findIdentityReferences(text, 'data', false), [{ share: 'data', parameter: 'valid users' }])
    // A group reference to a share named like the group matches too.
    assert.deepEqual(findIdentityReferences(text, 'DATA', false), [{ share: 'data', parameter: 'valid users' }])
    // In [global], %S resolves to 'global', never to a share.
    assert.deepEqual(findIdentityReferences('[global]\n\tvalid users = %S\n', 'global', false), [{ share: 'global', parameter: 'valid users' }])
  })

  it('any OTHER % token names nothing and never matches', () => {
    const text = [
      '[data]',
      '\tpath = /tank/data',
      '\tvalid users = %U %D %a alice',
      '',
    ].join('\n')
    assert.deepEqual(findIdentityReferences(text, '%U', false), [])
    assert.deepEqual(findIdentityReferences(text, '%D', false), [])
    assert.deepEqual(findIdentityReferences(text, 'U', false), [])
    assert.deepEqual(findIdentityReferences(text, 'alice', false), [{ share: 'data', parameter: 'valid users' }])
  })

  it('combined group sigils (+& and &+) are stripped whole (smb.conf(5) group forms)', () => {
    const text = [
      '[media]',
      '\tpath = /tank/media',
      '\tvalid users = +&crab &+lobster',
      '',
    ].join('\n')
    for (const group of ['crab', 'lobster', 'CRAB', 'LOBSTER']) {
      assert.deepEqual(findIdentityReferences(text, group, true), [{ share: 'media', parameter: 'valid users' }], group)
    }
    // The sigil makes the entry a GROUP — a user of that name is nobody's ref.
    assert.deepEqual(findIdentityReferences(text, 'crab', false), [])
  })
})

// --- cr3.shares H1 — section headers the way Samba reads them --------------
// The oracle is Samba itself: smb-section-headers.testparm is testparm 4.25's
// own reading of smb-section-headers.conf. The same parser must read the hand
// file and testparm's canonical rewrite of it to the same shares.
describe('section headers as Samba reads them (cr3.shares H1)', () => {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures/samba')
  const conf = readFileSync(join(dir, 'smb-section-headers.conf'), 'utf8')
  const testparm = readFileSync(join(dir, 'smb-section-headers.testparm'), 'utf8')

  it('the header fixture round-trips byte-identically', () => {
    assert.equal(serializeDoc(parseDoc(conf)), conf)
  })

  it('reads every share and the global config exactly as testparm does', () => {
    assert.deepEqual(parseSmbConf(conf), parseSmbConf(testparm))
  })

  it('names each header by the text up to its first `]`', () => {
    assert.deepEqual(parseSmbConf(conf).shares.map(s => [s.name, s.path]), [
      ['public', '/srv/public'],
      ['private', '/srv/private'],
      ['odd', '/srv/odd'],
      ['a', '/srv/ab'],
      ['indented', '/srv/indented'],
      ['tabbed', '/srv/tabbed'],
      ['continued', '/srv/continued'],
      ['My Space', '/srv/My Space'],
      ['valuecont', '/srv/value [not-a-header]'],
      ['merged', '/srv/merged-one'],
    ])
  })

  const PROBE = [
    '[global]',
    '\tworkgroup = WG',
    '',
    '[public]',
    '\tpath = /srv/public',
    '\tread only = yes',
    '',
    '[private] ; staff only',
    '\tpath = /srv/private',
    '\tvalid users = alice',
    '',
    '[odd]x',
    '\tpath = /srv/odd',
    '',
  ].join('\n')

  it('a header with trailing text is its own share (the review probe)', () => {
    assert.deepEqual(parseSmbConf(PROBE).shares.map(s => [s.name, s.path, s.validUsers]), [
      ['public', '/srv/public', []],
      ['private', '/srv/private', ['alice']],
      ['odd', '/srv/odd', []],
    ])
    assert.equal(hasShare(PROBE, 'private'), true)
    assert.equal(hasShare(PROBE, 'odd'), true)
  })

  it('removing one share removes only its stanza', () => {
    assert.equal(removeShare(PROBE, 'public'), PROBE.replace('[public]\n\tpath = /srv/public\n\tread only = yes\n\n', ''))
  })

  it('editing one share never touches the stanza after it', () => {
    const next = updateShare(PROBE, 'public', { readOnly: false, validUsers: ['bob'] })
    assert.equal(getShare(next, 'private')?.validUsers.join(','), 'alice')
    assert.equal(getShare(next, 'public')?.validUsers.join(','), 'bob')
    assert.ok(next.includes('[private] ; staff only\n\tpath = /srv/private\n\tvalid users = alice\n'))
  })

  it('identity references land on the share that names the account', () => {
    assert.deepEqual(findIdentityReferences(PROBE, 'alice', false), [{ share: 'private', parameter: 'valid users' }])
  })

  it('a `[global] # comment` header is the global section — no second [global] is prepended', () => {
    const text = '[global] # server\n\tworkgroup = WG\n'
    assert.equal(updateGlobal(text, { workgroup: 'NEW' }), '[global] # server\n\tworkgroup = NEW\n')
  })

  it('the recycle purge reads each stanza\'s own bin and age (the review probe)', () => {
    const text = [
      '[global]',
      '\tworkgroup = WG',
      '',
      '[scratch]',
      '\tpath = /tank/scratch',
      '\tvfs objects = recycle',
      '\trecycle:repository = #recycle',
      '\t# anas:recycle-purge-days = 7',
      '',
      '[finance] ; keep deleted files forever',
      '\tpath = /tank/finance',
      '\tvfs objects = recycle',
      '\trecycle:repository = #recycle',
      '',
    ].join('\n')
    assert.deepEqual(recyclePurgeTargets(text), [
      { share: 'scratch', path: '/tank/scratch', repository: '#recycle', days: 7 },
      { share: 'finance', path: '/tank/finance', repository: '#recycle', days: null },
    ])
  })

  it('a marker-looking line that continues a value is not a purge marker', () => {
    const text = '[s]\n\tpath = /tank/s\n\trecycle:repository = #recycle\n\tcomment = x \\\n# anas:recycle-purge-days = 7\n'
    assert.equal(recyclePurgeTargets(text)[0].days, null)
  })

  it('a leading no-break space or a BOM does not make a header (Samba whitespace is ASCII)', () => {
    const text = '[a]\n\tpath = /srv/a\n [b]\n\tcomment = belongs to a\n'
    assert.deepEqual(parseSmbConf(text).shares.map(s => [s.name, s.comment]), [['a', 'belongs to a']])
    assert.deepEqual(parseSmbConf('﻿[bom]\n\tpath = /srv/bom\n').shares, [])
  })

  it('a no-break space is not trimmed from a value, and `;` separates list entries', () => {
    const text = '[a]\n\tpath = /srv/a \n\tvalid users = alice;bob\n'
    assert.equal(getShare(text, 'a')?.path, '/srv/a ')
    assert.deepEqual(getShare(text, 'a')?.validUsers, ['alice', 'bob'])
    assert.deepEqual(findIdentityReferences(text, 'bob', false), [{ share: 'a', parameter: 'valid users' }])
  })

  it('a continued value joins without an inserted space, as Samba does', () => {
    assert.equal(getShare('[a]\n\tpath = /srv/x\\\ny\n', 'a')?.path, '/srv/xy')
  })

  // cr3.shares (review): testparm 4.25 serves `[pub lic]`, `[public]` and
  // `[ public]` as THREE shares (each with its own path); only the case and a
  // whitespace run's length are folded. (Was: whitespace-blind, from a
  // testparm reading whose second section had no path — "available = No"
  // came from the missing path, not from a name clash.)
  it('a share name is found case-blind, whitespace kept (runs collapsed)', () => {
    const text = '[My   Space]\n\tpath = /srv/m\n'
    assert.equal(getShare(text, 'MY SPACE')?.path, '/srv/m')
    assert.equal(hasShare(text, 'myspace'), false)
  })

  it('[pub lic], [public] and [ public] are three shares, as testparm serves them', () => {
    const text = '[pub lic]\n\tpath = /srv/one\n[public]\n\tpath = /srv/two\n[ public]\n\tpath = /srv/three\n[PUB  LIC]\n\tcomment = merged\n'
    assert.deepEqual(parseSmbConf(text).shares.map(s => [s.name, s.path, s.comment]), [
      ['pub lic', '/srv/one', 'merged'],
      ['public', '/srv/two', null],
      [' public', '/srv/three', null],
    ])
  })

  it('sections Samba merges read, edit and remove as one share', () => {
    const text = '[merged]\n\tpath = /srv/one\n\tcomment = first\n\n[MERGED]\n\tcomment = second\n\n[after]\n\tpath = /srv/after\n'
    assert.equal(getShare(text, 'merged')?.comment, 'second')
    const edited = updateShare(text, 'merged', { comment: 'third' })
    assert.equal(edited, text.replace('comment = second', 'comment = third'))
    assert.equal(removeShare(text, 'merged'), '[after]\n\tpath = /srv/after\n')
  })

  it('editing or removing [public] never touches [ public] (another share)', () => {
    const text = '[public]\n\tpath = /srv/one\n\n[ public]\n\tpath = /srv/two\n'
    assert.equal(getShare(text, 'public')?.path, '/srv/one')
    assert.equal(updateShare(text, 'public', { comment: 'x' }), '[public]\n\tpath = /srv/one\n\tcomment = x\n\n[ public]\n\tpath = /srv/two\n')
    assert.equal(removeShare(text, 'public'), '[ public]\n\tpath = /srv/two\n')
  })

  it('an unloadable header (no `]`) ends the stanza before it', () => {
    const text = '[a]\n\tpath = /srv/a\n[broken\n\tcomment = not a\n'
    assert.equal(getShare(text, 'a')?.comment, null)
  })
})

// --- cr3.shares (review) — parameters before the first header are [global] ---
// testparm 4.25: a file that starts `workgroup = PRE` serves that workgroup;
// a UTF-8 BOM before `[global]` hides the header, and the lines under it are
// read as global parameters the same way.
describe('the preamble is the global section (cr3.shares, review)', () => {
  const BOM = '﻿[global]\n\tworkgroup = BOM\n[a]\n\tpath = /srv/a\n'

  it('reads parameters before the first header (and under a BOM-hidden header) as global', () => {
    assert.equal(parseSmbConf(BOM).global.workgroup, 'BOM')
    assert.equal(parseSmbConf('workgroup = PRE\n[share]\n\tpath = /srv/s\n').global.workgroup, 'PRE')
  })

  it('a global edit on a BOM file writes in place: the BOM kept byte for byte, no second [global], no line lost', () => {
    const out = updateGlobal(BOM, { workgroup: 'BOM', serverString: 'NAS', interfaces: [], bindInterfacesOnly: false })
    assert.equal(out, '﻿[global]\n\tworkgroup = BOM\n\tserver string = NAS\n[a]\n\tpath = /srv/a\n')
  })

  it('a global edit on a preamble rewrites the preamble line in place', () => {
    const pre = 'workgroup = PRE\n\tserver string = S\n[share]\n\tpath = /srv/s\n'
    assert.equal(updateGlobal(pre, { serverString: 'NAS' }), 'workgroup = PRE\n\tserver string = NAS\n[share]\n\tpath = /srv/s\n')
  })

  it('a file that starts with a share header still gains a [global] for a new parameter', () => {
    assert.equal(updateGlobal('[a]\n\tpath = /srv/a\n', { workgroup: 'WG' }), '[global]\n\tworkgroup = WG\n\n[a]\n\tpath = /srv/a\n')
  })
})

// --- cr3.shares (second review) — the case fold is Samba's, per character ---
describe('service names fold the way Samba folds them (cr3.shares, second review)', () => {
  it('[kelvin] and [Kelvin] (Kelvin sign) are two shares, as testparm serves them; removing one keeps the other', () => {
    const text = '[kelvin]\n\tpath = /srv/k1\n\n[Kelvin]\n\tpath = /srv/k2\n'
    assert.deepEqual(parseSmbConf(text).shares.map(s => [s.name, s.path]), [['kelvin', '/srv/k1'], ['Kelvin', '/srv/k2']])
    assert.equal(getShare(text, 'kelvin')?.path, '/srv/k1')
    assert.equal(removeShare(text, 'kelvin'), '[Kelvin]\n\tpath = /srv/k2\n')
  })

  it('straße and STRASSE stay two shares; ordinary case still merges', () => {
    const text = '[straße]\n\tpath = /srv/a\n[STRASSE]\n\tpath = /srv/b\n[Media]\n\tpath = /srv/m\n[MEDIA]\n\tcomment = merged\n'
    assert.deepEqual(parseSmbConf(text).shares.map(s => [s.name, s.path, s.comment]), [['straße', '/srv/a', null], ['STRASSE', '/srv/b', null], ['Media', '/srv/m', 'merged']])
  })
})

// --- cr3.shares (third review D4) — every pair of the review's table, against testparm
describe('the fold agrees with testparm on every case-folding pair (cr3.shares, third review)', () => {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures/samba')
  const conf = readFileSync(join(dir, 'smb-unicode-fold.conf'), 'utf8')
  const testparm = readFileSync(join(dir, 'smb-unicode-fold.testparm'), 'utf8')

  it('reads the same shares, merged and apart, as testparm 4.25 serves them', () => {
    assert.deepEqual(parseSmbConf(conf), parseSmbConf(testparm))
  })

  it('kelvin/Kelvin-sign, long s, micro/mu, final sigma, dotless i and the dz digraph stay apart; ÿy/ŸY, Ärger/äRGER and Media/MEDIA merge', () => {
    const names = parseSmbConf(conf).shares.map(s => s.name)
    for (const apart of [['kelvin', 'Kelvin'], ['kelvın', 'kelvin'], ['STRASSE', 'ſtrasse'], ['µu', 'μu'], ['σς', 'ΣΣ'], ['ǅdz', 'ǄDZ'], ['ﬀx', 'FFX']]) {
      for (const n of apart)
        assert.ok(names.includes(n), `${n} is its own share`)
    }
    assert.equal(names.filter(n => n.toLowerCase() === 'media').length, 1)
    assert.ok(!names.includes('ŸY') && names.includes('ÿy'), 'ÿy and ŸY merge')
  })
})

// --- cr3.shares (fourth review D-F) — Samba's fold table, every pair, both directions
/** One `[first, count, step, delta]` row of SAMBA_FOLD_RUNS in smb-conf.ts. */
const FOLD_ROW_RE = /\[(\d+), (\d+), (\d+), (-?\d+)\]/g
describe('the fold is Samba\'s table: every case pair testparm was asked, both directions (cr3.shares, fourth review D-F)', () => {
  const fixture = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../fixtures/samba/smb-case-fold.json'), 'utf8')) as {
    verdicts: [number, number, boolean][]
    runs: [number, number, number, number][]
  }
  const name = (cp: number): string => `q${String.fromCodePoint(cp)}`

  it('every pair Samba MERGES has one key', () => {
    const wrong = fixture.verdicts.filter(([a, b, merged]) => merged && smbSectionKey(name(a)) !== smbSectionKey(name(b)))
    assert.deepEqual(wrong.map(([a, b]) => `U+${a.toString(16)}/U+${b.toString(16)}`), [])
  })

  it('every pair Samba keeps APART has two keys (the 836 pairs the third review\'s fold merged included)', () => {
    const wrong = fixture.verdicts.filter(([a, b, merged]) => !merged && smbSectionKey(name(a)) === smbSectionKey(name(b)))
    assert.deepEqual(wrong.map(([a, b]) => `U+${a.toString(16)}/U+${b.toString(16)}`), [])
    assert.ok(fixture.verdicts.filter(v => !v[2]).length > 900, 'the apart side is the bulk of the table')
  })

  it('every code point folds to the lowest of the class Samba merged it into, and is kept otherwise', () => {
    // The verdicts' merged pairs, closed into classes (testparm's answers are an equivalence).
    const low = new Map<number, number>()
    const root = (x: number): number => low.has(x) && low.get(x) !== x ? root(low.get(x)!) : x
    for (const [a, b, merged] of fixture.verdicts) {
      if (!merged)
        continue
      const [ra, rb] = [root(a), root(b)]
      low.set(Math.max(ra, rb), Math.min(ra, rb))
      low.set(Math.min(ra, rb), Math.min(ra, rb))
    }
    const wrong: string[] = []
    for (let cp = 0; cp <= 0x10FFFF; cp++) {
      if (cp >= 0xD800 && cp <= 0xDFFF)
        continue
      const want = String.fromCodePoint(root(cp))
      if (smbSectionKey(`x${String.fromCodePoint(cp)}`).slice(1) !== want && !(cp <= 0x20 && smbSectionKey(`x${String.fromCodePoint(cp)}`) === 'X'))
        wrong.push(`U+${cp.toString(16)}`)
    }
    assert.deepEqual(wrong.slice(0, 20), [])
  })

  it('the table in smb-conf.ts is the fixture\'s, row for row (regenerate both together)', () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../smb-conf.ts'), 'utf8')
    const block = src.slice(src.indexOf('const SAMBA_FOLD_RUNS'), src.indexOf('\n]\n', src.indexOf('const SAMBA_FOLD_RUNS')))
    const rows = Array.from(block.matchAll(FOLD_ROW_RE), m => m.slice(1).map(Number))
    assert.deepEqual(rows, fixture.runs)
  })

  it('[global] is still found under any case Samba folds, and ASCII still merges', () => {
    assert.equal(smbSectionKey(' GloBal '), 'global')
    assert.equal(smbSectionKey('Media'), smbSectionKey('MEDIA'))
    assert.notEqual(smbSectionKey('qș'), smbSectionKey('qȘ'))
  })
})

// --- cr4.conf D-4 — a backslash followed only by blanks IS a continuation ---
// The oracle is Samba itself: smb-continuation-blank.testparm records testparm
// 4.22.11's reading of smb-continuation-blank.conf on a PVE 9 node. The line
// `comment = Storage \ ` (backslash, then blanks) continues onto the next
// physical line, so the stanza's own `path` line is folded into the comment
// and the service Samba builds has no path (testparm prints `available = No`).
// The write gate (shared/formats/smb-conf.ts) refused such a value all along;
// the reader must agree with it and with testparm.
describe('a backslash followed by blanks continues the line (cr4.conf D-4)', () => {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures/samba')
  const conf = readFileSync(join(dir, 'smb-continuation-blank.conf'), 'utf8')
  const testparm = readFileSync(join(dir, 'smb-continuation-blank.testparm'), 'utf8')

  it('the continuation-blank fixture round-trips byte-identically', () => {
    assert.equal(serializeDoc(parseDoc(conf)), conf)
  })

  it('reads the captured stanza exactly as testparm does (cr4.conf D-4)', () => {
    assert.deepEqual(parseSmbConf(conf), parseSmbConf(testparm))
  })

  it('the swallowed path leaves no served share (cr4.conf D-4)', () => {
    // Samba folded `path = /srv/a` into the comment, so the service has no
    // path and serves nothing (available = No) — ANAS must not list a share
    // for it, and must never treat /srv/a as an ANAS-managed share path.
    assert.deepEqual(parseSmbConf(conf).shares, [])
    assert.equal(getShare(conf, 'storage'), null)
    // The stanza still EXISTS (hasShare answers for create's duplicate-name
    // refusal and for remove) — it is simply not a served path share.
    assert.equal(hasShare(conf, 'storage'), true)
  })

  it('the folded value carries the swallowed line (same rule, mid-stanza placement)', () => {
    // The capture fixed the RULE (testparm 4.22.11); this placement — the
    // path line standing on its own BEFORE the continued comment — is the
    // same rule applied where the folded value is observable on a share
    // that stays served. It is derived, not captured.
    const text = '[mixed]\n   path = /srv/mixed\n   comment = keep \\ \n   read only = no\n'
    const share = getShare(text, 'mixed')
    assert.ok(share)
    assert.equal(share.comment, 'keep read only = no')
    // The folded `read only = no` is part of the comment value, never a
    // parameter of its own — the share keeps Samba's read-only default.
    assert.equal(share.readOnly, true)
  })
})

// own.5 (b): the main smb.conf may load other configuration. ANAS detects the
// directives and reports them; it never opens the file they name.
describe('smbOtherConfiguration — what the main file loads (own.5)', () => {
  it('a commented include loads nothing (Debian default, G5)', () => {
    const text = '[global]\n\tworkgroup = WORKGROUP\n;   include = /home/samba/etc/smb.conf.%m\n'
    assert.deepEqual(smbOtherConfiguration(text), [])
  })

  it('a parameter name ignores case and spaces (G2)', () => {
    assert.deepEqual(smbOtherConfiguration('In Clude = /a.conf\n'), [
      { kind: 'include', value: '/a.conf', line: 1 },
    ])
  })

  it('an include is read in [global] and in a share, and before any header (G1)', () => {
    const text = 'include = /early.conf\n[global]\n\tworkgroup = WORKGROUP\n[data]\n\tpath = /srv/data\n\tinclude = /share.conf\n'
    assert.deepEqual(smbOtherConfiguration(text), [
      { kind: 'include', value: '/early.conf', line: 1 },
      { kind: 'include', value: '/share.conf', line: 6 },
    ])
  })

  it('two includes come back in file order with their physical lines', () => {
    const text = '[global]\ninclude = /b.conf\n[data]\n\tinclude = /a.conf\n'
    assert.deepEqual(smbOtherConfiguration(text), [
      { kind: 'include', value: '/b.conf', line: 2 },
      { kind: 'include', value: '/a.conf', line: 4 },
    ])
  })

  it('include = registry is registry shares, not a file (G3)', () => {
    assert.deepEqual(smbOtherConfiguration('include = Registry\n'), [
      { kind: 'registry', value: '', line: 1 },
    ])
  })

  it('config file names another configuration file, either spelling (G4)', () => {
    assert.deepEqual(smbOtherConfiguration('config file = /x.conf\nconfigfile = /y.conf\n'), [
      { kind: 'config-file', value: '/x.conf', line: 1 },
      { kind: 'config-file', value: '/y.conf', line: 2 },
    ])
  })

  it('a %m include keeps its value verbatim', () => {
    assert.deepEqual(smbOtherConfiguration('include = /srv/machines/%m.conf\n'), [
      { kind: 'include', value: '/srv/machines/%m.conf', line: 1 },
    ])
  })

  it('a continued include reports the joined value at its first line (G6)', () => {
    const text = '[global]\n\tinclude = /srv/a.conf \\\n\t/b.conf\n'
    assert.deepEqual(smbOtherConfiguration(text), [
      { kind: 'include', value: '/srv/a.conf /b.conf', line: 2 },
    ])
  })

  it('an empty include does nothing (G7)', () => {
    assert.deepEqual(smbOtherConfiguration('include =\nconfig file =\n'), [])
  })

  it('a file with no directives answers nothing', () => {
    assert.deepEqual(smbOtherConfiguration('[global]\n\tworkgroup = WG\n[data]\n\tpath = /srv/data\n'), [])
  })
})

// own.5 c part two: an account list written with quotes is not edited. The read
// side is UNCHANGED (the fragments are what the panel shows); this is the one
// refusal the parser owns, asked by both update gates.
describe('quoted valid users — an edit of a quoted account list is refused (own.5 c)', () => {
  const QUOTED = [
    '[global]',
    '\tworkgroup = WORKGROUP',
    '',
    '[domain]',
    '\tpath = /tank/domain',
    '\tvalid users = "@DOMAIN\\Domain Users", "vuser"',
    '',
    '[plain]',
    '\tpath = /tank/plain',
    '\tvalid users = alice bob',
    '',
  ].join('\n')
  /** The three fragments the read model shows for the quoted value. */
  const FRAGMENTS = getShare(QUOTED, 'domain')!.validUsers

  it('the read model still shows the three fragments (the read side is untouched)', () => {
    assert.deepEqual(FRAGMENTS, ['"@DOMAIN\\Domain', 'Users"', '"vuser"'])
  })

  it('a request that does not touch the list (undefined) is never refused', () => {
    assert.equal(quotedValidUsersEditRefused(QUOTED, 'domain', undefined), false)
  })

  it('sending the fragments back unchanged is not an edit — not refused', () => {
    assert.equal(quotedValidUsersEditRefused(QUOTED, 'domain', FRAGMENTS), false)
  })

  it('dropping one fragment is an edit of a quoted list — refused', () => {
    assert.equal(quotedValidUsersEditRefused(QUOTED, 'domain', FRAGMENTS.slice(0, 2)), true)
  })

  it('reordering the fragments is an edit — refused (fail closed)', () => {
    assert.equal(quotedValidUsersEditRefused(QUOTED, 'domain', [FRAGMENTS[1]!, FRAGMENTS[0]!, FRAGMENTS[2]!]), true)
  })

  it('clearing a quoted list is an edit — refused', () => {
    assert.equal(quotedValidUsersEditRefused(QUOTED, 'domain', []), true)
  })

  it('an unquoted list edits whatever it is sent', () => {
    assert.equal(quotedValidUsersEditRefused(QUOTED, 'plain', ['alice']), false)
    assert.equal(quotedValidUsersEditRefused(QUOTED, 'plain', ['alice', 'bob']), false)
    assert.equal(quotedValidUsersEditRefused(QUOTED, 'plain', []), false)
  })

  it('an absent share answers false — the existence gate owns that door', () => {
    assert.equal(quotedValidUsersEditRefused(QUOTED, 'nope', ['x']), false)
  })

  it('a list with no valid users parameter at all answers false', () => {
    assert.equal(quotedValidUsersEditRefused('[nopathlist]\n\tpath = /tank/x\n', 'nopathlist', ['x']), false)
  })

  it('`VALID USERS` written in capitals with a quoted value refuses a change', () => {
    const caps = QUOTED.replace('valid users = "@DOMAIN', 'VALID USERS = "@DOMAIN')
    assert.equal(quotedValidUsersEditRefused(caps, 'domain', ['someone']), true)
    // and still waves the unchanged list through.
    assert.equal(quotedValidUsersEditRefused(caps, 'domain', getShare(caps, 'domain')!.validUsers), false)
  })

  it('the sentence names the share and points at smb.conf (one function holds it)', () => {
    const approved = 'The account list of share \'domain\' uses quoted names, which ANAS does not edit. Change `valid users` in smb.conf directly; the other settings of this share can still be changed here.'
    assert.equal(quotedListMessage('domain'), approved)
  })
})
