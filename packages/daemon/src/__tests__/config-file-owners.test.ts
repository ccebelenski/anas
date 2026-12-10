import type { AllowEntry, OwnerRule } from './owner-scan.js'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { backupTasks } from '../services/backup-units.js'
import { cloudTasks } from '../services/cloud-units.js'
import { fstabMounts } from '../services/fstab-owner.js'
import { replicationTasks } from '../services/replication-units.js'
import { smbShares } from '../services/smb-conf-owner.js'
import { snapshotSchedules } from '../services/snapshot-schedule-units.js'
import { scanOwners } from './owner-scan.js'

/**
 * The config-file owners, enforced on the source itself: services/fstab-file.ts,
 * services/smb-conf-file.ts and services/exports-file.ts each own which file
 * theirs is (path, env override, default) and what a failed read means (the
 * three answers of services/config-file-owner.ts); services/fstab-owner.ts asks
 * the parser what an fstab text means, and no other production file may. No
 * other production file may re-derive an owned fact,
 * even while its derivation agrees: a second path to the same fact drifts the
 * moment the owner changes, so each rule below fails the suite when a line
 * outside the owner asks the owner's question, and every failure names the
 * owner to ask instead.
 *
 * One table row per owner carries that owner's home file, its default path,
 * its env name, every variable its path travels under, its rules, its allow
 * entries and its planted cases. The table also proves, for each owner, that
 * the default literal, the env name and a bare read of each of its names all
 * still trip; and that the sanctioned readers (`<owner>.read(`,
 * `<owner>.readAbsentAsEmpty(`) do not.
 *
 * No survivor is allowed today beyond the allow entries below. The config
 * writer reads whatever path it is handed (`readFile(path)` / `readConfig(path)`)
 * and names no config fact; server.ts's mock copies name the dev fixtures, not
 * the node's defaults, so they trip no rule (the two fstab seeding lines are
 * allow entries because they do).
 *
 * The scanner is shared (`./owner-scan.js`); the docblock there states what it
 * cannot see. The allow-list is the whole record of survivors: an entry that no
 * longer matches anything fails the test too, so the list cannot rot.
 */

const SRC = fileURLToPath(new URL('..', import.meta.url))

interface Planted {
  file: string
  text: string
}

interface OwnerCase {
  label: string
  /** The owner instance every sanctioned reader hangs off. */
  instance: string
  /** The file allowed to derive this owner's facts. */
  home: string
  /** The node's default path, proven to trip when used to decide a path. */
  defaultPath: string
  /** The env variable naming another file, proven to trip when read outside the owner. */
  env: string
  /** Every variable the path travels under, each proven to be caught by the read rule. */
  vars: string[]
  rules: OwnerRule[]
  allows: AllowEntry[]
  /** Every planted case the owner's own tripwire had, plus its commented fence. */
  planted: Planted[]
  /** What those planted cases report, sorted (`file rule`). */
  hits: string[]
  /** One hit whose sentence is asserted whole. */
  probe: { file: string, expected: RegExp }
}

