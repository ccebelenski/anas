import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

/**
 * The /etc/samba/smb.conf owners, enforced on the source itself:
 * services/smb-conf-file.ts owns which file is the smb.conf and what a failed
 * read means (its text / absent / unreadable-with-a-reason), and no other
 * production file may re-derive either:
 *
 *  - the node's default path or the env name the daemon reads for it;
 *  - a read of a path named like the smb.conf through a bare reader, rather
 *    than through readSmbConf / readSmbConfAbsentAsEmpty.
 *
 * A second path to the same fact drifts the moment the owner changes, so each
 * rule below fails the suite when a line outside the owner asks the owner's
 * question, and every failure names the owner to ask instead.
 *
 * No survivor is allowed today. The config writer reads whatever path it is
 * handed (`readFile(path)` / `readConfig(path)`) and names no smb.conf fact;
 * server.ts's mock copy names the dev fixture (`fixtures/samba/smb.conf`), not
 * the node's default, so it trips no rule either.
 *
 * What this cannot see, found by review instead:
 *  - the file reached through a variable whose name does not say smbConf, such
 *    as a rename or a destructured option;
 *  - a question composed on the parser's result (a second derivation that
 *    agrees with parsers/smb-conf.ts without reading the file);
 *  - a path built by joining pieces the pattern does not name.
 *  - a read whose call spans lines, the variable on a line after the opening
 *    parenthesis (the scan is line by line).
 *
 * The allow-list is the whole record of survivors: an entry that no longer
 * matches anything fails the test too, so the list cannot rot.
 */

const SRC = fileURLToPath(new URL('..', import.meta.url))

interface OwnerRule {
  /** Short name shared with the allow-list entries. */
  name: string
  /** A line that re-derives the owned fact, right there outside the owner. */
  re: RegExp
  /** The file allowed to derive this fact; hits inside it are the owner's work. */
  home: string
  /** What was found and where to ask instead — said on every failure. */
  message: string
}

