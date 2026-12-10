import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { pathsInExportError } from '../exportfs-reload.js'

/**
 * The exportfs error-line scanner (own.14 a3): the whole-file rule — a path is
 * a TOKEN that begins with `/`, a double-quoted run is one token, and
 * `/etc/exports` names the reload itself, never an export. Every row is the
 * answer the regex scanner gave on main (t/scanner-compare.ts ran both over
 * all 51 lines: the lines the owner's tests feed, the docblock's examples and
 * the adversarial ones, 0 differences); the table pins them, the old answer
 * wins.
 */

const LINES: { line: string, paths: string[] }[] = [
  // The lines the existing tests feed (exports-owner.test.ts, shares-nfs.test.ts).
  { line: 'exportfs: Failed to stat /other/export: No such file or directory', paths: ['/other/export'] },
  { line: '/srv/b: bad option', paths: ['/srv/b'] },
  { line: 'exportfs: Failed to stat /testpool/share1: No such file or directory', paths: ['/testpool/share1'] },
  { line: 'exportfs: duplicated export entries', paths: [] },
  { line: 'exportfs: bogus fs type', paths: [] },
  { line: 'exportfs: Failed to stat /srv/nfs/media/files: No such file or directory', paths: ['/srv/nfs/media/files'] },
  // The docblock's examples: the reload's own file names no export.
  { line: 'exportfs: /etc/exports:3: unknown keyword', paths: [] },
  { line: '/etc/exports:1: syntax error', paths: [] },
  { line: 'exportfs: /etc/exports: unknown keyword', paths: [] },
  // Quotes: a run is one token, blanks included; only a run BEGINNING with `/` is a path.
  { line: 'exportfs: Failed to open "quoted path /srv/a": no', paths: [] },
  { line: 'exportfs: Failed to open "/srv/a b": no', paths: ['/srv/a b'] },
  { line: 'unterminated "/srv/open', paths: ['/srv/open'] },
  { line: '"just words"', paths: [] },
  { line: '"a" "/srv/b"', paths: ['/srv/b'] },
  { line: '" /srv/a"', paths: [] },
  { line: '"/"', paths: ['/'] },
  { line: '""', paths: [] },
  { line: '""/srv/a', paths: ['/srv/a'] },
  { line: '"a"/"b"', paths: ['/'] },
  { line: 'x"/a/b"/y', paths: ['/a/b', '/y'] },
  { line: 'x:"/a b"/tail', paths: ['/a b', '/tail'] },
  { line: '"unterminated /no/close and /more', paths: [] },
  { line: '"foo:bar"', paths: [] },
  { line: '"//"', paths: ['//'] },
  { line: '" /"', paths: [] },
  { line: '"/etc/exports"', paths: [] },
  // A quoted run that merely LOOKS like a line about the exports file is a path: it names something other than the file itself.
  { line: 'exportfs: "/etc/exports:1: bad" while reading', paths: ['/etc/exports:1: bad'] },
  // A comma inside a quoted run does not split it; outside, it ends a token.
  { line: '"/srv/a,/srv/b"', paths: ['/srv/a,/srv/b'] },
  // A slash inside a word names nothing.
  { line: 'a/b', paths: [] },
  { line: '://:/path', paths: ['//', '/path'] },
  { line: 'key=/srv/x', paths: [] },
  { line: '192.168.1.0/24(rw)', paths: [] },
  // Bound characters adjacent to quotes and to each other.
  { line: '/srv/a"/srv/b', paths: ['/srv/a', '/srv/b'] },
  { line: '/srv/a,/srv/b', paths: ['/srv/a', '/srv/b'] },
  { line: '/srv/a:/srv/b', paths: ['/srv/a', '/srv/b'] },
  { line: '\'/srv/q\'', paths: ['/srv/q'] },
  { line: '/srv/dir/', paths: ['/srv/dir/'] },
  { line: 'exportfs: bad /srv/z', paths: ['/srv/z'] },
  { line: '/srv/mixed with spaces"q', paths: ['/srv/mixed'] },
  { line: 'nfsmount: /mnt/x is busy', paths: ['/mnt/x'] },
  { line: '/srv/a overlaps /srv/b', paths: ['/srv/a', '/srv/b'] },
  { line: 'ip:/x(y) z:/w', paths: ['/x(y)', '/w'] },
  { line: 'C:\\path\\nope', paths: [] },
  // Blanks and empties.
  { line: '', paths: [] },
  { line: '   ', paths: [] },
  { line: '\t', paths: [] },
  { line: 'exportfs:\t/srv/tab\tfailed', paths: ['/srv/tab'] },
  { line: '  /lead', paths: ['/lead'] },
  { line: '/alone', paths: ['/alone'] },
  { line: '/trailing:note', paths: ['/trailing'] },
  { line: 'note:/trailing ', paths: ['/trailing'] },
]

describe('the exportfs error-line scanner', () => {
  for (const { line, paths } of LINES) {
    it(`answers ${JSON.stringify(line)} with ${JSON.stringify(paths)}`, () => {
      assert.deepEqual(pathsInExportError(line), paths)
    })
  }
})