const OWNERS: OwnerCase[] = [
  {
    label: 'fstab',
    instance: 'fstabFile',
    home: 'services/fstab-file.ts',
    defaultPath: '/etc/fstab',
    env: 'ANAS_FSTAB_PATH',
    vars: ['fstabPath'],
    rules: [
      { name: 'read', re: /(readFile|readFileSync|readConfig|readConfigOr|open|createReadStream)\([^)]*fstab/i, home: 'services/fstab-file.ts', message: 'reads the fstab itself: use fstabFile.read (three answers) or fstabFile.readAbsentAsEmpty (services/fstab-file.ts)' },
      { name: 'handle-read', re: /\.readFile\(/, home: 'services/fstab-file.ts', message: 'reads a file through a handle: the fstab is read by fstabFile.read / fstabFile.readAbsentAsEmpty (services/fstab-file.ts)' },
      { name: 'path', re: /(\?\?|\|\||=) ["']\/etc\/fstab["']|process\.env\.ANAS_FSTAB_PATH|join\([^)]*["']fstab["']/, home: 'services/fstab-file.ts', message: 'decides the fstab path: use fstabFile.configuredPath() / fstabFile.resolvedPath() (services/fstab-file.ts)' },
      { name: 'text', re: /serializeFstabDoc/, home: 'parsers/fstab.ts', message: 'edits the fstab document by hand: ask the fstab owner (services/fstab-owner.ts) for a text-in, text-out function' },
      { name: 'line', re: /parseFstabDoc\(/, home: 'parsers/fstab.ts', message: 'scans the fstab document for a line: ask the fstab owner (services/fstab-owner.ts) — mountLine / linesFor / displayLine' },
      { name: 'handscan', re: /[A-Za-z_$]*[fF]stab[A-Za-z_$]*\.split\(/, home: 'parsers/fstab.ts', message: 'scans the fstab text line by line: ask the fstab owner (services/fstab-owner.ts) (mountLine / linesFor / hasExactLine / replaceExactLine)' },
      { name: 'write', re: /(writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|copyFile|copyFileSync|rename|renameSync|writeFileAtomic)\([^)]*fstab/i, home: 'services/config-writer.ts', message: 'writes the fstab or its backup outside the config writer: edit through editConfig(fstabPath, edit), and a backup scrub through writeFileAtomic under withFileLock(fstabPath) (services/config-writer.ts)' },
    ],
    allows: [
      { rule: 'path', file: 'server.ts', pattern: /const envFstabPath = process\.env\.ANAS_FSTAB_PATH/, max: 1, reason: 'server.ts asks whether the operator set a path, for mock seeding' },
      { rule: 'write', file: 'server.ts', pattern: /copyFileSync\(join\(mountsFixtures, 'fstab-anas-managed'\), fstabPath\)/, max: 1, reason: 'server.ts seeds the mock-mode copy of the fstab once at startup — not an edit of the node\'s file' },
    ],
    planted: [
      { file: 'breaks-read.ts', text: 'const text = await readFile(fstabPath, \'utf8\')\n' },
      { file: 'breaks-open.ts', text: 'const fh = await open(fstabPath, \'r\')\n' },
      { file: 'breaks-handle.ts', text: 'const text = await fh.readFile(\'utf8\')\n' },
      { file: 'breaks-path.ts', text: 'const fallback = opts.path ?? \'/etc/fstab\'\n' },
      { file: 'breaks-join.ts', text: 'const p = join(\'/etc\', \'fstab\')\n' },
      { file: 'breaks-quote.ts', text: 'const p = "/etc/fstab"\n' },
      { file: 'breaks-text.ts', text: 'const out = serializeFstabDoc(doc)\n' },
      { file: 'breaks-line.ts', text: 'const doc = parseFstabDoc(text)\n' },
      { file: 'breaks-scan.ts', text: 'const lines = fstabText.split(\'\\n\')\n' },
      { file: 'breaks-write.ts', text: 'await writeFileAtomic(opts.fstabPath, next)\n' },
      { file: 'commented.ts', text: [
        '// const text = await readFile(fstabPath, \'utf8\')',
        '// const fh = await open(fstabPath, \'r\')',
        '// const text = await fh.readFile(\'utf8\')',
        '// const fallback = opts.path ?? \'/etc/fstab\'',
        '// const p = join(\'/etc\', \'fstab\')',
        '// const p = "/etc/fstab"',
        '// const out = serializeFstabDoc(doc)',
        '/* const doc = parseFstabDoc(text) */',
        '// const lines = fstabText.split(\'\\n\')',
        '// await writeFileAtomic(opts.fstabPath, next)',
        'const nothing = 1',
        '',
      ].join('\n') },
    ],
    hits: [
      'breaks-handle.ts handle-read',
      'breaks-join.ts path',
      'breaks-line.ts line',
      'breaks-open.ts read',
      'breaks-path.ts path',
      'breaks-quote.ts path',
      'breaks-read.ts read',
      'breaks-scan.ts handscan',
      'breaks-text.ts text',
      'breaks-write.ts write',
    ],
    probe: { file: 'breaks-text.ts', expected: /^breaks-text\.ts:1: .*edits the fstab document by hand: ask the fstab owner \(services\/fstab-owner\.ts\) for a text-in, text-out function$/ },
  },
  {
    label: 'smb.conf',
    instance: 'smbConfFile',
    home: 'services/smb-conf-file.ts',
    defaultPath: '/etc/samba/smb.conf',
    env: 'SMB_CONF_PATH',
    vars: ['smbConfPath'],
    rules: [
      { name: 'literal', re: /\/etc\/samba\/smb\.conf/, home: 'services/smb-conf-file.ts', message: 'names the node\'s smb.conf path: use smbConfFile.configuredPath() / smbConfFile.resolvedPath() (services/smb-conf-file.ts)' },
      { name: 'env', re: /process\.env(?:\.SMB_CONF_PATH|\[['"`]SMB_CONF_PATH['"`]\])/, home: 'services/smb-conf-file.ts', message: 'reads SMB_CONF_PATH itself: use smbConfFile.configuredPath() / smbConfFile.resolvedPath() (services/smb-conf-file.ts)' },
      { name: 'read', re: /(readFile|readFileSync|readConfig)\([^)]*\bsmbConf(?:Path)?\b/, home: 'services/smb-conf-file.ts', message: 'reads the smb.conf itself: use smbConfFile.read (three answers) or smbConfFile.readAbsentAsEmpty (services/smb-conf-file.ts)' },
    ],
    allows: [],
    planted: [
      { file: 'breaks-literal.ts', text: 'const fallback = \'/etc/samba/smb.conf\'\n' },
      { file: 'breaks-env.ts', text: 'const p = process.env.SMB_CONF_PATH\n' },
      { file: 'breaks-env-bracket.ts', text: 'const p = process.env[\'SMB_CONF_PATH\']\n' },
      { file: 'breaks-read.ts', text: 'const text = await readFile(smbConfPath, \'utf8\')\n' },
      { file: 'breaks-read-config.ts', text: 'const text = await readConfig(opts.smbConfPath)\n' },
      { file: 'commented.ts', text: [
        '// const fallback = \'/etc/samba/smb.conf\'',
        '// const p = process.env.SMB_CONF_PATH',
        '// const text = await readFile(smbConfPath, \'utf8\')',
        '/* const text = await readConfig(opts.smbConfPath) */',
        'const nothing = 1',
        '',
      ].join('\n') },
    ],
    hits: [
      'breaks-env-bracket.ts env',
      'breaks-env.ts env',
      'breaks-literal.ts literal',
      'breaks-read-config.ts read',
      'breaks-read.ts read',
    ],
    probe: { file: 'breaks-env.ts', expected: /^breaks-env\.ts:1: .*reads SMB_CONF_PATH itself: use smbConfFile\.configuredPath\(\) \/ smbConfFile\.resolvedPath\(\) \(services\/smb-conf-file\.ts\)$/ },
  },
  {
    label: 'exports',
    instance: 'exportsFile',
    home: 'services/exports-file.ts',
    defaultPath: '/etc/exports',
    env: 'ANAS_EXPORTS_PATH',
    vars: ['exportsPath', 'exportsFile'],
    rules: [
      { name: 'literal', re: /(\?\?|\|\||=) ["']\/etc\/exports["']/, home: 'services/exports-file.ts', message: 'names the node\'s exports path: use exportsFile.configuredPath() / exportsFile.resolvedPath() (services/exports-file.ts)' },
      { name: 'env', re: /process\.env(?:\.ANAS_EXPORTS_PATH|\[['"`]ANAS_EXPORTS_PATH['"`]\])/, home: 'services/exports-file.ts', message: 'reads ANAS_EXPORTS_PATH itself: use exportsFile.configuredPath() / exportsFile.resolvedPath() (services/exports-file.ts)' },
      { name: 'read', re: /(readFile|readFileSync|readConfig|readConfigOr)\([^)]*(?:\b(?:exportsPath|exportsFile)\b|["'`]\/etc\/exports["'`])/, home: 'services/exports-file.ts', message: 'reads the exports file itself: use exportsFile.read (three answers) or exportsFile.readAbsentAsEmpty (services/exports-file.ts)' },
    ],
    allows: [
      { rule: 'literal', file: 'services/exportfs-reload.ts', pattern: /const EXPORTS_FILE = '\/etc\/exports'/, max: 1, reason: 'the file `exportfs -ra` itself re-reads, so its own name can be dropped from exportfs error lines — a different fact from the path ANAS was configured with (the constant moved out of the owner with the scanner, own.14 a3)' },
    ],
    planted: [
      { file: 'breaks-literal-qq.ts', text: 'const fallback = opts.path ?? \'/etc/exports\'\n' },
      { file: 'breaks-literal-or.ts', text: 'const p = fromEnv || \'/etc/exports\'\n' },
      { file: 'breaks-literal-eq.ts', text: 'const EXPORTS_FILE = \'/etc/exports\'\n' },
      { file: 'breaks-env.ts', text: 'const p = process.env.ANAS_EXPORTS_PATH\n' },
      { file: 'breaks-env-bracket.ts', text: 'const p = process.env[\'ANAS_EXPORTS_PATH\']\n' },
      { file: 'breaks-read.ts', text: 'const text = await readFile(exportsPath, \'utf8\')\n' },
      { file: 'breaks-read-file.ts', text: 'const text = readFileSync(exportsFile, \'utf8\')\n' },
      { file: 'breaks-read-config.ts', text: 'const text = await readConfig(opts.exportsPath)\n' },
      { file: 'breaks-read-config-or.ts', text: 'const t = await readConfigOr(ctx.exportsPath)\n' },
      { file: 'breaks-read-literal.ts', text: 'const t = await readFile(\'/etc/exports\', \'utf8\')\n' },
      { file: 'commented.ts', text: [
        '// const fallback = opts.path ?? \'/etc/exports\'',
        '// const p = fromEnv || \'/etc/exports\'',
        '// const EXPORTS_FILE = \'/etc/exports\'',
        '// const p = process.env.ANAS_EXPORTS_PATH',
        '// const text = await readFile(exportsPath, \'utf8\')',
        '// const text = readFileSync(exportsFile, \'utf8\')',
        '// const text = await readConfig(opts.exportsPath)',
        '/* const t = await readConfigOr(ctx.exportsPath) */',
        'const nothing = 1',
        '',
      ].join('\n') },
    ],
    hits: [
      'breaks-env-bracket.ts env',
      'breaks-env.ts env',
      'breaks-literal-eq.ts literal',
      'breaks-literal-or.ts literal',
      'breaks-literal-qq.ts literal',
      'breaks-read-config-or.ts read',
      'breaks-read-config.ts read',
      'breaks-read-file.ts read',
      'breaks-read-literal.ts read',
      'breaks-read.ts read',
    ],
    probe: { file: 'breaks-read-config.ts', expected: /^breaks-read-config\.ts:1: .*reads the exports file itself: use exportsFile\.read \(three answers\) or exportsFile\.readAbsentAsEmpty \(services\/exports-file\.ts\)$/ },
  },
]

/**
 * The lines the table's own facts are proved with: the default literal used to
 * decide a path, the env name read outside the owner, a bare read of every
 * variable the path travels under, and the sanctioned readers — which must not
 * trip a rule.
 */
function standardPlanted(o: OwnerCase): Planted[] {
  return [
    { file: 'standard-default.ts', text: `const fallback = opts.path ?? '${o.defaultPath}'\n` },
    { file: 'standard-env.ts', text: `const p = process.env.${o.env}\n` },
    ...o.vars.map(v => ({ file: `standard-read-${v}.ts`, text: `const text = await readFile(${v}, 'utf8')\n` })),
    { file: 'standard-allowed.ts', text: `await ${o.instance}.read(${o.vars[0]})\nawait ${o.instance}.readAbsentAsEmpty(${o.vars[0]})\n` },
  ]
}

for (const owner of OWNERS) {
  describe(`the ${owner.label} owners: no owned fact derived outside its owner`, () => {
    const scan = scanOwners(SRC, owner.rules, owner.allows)

    it(`the daemon tree holds no second path to a ${owner.label} fact`, () => {
      assert.deepEqual(scan.hits.map(scan.describeHit), [])
    })

    it('every allow entry still allows something real', () => {
      assert.deepEqual(scan.gone.map(scan.describeGone), [])
    })
  })

  describe(`the ${owner.label} scan proves each rule (and the comment fence) on planted files`, () => {
    const root = mkdtempSync(join(tmpdir(), `config-file-owners-${owner.label.replace(/\./g, '-')}-`))
    for (const planted of owner.planted)
      writeFileSync(join(root, planted.file), planted.text)
    const standard = standardPlanted(owner)
    for (const planted of standard)
      writeFileSync(join(root, planted.file), planted.text)

    const scan = scanOwners(root, owner.rules, [])
    const reported = scan.hits.filter(h => !h.file.startsWith('standard-'))

    it('each planted file is reported once, under its own rule; the commented file is not reported', () => {
      assert.deepEqual(reported.map(h => `${h.file} ${h.rule}`).sort(), owner.hits)
    })

    it('the default literal, the env name and a bare read of every variable all trip', () => {
      for (const planted of standard.filter(p => p.file !== 'standard-allowed.ts')) {
        assert.ok(
          scan.hits.some(h => h.file === planted.file),
          `${owner.label}: ${planted.file} (${planted.text.trim()}) trips no rule`,
        )
      }
    })

    it('the sanctioned readers do not trip any rule', () => {
      assert.deepEqual(scan.hits.filter(h => h.file === 'standard-allowed.ts').map(scan.describeHit), [])
    })

    it('a hit names the file and line and says which owner to ask', () => {
      const hit = scan.hits.find(h => h.file === owner.probe.file)!
      assert.equal(hit.line, 1)
      assert.match(scan.describeHit(hit), owner.probe.expected)
    })
  })
}

/**
 * The parser boundary (own.12): what an owned file's text MEANS is parsed
 * only by that file's owner. A consumer asks the owner's question — fstab:
 * `fstabMounts.read` (text and every entry line) and the text questions;
 * exports: `nfsExports.pathsOf` / `pathsIn` / `clientsText`; mdadm.conf: the
 * `read` answer's `pins` and `program`; smb.conf: `smbShares.sharesOf` /
 * `sharesIn` and the other text questions — never the parser. No allow
 * entries: the owner file is the only importer. The scan skips `__tests__`
 * directories (a parser's own test may import it).
 */
const PARSER_BOUNDARIES: { label: string, parser: string, home: string, planted: Planted[], allows?: AllowEntry[] }[] = [
  { label: 'fstab', parser: 'parsers/fstab.js', home: 'services/fstab-owner.ts', planted: [
    { file: 'breaks-import.ts', text: 'import { parseFstab } from \'../parsers/fstab.js\'\n' },
    { file: 'breaks-dynamic.ts', text: 'const late = () => import(\'../parsers/fstab.js\')\n' },
  ], allows: [
    { rule: 'parser-import', file: 'services/fstab-entry.ts', pattern: /from '\.\.\/parsers\/fstab\.js'/, max: 1, reason: 'services/fstab-entry.ts is the entry record\'s home (own.14 b): every name it exports is used INSIDE the parser (the enable/disable ops, the serializer and its option builders, addNewMount\'s guard, cifsAuthToken in the option split, the legacy-marker reader), so the definitions stay there and the record holds direct references instead of moving them' },
  ] },
  { label: 'exports', parser: 'parsers/exports.js', home: 'services/exports-owner.ts', planted: [
    { file: 'breaks-import.ts', text: 'import { parseExports } from \'../parsers/exports.js\'\n' },
    { file: 'breaks-dynamic.ts', text: 'const late = () => import(\'../parsers/exports.js\')\n' },
  ] },
  { label: 'mdadm.conf', parser: 'parsers/mdadm-conf.js', home: 'services/mdadm-conf-owner.ts', planted: [
    { file: 'breaks-import.ts', text: 'import { getProgram } from \'../parsers/mdadm-conf.js\'\n' },
    { file: 'breaks-dynamic.ts', text: 'const late = () => import(\'../parsers/mdadm-conf.js\')\n' },
  ] },
  { label: 'smb.conf', parser: 'parsers/smb-conf.js', home: 'services/smb-conf-owner.ts', planted: [
    { file: 'breaks-import.ts', text: 'import { parseSmbConf } from \'../parsers/smb-conf.js\'\n' },
    { file: 'breaks-dynamic.ts', text: 'const late = () => import(\'../parsers/smb-conf.js\')\n' },
  ], allows: [
    { rule: 'parser-import', file: 'services/smb-share.ts', pattern: /from '\.\.\/parsers\/smb-conf\.js'/, max: 1, reason: 'services/smb-share.ts is the share record\'s home (own.14 b): sectionKey folds with the parser\'s Samba table, hasCustomVfsObjects with its composer, and the custom-vfs sentence is thrown by the parser\'s own in-job guard — the record holds direct references instead of moving the definitions' },
  ] },
]

for (const boundary of PARSER_BOUNDARIES) {
  describe(`the ${boundary.label} parser is imported only by its owner`, () => {
    const rule: OwnerRule = {
      name: 'parser-import',
      re: new RegExp(`(?:from\\s+['"][^'"]*|import\\s*\\(\\s*['"][^'"]*)${boundary.parser.replace(/\./g, '\\.')}['"]`),
      home: boundary.home,
      message: `imports ${boundary.parser} outside its owner: ask ${boundary.home}`,
    }

    it('no production file imports the parser outside its owner and its allowed doors', () => {
      assert.deepEqual(scanOwners(SRC, [rule], boundary.allows ?? []).hits.map(h => `${h.file}:${h.line}`), [])
    })

    it('every allow entry still allows something real', () => {
      assert.deepEqual(scanOwners(SRC, [rule], boundary.allows ?? []).gone.map(e => `${e.rule} in ${e.file} — ${e.reason}`), [])
    })

    it('a planted static or dynamic import trips the rule, and a commented one does not', () => {
      const root = mkdtempSync(join(tmpdir(), `parser-import-${boundary.label.replace(/\W/g, '-')}-`))
      for (const planted of boundary.planted)
        writeFileSync(join(root, planted.file), planted.text)
      for (const planted of boundary.planted)
        writeFileSync(join(root, `commented-${planted.file}`), `// ${planted.text}`)
      const scan = scanOwners(root, [rule], [])
      assert.deepEqual(scan.hits.map(h => h.file).sort(), boundary.planted.map(p => p.file).sort())
    })
  })
}

/**
 * The shared change sequence (own.14 a): the lock-held config edit that carries
 * a decision, and the one catch for the writer's failures, live in
 * services/config-change.ts. `editConfig` is called there and DEFINED by its
 * own writer, plus the sites that have no decision to make, each named with its
 * reason below. services/fstab-owner.ts's backup scrub is NOT such a site: it
 * edits the `.bak` itself with `writeFileAtomic` under the file's lock, never
 * through `editConfig`. The failure classes are caught only in the shared catch,
 * with one named survivor: rclone.conf is a separate tree whose own writer
 * throws `ConfigConflictError` (cr.16), and routes/cloud.ts turns that error
 * into its reload-and-retry sentence — the shared sequence never produces it.
 */
const CHANGE_RULES: OwnerRule[] = [
  { name: 'sequence-edit', re: /editConfig\(/, home: 'services/config-change.ts', message: 'calls the config writer outside services/config-change.ts: run the change through applyConfigChange (the decision and the one catch live there, own.14 a)' },
  { name: 'sequence-catch', re: /instanceof Config(?:Conflict|Backup)Error/, home: 'services/config-change.ts', message: 'catches a config-writer failure outside services/config-change.ts: the shared catch there maps them (applyConfigChange, own.14 a)' },
]

const CHANGE_ALLOWS: AllowEntry[] = [
  { rule: 'sequence-edit', file: 'services/config-writer.ts', pattern: /export async function editConfig\(/, max: 1, reason: 'the writer DEFINES editConfig; the shared sequence is the one call site that hands it a decision' },
  { rule: 'sequence-edit', file: 'services/exports-owner.ts', pattern: /await editConfig\(path, current => \(current === writtenText \? previous : current\), \{ backup: false \}\)/, max: 1, reason: 'the restore of a rejected write: puts the previous bytes back, no decision to make and no fresh backup (own.12d b) — the one decision-less editConfig left' },
  { rule: 'sequence-catch', file: 'routes/cloud.ts', pattern: /if \(err instanceof ConfigConflictError\)/, max: 1, reason: 'rclone.conf is a separate tree: its own writer throws ConfigConflictError (cr.16) and this catch turns it into the reload-and-retry sentence — it never comes from the shared sequence' },
]

describe('the shared change sequence: one lock-held edit with a decision, one catch', () => {
  const scan = scanOwners(SRC, CHANGE_RULES, CHANGE_ALLOWS)

  it('no production file calls editConfig or catches its failures outside the shared sequence', () => {
    assert.deepEqual(scan.hits.map(scan.describeHit), [])
  })

  it('every allow entry still allows something real', () => {
    assert.deepEqual(scan.gone.map(scan.describeGone), [])
  })
})

/**
 * The owner's surface (own.14 b): ONE read, FOUR changes and ONE group of pure
 * text views. A consumer asks the read, hands a change as data, reads a text
 * through `text`, and asks the share RECORD (services/smb-share.ts) what a
 * name or a record means. A new name here is a deliberate edit to this list —
 * the surface is the contract, not the file.
 */
describe('the smb.conf owner surface: one read, four changes, one group of text views', () => {
  it('the members of smbShares are exactly the read, the four changes and the text group', () => {
    assert.deepEqual(Object.keys(smbShares), ['sharesOf', 'create', 'patch', 'remove', 'patchGlobal', 'text'])
  })

  it('the members of smbShares.text are exactly the pure views over text', () => {
    assert.deepEqual(
      Object.keys(smbShares.text),
      ['shares', 'section', 'share', 'global', 'otherConfiguration', 'identityReferences', 'recycleTargets', 'revision', 'globalRevision', 'quotedListRefused', 'preview'],
    )
  })
})

/**
 * The fstab owner's surface (own.14 b): ONE read, the changes, the writer's
 * backup-path question (which stays on the surface because the resource-
 * boundary tripwire does not let a route import a writer operation), and ONE
 * group of pure text views. A consumer asks the read, hands a change as data,
 * reads a text through `text`, and asks the entry RECORD
 * (services/fstab-entry.ts) what a record or its fstype means. A new name here
 * is a deliberate edit to this list — the surface is the contract, not the
 * file.
 */
describe('the fstab owner surface: one read, the changes, one group of text views', () => {
  it('the members of fstabMounts are exactly the read, the changes, the backup path and the text group', () => {
    assert.deepEqual(Object.keys(fstabMounts), ['read', 'create', 'replace', 'enable', 'disable', 'remove', 'addOptions', 'edit', 'scrubBackup', 'backupPathFor', 'text'])
  })

  it('the members of fstabMounts.text are exactly the pure views over text', () => {
    assert.deepEqual(
      Object.keys(fstabMounts.text),
      ['entries', 'getMount', 'hasMount', 'mountLine', 'linesFor', 'displayLine', 'cifsCredentialTokenScan', 'carriesAutomount', 'referencesPath', 'hasExactMountLine', 'item'],
    )
  })
})

/**
 * The two fstab compositions (own.14 b): they write fstab bytes, so the owner
 * composes inside its verbs and no other production file imports or calls them
 * — `addMount` lives in `edit`'s data composition (remove FIRST, then append)
 * and `removeMount` there and in `remove`. The parser DEFINES both, and its
 * `addNewMount` delegates to `addMount` under its own exists guard: those three
 * lines are the allow entries.
 */
const FSTAB_COMPOSITION_RULES: OwnerRule[] = [
  { name: 'fstab-composition', re: /import\s*\{[^}]*\b(?:addMount|removeMount)\b|\b(?:addMount|removeMount)\s*\(/, home: 'services/fstab-owner.ts', message: 'composes fstab text outside the owner: ask fstabMounts.create / edit / remove (services/fstab-owner.ts, own.14 b)' },
]

const FSTAB_COMPOSITION_ALLOWS: AllowEntry[] = [
  { rule: 'fstab-composition', file: 'parsers/fstab.ts', pattern: /export function (addMount|removeMount)\(/, max: 2, reason: 'the parser DEFINES the two compositions; the owner holds the only calls (own.14 b)' },
  { rule: 'fstab-composition', file: 'parsers/fstab.ts', pattern: /return addMount\(text, entry\)/, max: 1, reason: 'addNewMount is the parser\'s exists-guard variant: it refuses a mountpoint that already has a line, then delegates to addMount — its own definition, its own one call' },
]

describe('the fstab compositions: only the owner calls them', () => {
  const scan = scanOwners(SRC, FSTAB_COMPOSITION_RULES, FSTAB_COMPOSITION_ALLOWS)

  it('no production file imports or calls an fstab composition outside the owner', () => {
    assert.deepEqual(scan.hits.map(scan.describeHit), [])
  })

  it('every allow entry still allows something real', () => {
    assert.deepEqual(scan.gone.map(scan.describeGone), [])
  })
})

/**
 * The four composition functions (own.14 b): they write smb.conf bytes, so the
 * owner composes inside its verbs and no other production file imports or calls
 * them — `addShare` lives in `create`, `updateShare` in `patch` and
 * `text.preview`, `addMissingGrantParams` in `patch`, `updateGlobal` in
 * `patchGlobal`. The parser's own definitions are the single allow entry.
 */
const COMPOSITION_RULES: OwnerRule[] = [
  { name: 'composition', re: /import\s*\{[^}]*\b(?:addShare|updateShare|addMissingGrantParams|updateGlobal)\b|\b(?:addShare|updateShare|addMissingGrantParams|updateGlobal)\s*\(/, home: 'services/smb-conf-owner.ts', message: 'composes smb.conf text outside the owner: ask smbShares.create / patch / patchGlobal (services/smb-conf-owner.ts, own.14 b)' },
]

const COMPOSITION_ALLOWS: AllowEntry[] = [
  { rule: 'composition', file: 'parsers/smb-conf.ts', pattern: /export function (addShare|updateShare|addMissingGrantParams|updateGlobal)\(/, max: 4, reason: 'the parser DEFINES the four compositions; the owner holds the only calls (own.14 b)' },
]

describe('the smb.conf compositions: only the owner calls them', () => {
  const scan = scanOwners(SRC, COMPOSITION_RULES, COMPOSITION_ALLOWS)

  it('no production file imports or calls a composition outside the owner', () => {
    assert.deepEqual(scan.hits.map(scan.describeHit), [])
  })

  it('every allow entry still allows something real', () => {
    assert.deepEqual(scan.gone.map(scan.describeGone), [])
  })
})

describe('the composition scan proves each rule (and the comment fence) on planted files', () => {
  const planted: Planted[] = [
    { file: 'breaks-import.ts', text: 'import { addShare } from \'../parsers/smb-conf.js\'\nconst next = addShare(text, req)\n' },
    { file: 'breaks-call.ts', text: 'const next = updateShare(text, \'media\', req)\n' },
    { file: 'breaks-grant-call.ts', text: 'const next = addMissingGrantParams(text, \'media\')\n' },
    { file: 'breaks-global-call.ts', text: 'const next = updateGlobal(text, req)\n' },
    { file: 'commented.ts', text: [
      '// import { addShare } from \'../parsers/smb-conf.js\'',
      '// const next = addShare(text, req)',
      '/* const next = updateShare(text, \'media\', req) */',
      'const nothing = 1',
      '',
    ].join('\n') },
  ]
  const root = mkdtempSync(join(tmpdir(), 'smb-compositions-'))
  for (const p of planted)
    writeFileSync(join(root, p.file), p.text)
  const scan = scanOwners(root, COMPOSITION_RULES, [])

  it('each planted file is reported once per matching line; the commented file is not reported', () => {
    assert.deepEqual(scan.hits.map(h => `${h.file} ${h.rule}`).sort(), [
      'breaks-call.ts composition',
      'breaks-global-call.ts composition',
      'breaks-grant-call.ts composition',
      'breaks-import.ts composition',
      'breaks-import.ts composition',
    ])
  })

  it('a hit names the file and line and says which owner to ask', () => {
    const hit = scan.hits.find(h => h.file === 'breaks-call.ts')!
    assert.equal(hit.line, 1)
    assert.match(scan.describeHit(hit), /^breaks-call\.ts:1: .*composes smb.conf text outside the owner: ask smbShares\.create \/ patch \/ patchGlobal \(services\/smb-conf-owner\.ts, own\.14 b\)$/)
  })
})

describe('the change-sequence scan proves each rule (and the comment fence) on planted files', () => {
  const planted: Planted[] = [
    { file: 'breaks-edit.ts', text: 'wrote = await editConfig(path, transform)\n' },
    { file: 'breaks-catch-conflict.ts', text: 'if (err instanceof ConfigConflictError)\n' },
    { file: 'breaks-catch-backup.ts', text: 'if (err instanceof ConfigBackupError)\n' },
    { file: 'commented.ts', text: [
      '// wrote = await editConfig(path, transform)',
      '/* if (err instanceof ConfigConflictError) */',
      'if (err instanceof ConfigBackupError)',
      '',
    ].join('\n') },
  ]
  const root = mkdtempSync(join(tmpdir(), 'change-sequence-'))
  for (const p of planted)
    writeFileSync(join(root, p.file), p.text)
  const scan = scanOwners(root, CHANGE_RULES, [])

  it('each planted file is reported once, under its own rule; the commented lines are not reported', () => {
    assert.deepEqual(scan.hits.map(h => `${h.file} ${h.rule}`).sort(), [
      'breaks-catch-backup.ts sequence-catch',
      'breaks-catch-conflict.ts sequence-catch',
      'breaks-edit.ts sequence-edit',
      'commented.ts sequence-catch',
    ])
  })

  it('a hit names the file and line and says where to go instead', () => {
    const hit = scan.hits.find(h => h.file === 'breaks-edit.ts')!
    assert.equal(hit.line, 1)
    assert.match(scan.describeHit(hit), /^breaks-edit\.ts:1: .*run the change through applyConfigChange \(the decision and the one catch live there, own\.14 a\)$/)
  })
})

/**
 * The four unit-store surfaces (own.14 b): each kind's store is the factory's
 * ONE face — the units group, one list read, one single-unit read, one pair
 * read, the write and the remove, and the kind's sentences — with that kind's
 * own extras on top. The snapshot store takes only the factory members a
 * schedule can use (its docblock says why it does not spread the factory) and
 * adds its own. A new name here is a deliberate edit to this list: the surface
 * is the contract, not the file.
 */
describe('the unit-store surfaces: one face per kind, one units group, one says group', () => {
  const dir = mkdtempSync(join(tmpdir(), 'unit-store-surface-'))
  const FACTORY = [
    'units',
    'list',
    'warnSkippedUnits',
    'readAllTasks',
    'get',
    'entry',
    'put',
    'remove',
    'says',
    'deriveTaskStatus',
    'readRecentJournal',
    'gateRun',
    'readRunActive',
    'startService',
    'taskRunInFlight',
    'runningDirectJobFields',
    'clearCancelledRunFailedState',
  ]

  it('backupTasks is the factory face plus its supervisor and warnings', () => {
    assert.deepEqual(Object.keys(backupTasks(dir)), [...FACTORY, 'superviseRun', 'collectWarnings'])
  })

  it('cloudTasks is the factory face plus its supervisor, remote-reference read and warnings', () => {
    assert.deepEqual(Object.keys(cloudTasks(dir)), [...FACTORY, 'superviseRun', 'tasksReferencingRemote', 'collectWarnings'])
  })

  it('replicationTasks is the factory face plus its ZFS status', () => {
    assert.deepEqual(Object.keys(replicationTasks(dir)), [...FACTORY, 'deriveStatus', 'collectStatuses'])
  })

  it('snapshotSchedules takes only the factory members a schedule can use, plus its own', () => {
    assert.deepEqual(Object.keys(snapshotSchedules(dir)), [
      'list',
      'warnSkippedUnits',
      'readAllTasks',
      'get',
      'entry',
      'readRecentJournal',
      'put',
      'remove',
      'says',
      'readScheduleList',
      'deriveStatus',
      'deriveDetail',
      'collectStatuses',
      'collectWarnings',
    ])
  })

  it('the units group is the directory and the service unit name and path', () => {
    assert.deepEqual(Object.keys(backupTasks(dir).units), ['dir', 'name', 'path'])
  })

  it('the says group is the three sentences', () => {
    assert.deepEqual(Object.keys(backupTasks(dir).says), ['unreadableRefusal', 'unreadableMessage', 'runConflict'])
  })
})