const RULES: OwnerRule[] = [
  { name: 'literal', re: /\/etc\/samba\/smb\.conf/, home: 'services/smb-conf-file.ts', message: 'names the node\'s smb.conf path: use configuredSmbConfPath() / resolvedSmbConfPath() (services/smb-conf-file.ts)' },
  { name: 'env', re: /process\.env(?:\.SMB_CONF_PATH|\[['"`]SMB_CONF_PATH['"`]\])/, home: 'services/smb-conf-file.ts', message: 'reads SMB_CONF_PATH itself: use configuredSmbConfPath() / resolvedSmbConfPath() (services/smb-conf-file.ts)' },
  { name: 'read', re: /(readFile|readFileSync|readConfig)\([^)]*\bsmbConf(?:Path)?\b/, home: 'services/smb-conf-file.ts', message: 'reads the smb.conf itself: use readSmbConf (three answers) or readSmbConfAbsentAsEmpty (services/smb-conf-file.ts)' },
]

/**
 * One survivor: a file holding `max` allowed calls of `rule`'s question. A
 * `pattern` narrows which lines the entry covers; without one, the rule's own
 * pattern does. `reason` says why the survivor stays.
 */
interface AllowEntry {
  rule: string
  file: string
  pattern?: RegExp
  max: number
  reason: string
}

const ALLOW: AllowEntry[] = []

interface ScanHit {
  file: string
  line: number
  rule: string
  text: string
}

function isComment(text: string): boolean {
  const t = text.trimStart()
  return t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')
}

function sources(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'fixtures')
        continue
      out.push(...sources(path))
    }
    else if (entry.name.endsWith('.ts')) {
      out.push(path)
    }
  }
  return out
}

function describeHit(h: ScanHit): string {
  const rule = RULES.find(r => r.name === h.rule)!
  return `${h.file}:${h.line}: ${h.text.trim()} — ${rule.message}`
}

function describeGone(a: AllowEntry): string {
  return `${a.rule} in ${a.file} (${a.reason}) — allowed survivor is gone: remove it from the list`
}

/**
 * Scan every *.ts under `root` (excluding `__tests__` directories and
 * `fixtures`, comment lines ignored) for the owned facts; an allow entry
 * covers its file's hits up to `max`. Returns the reported hits and the allow
 * entries that match nothing any more (both are failures on the real tree).
 */
function scanSmbConfOwners(root: string, allows: AllowEntry[]): { hits: ScanHit[], gone: AllowEntry[] } {
  const hits: ScanHit[] = []
  const spent = new Map<AllowEntry, number>()
  for (const path of sources(root)) {
    const file = relative(root, path)
    readFileSync(path, 'utf8').split('\n').forEach((text, i) => {
      if (isComment(text))
        return
      for (const rule of RULES) {
        if (file === rule.home || !rule.re.test(text))
          continue
        const spare = allows.find(a =>
          a.rule === rule.name && a.file === file
          && (a.pattern === undefined || a.pattern.test(text))
          && (spent.get(a) ?? 0) < a.max)
        if (spare)
          spent.set(spare, (spent.get(spare) ?? 0) + 1)
        else
          hits.push({ file, line: i + 1, rule: rule.name, text })
      }
    })
  }
  const gone = allows.filter((a) => {
    const path = join(root, a.file)
    const re = a.pattern ?? RULES.find(r => r.name === a.rule)!.re
    try {
      return !readFileSync(path, 'utf8').split('\n').some(l => !isComment(l) && re.test(l))
    }
    catch {
      return true
    }
  })
  return { hits, gone }
}

describe('the smb.conf owners: no owned fact derived outside its owner', () => {
  const scan = scanSmbConfOwners(SRC, ALLOW)

  it('the daemon tree holds no second path to a smb.conf fact', () => {
    assert.deepEqual(scan.hits.map(describeHit), [])
  })

  it('every allow entry still allows something real', () => {
    assert.deepEqual(scan.gone.map(describeGone), [])
  })
})

describe('the scan proves each rule (and the comment fence) on planted files', () => {
  const root = mkdtempSync(join(tmpdir(), 'smb-conf-owners-'))
  writeFileSync(join(root, 'breaks-literal.ts'), 'const fallback = \'/etc/samba/smb.conf\'\n')
  writeFileSync(join(root, 'breaks-env.ts'), 'const p = process.env.SMB_CONF_PATH\n')
  writeFileSync(join(root, 'breaks-env-bracket.ts'), 'const p = process.env[\'SMB_CONF_PATH\']\n')
  writeFileSync(join(root, 'breaks-read.ts'), 'const text = await readFile(smbConfPath, \'utf8\')\n')
  writeFileSync(join(root, 'breaks-read-config.ts'), 'const text = await readConfig(opts.smbConfPath)\n')
  writeFileSync(join(root, 'commented.ts'), [
    '// const fallback = \'/etc/samba/smb.conf\'',
    '// const p = process.env.SMB_CONF_PATH',
    '// const text = await readFile(smbConfPath, \'utf8\')',
    '/* const text = await readConfig(opts.smbConfPath) */',
    'const nothing = 1',
    '',
  ].join('\n'))

  const scan = scanSmbConfOwners(root, [])

  it('each planted file is reported once, under its own rule; the commented file is not reported', () => {
    assert.deepEqual(scan.hits.map(h => `${h.file} ${h.rule}`).sort(), [
      'breaks-env-bracket.ts env',
      'breaks-env.ts env',
      'breaks-literal.ts literal',
      'breaks-read-config.ts read',
      'breaks-read.ts read',
    ])
  })

  it('a hit names the file and line and says which owner to ask', () => {
    const hit = scan.hits.find(h => h.file === 'breaks-env.ts')!
    assert.equal(hit.line, 1)
    assert.match(describeHit(hit), /^breaks-env\.ts:1: .*reads SMB_CONF_PATH itself: use configuredSmbConfPath\(\) \/ resolvedSmbConfPath\(\) \(services\/smb-conf-file\.ts\)$/)
  })
})
