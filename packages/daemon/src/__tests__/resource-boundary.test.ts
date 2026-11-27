import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

/**
 * The resource boundary, enforced on the source itself (own.7, operator
 * 2026-11-26): "any operation over the now 'owned' classes needs to go
 * through the classes - no direct access, read, manipulation allowed."
 *
 * A file can only be touched through three doors: the filesystem module, the
 * config writer's operations, and the per-file lock. This test reads every
 * production file's IMPORTS of those three and holds them to a list:
 *
 *  - OWNERS may import them: they are the classes that own a resource.
 *  - EXCEPTIONS are the files that still reach a resource themselves. The list
 *    is generated from the tree, so it is complete by construction; it is the
 *    work that remains. It only shrinks: an entry that allows a name its file
 *    no longer imports fails the test, and so does a file that imports
 *    anything its entry does not list.
 *
 * So code that derives a backup or temp path under another variable name, or
 * reaches a file through a path this test has never heard of, is still caught:
 * to do anything with it, it must import an operation it is not allowed.
 *
 * `family` is a first sorting of the exceptions by the kind of owner that will
 * take them over (config-file, task-unit, source, anas-store) and is corrected
 * as each area is mapped; `unclassified` has not been read yet.
 *
 * The scan parses each source with the TypeScript compiler, so a comment, a
 * commented-out import or a module name inside an ordinary string is neither
 * an access nor a way to satisfy an entry.
 *
 * It reads `.ts` sources only. `services/anas-acl-walk.pl`, the Perl helper
 * the access service runs, changes ownership and ACLs on share trees and is
 * outside this scan. A symbolic link in the source tree is refused, since the
 * walk would not follow it.
 *
 * What it refuses rather than misses: a re-export of a door module; every
 * `require(...)` and every dynamic `import(...)`, whatever their argument
 * (production code has none, and a computed specifier cannot be read); and the
 * names of the runtime back doors to a built-in module (`getBuiltinModule`,
 * `createRequire`) wherever they appear as an identifier, and `binding` read
 * from `process`, plain or qualified (`globalThis.process.binding`).
 *
 * What this cannot see, found by review instead: an operation handed in as an
 * argument; a fact derived a second time from data an owner returned; a
 * back door spelled without those identifiers (an indexed property, a name
 * held only in a string, `Reflect.get`); code built and run from a string
 * (`eval`, `new Function`); and a file read or rewritten by a COMMAND. Commands are not
 * covered at all: nothing here or elsewhere constrains which commands the
 * executor runs (`cat`, `mv`, `rm`, `dd`, `find`, `sort`, `chmod`, `chown`,
 * `setfacl`, `perl` and `rclone` are run today). That is the command family's
 * own boundary, still to be built.
 */

const SRC = fileURLToPath(new URL('..', import.meta.url))

/**
 * What the config writer exports that touches nothing: its two error classes,
 * the hash helper and the pmxcfs path predicate. EVERYTHING ELSE it exports is an operation, so a new
 * operation added to the writer is held to the boundary without this list
 * being told.
 */
const WRITER_FREE = ['ConfigConflictError', 'ConfigBackupError', 'sha256', 'isPmxcfsPath']

/** The classes that own a resource and may reach it. */
const OWNERS: readonly string[] = [
  'services/config-writer.ts', // the config writer: the one place a config file is written
  'services/file-lock.ts', // the per-file lock
  'services/config-file-owner.ts', // the standard config-file owner
  'services/smb-conf-file.ts', // the smb.conf owner: Samba's candidate check writes a private temp
]

interface Exception {
  file: string
  family: 'config-file' | 'task-unit' | 'source' | 'anas-store' | 'unclassified'
  fs: string[]
  writer: string[]
  lock: string[]
}

/** Generated 2026-11-26 from main 0e1c901a7. Remove a name when its file stops importing it; never add one. */
const EXCEPTIONS: Exception[] = [
  { file: 'bin/selfheal-mirror.ts', family: 'unclassified', fs: ['readFile', 'writeFile'], writer: [], lock: [] },
  { file: 'bin/selfheal-parity.ts', family: 'unclassified', fs: ['readFile', 'writeFile'], writer: [], lock: [] },
  { file: 'bin/selfheal-repair.ts', family: 'unclassified', fs: ['writeFile'], writer: [], lock: [] },
  { file: 'executor/mock.ts', family: 'unclassified', fs: ['readlinkSync'], writer: [], lock: [] },
  { file: 'executor/prod.ts', family: 'unclassified', fs: ['close', 'fsync', 'open', 'readFileSync'], writer: [], lock: [] },
  { file: 'index.ts', family: 'unclassified', fs: ['chmodSync', 'existsSync', 'statSync', 'unlinkSync'], writer: [], lock: [] },
  { file: 'parsers/iscsi-initiator.ts', family: 'source', fs: ['readFile'], writer: [], lock: [] },
  { file: 'parsers/lio-saveconfig.ts', family: 'source', fs: ['readFile'], writer: [], lock: [] },
  { file: 'parsers/pve-storage.ts', family: 'source', fs: ['readFile'], writer: [], lock: [] },
  { file: 'recycle-purge.ts', family: 'unclassified', fs: ['constants', 'lstat', 'open', 'readdir', 'rmdir', 'unlink'], writer: [], lock: [] },
  { file: 'routes/ahr-mutate.ts', family: 'unclassified', fs: ['lstat'], writer: [], lock: [] },
  { file: 'routes/backup.ts', family: 'source', fs: ['readFile'], writer: [], lock: [] },
  { file: 'routes/cloud.ts', family: 'unclassified', fs: ['access', 'constants'], writer: [], lock: [] },
  { file: 'routes/dashboard.ts', family: 'source', fs: ['readFile'], writer: [], lock: [] },
  { file: 'routes/fs.ts', family: 'unclassified', fs: ['readdir', 'realpath', 'stat'], writer: [], lock: [] },
  { file: 'routes/mounts.ts', family: 'config-file', fs: ['readFile', 'readdir', 'rm'], writer: ['editConfig', 'writeFileAtomic'], lock: ['withFileLock'] },
  { file: 'routes/replication-remotes.ts', family: 'anas-store', fs: ['readFile', 'rm'], writer: ['writeFileAtomic'], lock: [] },
  { file: 'routes/replication-tasks.ts', family: 'task-unit', fs: ['readFile'], writer: [], lock: [] },
  { file: 'routes/share-identity.ts', family: 'source', fs: ['access', 'constants'], writer: ['readConfig'], lock: [] },
  { file: 'routes/shares-nfs.ts', family: 'config-file', fs: [], writer: ['editConfig'], lock: [] },
  { file: 'routes/shares-smb.ts', family: 'config-file', fs: [], writer: ['editConfig'], lock: [] },
  { file: 'server.ts', family: 'unclassified', fs: ['copyFileSync', 'mkdirSync', 'readFile', 'readFileSync', 'writeFileSync'], writer: [], lock: [] },
  { file: 'services/access-walk.ts', family: 'unclassified', fs: ['lstat'], writer: [], lock: [] },
  { file: 'services/access.ts', family: 'unclassified', fs: ['access', 'constants', 'lstat', 'open', 'readFile', 'readlink'], writer: [], lock: [] },
  { file: 'services/ahr-boot-scan.ts', family: 'config-file', fs: ['readFile'], writer: [], lock: [] },
  { file: 'services/ahr-create.ts', family: 'config-file', fs: [], writer: ['editConfig'], lock: [] },
  { file: 'services/ahr-destroy.ts', family: 'config-file', fs: [], writer: ['editConfig', 'readConfig'], lock: [] },
  { file: 'services/ahr-identity.ts', family: 'config-file', fs: [], writer: ['readConfig'], lock: [] },
  { file: 'services/ahr-intent.ts', family: 'anas-store', fs: ['mkdir', 'readFile', 'readdir', 'rm'], writer: ['writeFileAtomic'], lock: ['withFileLock'] },
  { file: 'services/ahr-mdadm-conf.ts', family: 'config-file', fs: ['lstat', 'realpath'], writer: ['editConfig', 'readConfig'], lock: [] },
  { file: 'services/ahr-snapshots.ts', family: 'unclassified', fs: ['lstat', 'mkdir', 'rmdir'], writer: [], lock: [] },
  { file: 'services/backup-repos.ts', family: 'anas-store', fs: ['chmod', 'mkdir', 'readFile', 'rm'], writer: ['writeFileAtomic'], lock: ['withFileLock'] },
  { file: 'services/backup-restore-files.ts', family: 'unclassified', fs: ['*', 'open', 'unlink'], writer: [], lock: [] },
  { file: 'services/backup-restore.ts', family: 'unclassified', fs: ['constants', 'stat', 'unlink'], writer: [], lock: [] },
  { file: 'services/backup-zvol.ts', family: 'unclassified', fs: ['stat'], writer: [], lock: [] },
  { file: 'services/busy-diagnosis.ts', family: 'source', fs: ['readFile'], writer: [], lock: [] },
  { file: 'services/cloud-preview.ts', family: 'unclassified', fs: ['stat'], writer: [], lock: [] },
  { file: 'services/cloud-runner.ts', family: 'unclassified', fs: ['readdir', 'stat'], writer: [], lock: [] },
  { file: 'services/iscsi-configfs.ts', family: 'unclassified', fs: ['readFile', 'readdir', 'readlink', 'stat'], writer: [], lock: [] },
  { file: 'services/iscsi-mutate.ts', family: 'unclassified', fs: ['open', 'unlink', 'writeFile'], writer: [], lock: [] },
  { file: 'services/iscsi-quarantine.ts', family: 'unclassified', fs: ['stat', 'unlink'], writer: [], lock: [] },
  { file: 'services/iscsi-served.ts', family: 'unclassified', fs: ['stat'], writer: [], lock: [] },
  { file: 'services/iscsi.ts', family: 'unclassified', fs: ['stat'], writer: [], lock: [] },
  { file: 'services/mounts.ts', family: 'config-file', fs: ['chmod', 'constants', 'lstat', 'mkdir', 'mkdtemp', 'open', 'readFile', 'readdir', 'readlink', 'realpath', 'rename', 'rm', 'rmdir', 'writeFile'], writer: ['readConfig', 'writeFileAtomic'], lock: [] },
  { file: 'services/pve-firewall.ts', family: 'source', fs: ['readFile'], writer: [], lock: [] },
  { file: 'services/rclone-config.ts', family: 'anas-store', fs: ['chmod', 'mkdir', 'readFile', 'rm'], writer: ['writeFileAtomic'], lock: ['withFileLock'] },
  { file: 'services/rclone-probe.ts', family: 'anas-store', fs: ['chmod', 'mkdtemp', 'readFile', 'readdir', 'rm', 'stat', 'writeFile'], writer: [], lock: [] },
  { file: 'services/replication-check-units.ts', family: 'task-unit', fs: ['writeFile'], writer: [], lock: [] },
  { file: 'services/replication-remotes.ts', family: 'anas-store', fs: ['mkdir', 'readFile'], writer: ['writeFileAtomic'], lock: ['withFileLock'] },
  { file: 'services/replication-transport.ts', family: 'source', fs: ['readFile'], writer: [], lock: [] },
  { file: 'services/replication-units.ts', family: 'task-unit', fs: ['readFile', 'writeFile'], writer: [], lock: [] },
  { file: 'services/scrub-schedule-units.ts', family: 'task-unit', fs: ['writeFile'], writer: [], lock: [] },
  { file: 'services/scrub-schedules.ts', family: 'task-unit', fs: ['readFile'], writer: [], lock: [] },
  { file: 'services/selfheal-io.ts', family: 'unclassified', fs: ['mkdir', 'mkdtemp', 'readFile', 'rm', 'writeFile'], writer: [], lock: [] },
  { file: 'services/selfheal-repair.ts', family: 'unclassified', fs: ['readdir', 'stat'], writer: [], lock: [] },
  { file: 'services/share-selfservice.ts', family: 'config-file', fs: [], writer: ['editConfig'], lock: [] },
  { file: 'services/snapshot-schedule-units.ts', family: 'task-unit', fs: ['readFile', 'stat', 'writeFile'], writer: [], lock: [] },
  { file: 'services/systemd-unit-store.ts', family: 'task-unit', fs: ['readFile', 'readdir', 'unlink'], writer: [], lock: [] },
  { file: 'services/task-units.ts', family: 'task-unit', fs: ['readFile', 'readdir', 'stat', 'unlink'], writer: ['writeFileAtomic'], lock: [] },
  { file: 'services/unit-run-status.ts', family: 'task-unit', fs: ['stat'], writer: [], lock: [] },
]

type Door = 'fs' | 'writer' | 'lock'
type Reach = Record<Door, string[]>

function doorOf(module: string): Door | null {
  if (module === 'node:fs' || module === 'node:fs/promises' || module === 'fs' || module === 'fs/promises')
    return 'fs'
  if (module.endsWith('/config-writer.js'))
    return 'writer'
  if (module.endsWith('/file-lock.js'))
    return 'lock'
  return null
}

/** Identifiers that reach a built-in module at run time. */
const BACK_DOORS = ['getBuiltinModule', 'createRequire']

/** `process`, or a qualified way to it: `globalThis.process`, `this.process`. Not any `x.binding`. */
function isProcess(node: ts.Expression): boolean {
  return (ts.isIdentifier(node) && node.text === 'process')
    || (ts.isPropertyAccessExpression(node) && node.name.text === 'process')
}

interface Scan { reach: Reach, unread: string[] }

/**
 * What one source imports through the three doors, read from its syntax tree
 * (a type-only import touches nothing), and everything it does that this scan
 * refuses because it could reach a door unseen.
 */
function scanSource(text: string, file = 'planted.ts'): Scan {
  const reach: Reach = { fs: [], writer: [], lock: [] }
  const unread: string[] = []
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const add = (door: Door, name: string): void => {
    if (door === 'writer' && WRITER_FREE.includes(name))
      return
    if (!reach[door].includes(name))
      reach[door].push(name)
  }
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const door = doorOf(node.moduleSpecifier.text)
      const clause = node.importClause
      if (door !== null && clause && !clause.isTypeOnly) {
        if (clause.name)
          add(door, 'default')
        const bindings = clause.namedBindings
        if (bindings && ts.isNamespaceImport(bindings))
          add(door, '*')
        if (bindings && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            if (!element.isTypeOnly)
              add(door, (element.propertyName ?? element.name).text)
          }
        }
      }
      else if (door !== null && !clause) {
        unread.push(`imports ${node.moduleSpecifier.text} for its side effects`)
      }
    }
    else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) && doorOf(node.moduleSpecifier.text) !== null) {
      unread.push(`re-exports from ${node.moduleSpecifier.text}: a door is imported where it is used, never passed on`)
    }
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      unread.push('uses `import x = require(...)`: write a plain import so the boundary can read it')
    }
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      unread.push('uses a dynamic import(): write a plain import so the boundary can read it')
    }
    else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require') {
      unread.push('uses require(): write a plain import so the boundary can read it')
    }
    else if (ts.isIdentifier(node) && BACK_DOORS.includes(node.text)) {
      unread.push(`names ${node.text}, a runtime back door to a built-in module`)
    }
    else if (ts.isPropertyAccessExpression(node) && node.name.text === 'binding' && isProcess(node.expression)) {
      unread.push('names process.binding, a runtime back door to a built-in module')
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return { reach, unread: [...new Set(unread)] }
}

/** Every name a module exports, whatever the form of the export. */
function exportedNames(text: string): string[] {
  const names: string[] = []
  const source = ts.createSourceFile('module.ts', text, ts.ScriptTarget.Latest, true)
  for (const statement of source.statements) {
    if (ts.isExportAssignment(statement)) {
      names.push('default')
      continue
    }
    if (ts.isExportDeclaration(statement)) {
      if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) {
          if (!statement.isTypeOnly && !element.isTypeOnly)
            names.push(element.name.text)
        }
      }
      else {
        names.push('*')
      }
      continue
    }
    const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) ?? [] : []
    if (!modifiers.some(m => m.kind === ts.SyntaxKind.ExportKeyword))
      continue
    if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement))
      continue
    if (modifiers.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)) {
      names.push('default')
    }
    else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name))
          names.push(declaration.name.text)
      }
    }
    else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) && statement.name) {
      names.push(statement.name.text)
    }
  }
  return names
}

/** Production sources, and anything in the tree the walk cannot vouch for. */
function sources(dir: string, links: string[] = []): { files: string[], links: string[] } {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isSymbolicLink()) {
      links.push(path)
    }
    else if (entry.isDirectory()) {
      if (entry.name !== '__tests__' && entry.name !== 'fixtures')
        files.push(...sources(path, links).files)
    }
    else if (entry.name.endsWith('.ts')) {
      files.push(path)
    }
  }
  return { files, links }
}

const DOORS: Door[] = ['fs', 'writer', 'lock']

/** Every way the tree and the list disagree, as sentences. */
function boundaryFindings(scans: Map<string, Scan>, owners: readonly string[], exceptions: Exception[]): string[] {
  const findings: string[] = []
  const byFile = new Map(exceptions.map(e => [e.file, e]))
  for (const [file, { reach, unread }] of scans) {
    for (const what of unread)
      findings.push(`${file} ${what}`)
    if (owners.includes(file))
      continue
    const allowed = byFile.get(file)
    for (const door of DOORS) {
      for (const name of reach[door]) {
        if (!allowed || !allowed[door].includes(name))
          findings.push(`${file} imports ${name} (${door}) and is neither an owner nor allowed it: ask the resource's owner instead`)
      }
    }
  }
  for (const e of exceptions) {
    const reach = scans.get(e.file)?.reach
    for (const door of DOORS) {
      for (const name of e[door]) {
        if (!reach || !reach[door].includes(name))
          findings.push(`${e.file} no longer imports ${name} (${door}): remove it from EXCEPTIONS, the list only shrinks`)
      }
    }
    if (owners.includes(e.file))
      findings.push(`${e.file} is an owner and an exception at once`)
  }
  return findings
}

describe('the resource boundary: only an owner reaches a file', () => {
  const tree = sources(SRC)
  const scans = new Map(tree.files.map(path => [relative(SRC, path), scanSource(readFileSync(path, 'utf8'), path)] as const))

  it('every production file is an owner, an exception, or reaches nothing; nothing reaches a door in a way the scan refuses', () => {
    assert.deepEqual(boundaryFindings(scans, OWNERS, EXCEPTIONS), [])
  })

  it('the source tree holds no symbolic link the walk would skip', () => {
    assert.deepEqual(tree.links.map(path => relative(SRC, path)), [])
  })

  it('says how much is left, by family: a step that takes files off the list lowers these numbers', () => {
    const left: Record<string, number> = {}
    for (const e of EXCEPTIONS)
      left[e.family] = (left[e.family] ?? 0) + 1
    assert.deepEqual(left, { 'unclassified': 26, 'source': 9, 'config-file': 10, 'anas-store': 6, 'task-unit': 9 })
  })

  it('every name the config writer exports is an operation unless it is listed as free', () => {
    const exported = exportedNames(readFileSync(join(SRC, 'services/config-writer.ts'), 'utf8'))
    assert.deepEqual(WRITER_FREE.filter(name => !exported.includes(name)), [], 'a free name the writer no longer exports')
    assert.deepEqual(exported.filter(name => !WRITER_FREE.includes(name)).sort(), ['atomicTmpPath', 'backupPath', 'editConfig', 'readConfig', 'writeFileAtomic'], 'the writer gained or lost an operation: decide whether it touches a file')
  })
})

describe('the boundary check proves itself on planted sources', () => {
  const owners = ['services/owner.ts']
  const allow: Exception[] = [{ file: 'routes/door.ts', family: 'unclassified', fs: ['stat'], writer: [], lock: [] }]
  const tree = (files: Record<string, string>): Map<string, Scan> => new Map(Object.entries(files).map(([f, text]) => [f, scanSource(text)]))
  const short = (found: string[]): string[] => found.map(f => f.split(' and is neither')[0]).sort()

  it('an owner may import anything; an allowed name passes; a type-only import and an error class are free', () => {
    assert.deepEqual(boundaryFindings(tree({
      'services/owner.ts': 'import { readFile, rename } from \'node:fs/promises\'\nimport { editConfig } from \'./config-writer.js\'\n',
      'routes/door.ts': 'import { stat } from \'node:fs/promises\'\nimport type { Stats } from \'node:fs\'\nimport { ConfigConflictError } from \'../services/config-writer.js\'\n',
    }), owners, allow), [])
  })

  it('a read under any variable name is caught by its import, and so are the writer, the lock and a namespace import', () => {
    assert.deepEqual(short(boundaryFindings(tree({
      'routes/other.ts': [
        'import { readFile } from \'node:fs/promises\'',
        'import * as fs from \'node:fs\'',
        'import { editConfig, backupPath } from \'../services/config-writer.js\'',
        'import { withFileLock } from \'../services/file-lock.js\'',
        'const text = await readFile(bak, \'utf8\')',
        '',
      ].join('\n'),
    }), owners, [])), [
      'routes/other.ts imports * (fs)',
      'routes/other.ts imports backupPath (writer)',
      'routes/other.ts imports editConfig (writer)',
      'routes/other.ts imports readFile (fs)',
      'routes/other.ts imports withFileLock (lock)',
    ])
  })

  it('an alias is recorded under the name it imports; a default import, a default beside names, and double quotes are read', () => {
    assert.deepEqual(short(boundaryFindings(tree({
      'routes/alias.ts': 'import { readFile as rf } from \'node:fs/promises\'\nimport { editConfig as e } from \'../services/config-writer.js\'\n',
      'routes/default.ts': 'import fs from \'node:fs\'\n',
      'routes/both.ts': 'import fsd, { rename } from \'node:fs\'\n',
      'routes/quotes.ts': 'import { unlink } from "node:fs/promises"\n',
      'routes/bare.ts': 'import { chmod } from \'fs/promises\'\n',
    }), owners, [])), [
      'routes/alias.ts imports editConfig (writer)',
      'routes/alias.ts imports readFile (fs)',
      'routes/bare.ts imports chmod (fs)',
      'routes/both.ts imports default (fs)',
      'routes/both.ts imports rename (fs)',
      'routes/default.ts imports default (fs)',
      'routes/quotes.ts imports unlink (fs)',
    ])
  })

  it('a multi-line import with comments inside its braces is read whole, and a new name in an allowed file is caught', () => {
    assert.deepEqual(boundaryFindings(tree({
      'routes/door.ts': 'import {\n  // the size check\n  stat,\n  rm, /* cleanup */\n} from \'node:fs/promises\'\n',
    }), owners, allow), ['routes/door.ts imports rm (fs) and is neither an owner nor allowed it: ask the resource\'s owner instead'])
  })

  it('a comment, a commented-out import and a module name in an ordinary string are not an access', () => {
    assert.deepEqual(boundaryFindings(tree({
      'routes/quiet.ts': '// uses \'node:fs\' through the owner\n// import { readFile } from \'node:fs/promises\'\nconst label = \'node:fs\'\nexport const x = label\n',
    }), owners, []), [])
  })

  it('a commented-out import does not satisfy an exception: the shrink check still fires', () => {
    assert.deepEqual(boundaryFindings(tree({
      'routes/door.ts': '// import { stat } from \'node:fs/promises\'\n',
    }), owners, allow), ['routes/door.ts no longer imports stat (fs): remove it from EXCEPTIONS, the list only shrinks'])
  })

  it('a re-export of a door, every require and every dynamic import are refused, computed or not', () => {
    for (const [text, said] of [
      ['export { editConfig } from \'../services/config-writer.js\'\n', /re-exports from \.\.\/services\/config-writer\.js/],
      ['export * from \'node:fs\'\n', /re-exports from node:fs/],
      ['const fs = require(\'node:fs\')\n', /uses require\(\)/],
      ['import fs = require(\'node:fs\')\n', /import x = require/],
      ['const fs = await import(\'node:fs/promises\')\n', /uses a dynamic import\(\)/],
      ['const lock = await import(\'../services/\' + leaf)\n', /uses a dynamic import\(\)/],
      ['const fs = await import(`node:fs`)\n', /uses a dynamic import\(\)/],
    ] as const) {
      const found = boundaryFindings(tree({ 'routes/sly.ts': text }), owners, [])
      assert.equal(found.length, 1, `${text} -> ${JSON.stringify(found)}`)
      assert.match(found[0], said, text)
    }
  })

  it('the names of the runtime back doors are refused wherever they stand, destructured or called', () => {
    for (const text of [
      'const fs = process.getBuiltinModule(\'fs\')\n',
      'const { getBuiltinModule } = process\nconst fs = getBuiltinModule(\'no\' + \'de:fs\')\n',
      'import { createRequire } from \'node:module\'\n',
      'process.binding(\'fs\')\n',
      'globalThis.process.binding(\'fs\')\n',
    ]) {
      const found = boundaryFindings(tree({ 'routes/sly.ts': text }), owners, [])
      assert.equal(found.length, 1, `${text} -> ${JSON.stringify(found)}`)
      assert.match(found[0], /^routes\/sly\.ts names (getBuiltinModule|createRequire|process\.binding), a runtime back door/, text)
    }
  })

  it('an ordinary `binding`, `require` or look-alike name is not a back door', () => {
    assert.deepEqual(boundaryFindings(tree({
      'routes/plain.ts': 'const binding = opts.binding\nconst require = 1\nconst createRequireFoo = () => binding + require\nexport const y = createRequireFoo()\n',
    }), owners, []), [])
  })

  it('every form of export is read from the writer: declarations, a list, a default, a let', () => {
    assert.deepEqual(exportedNames([
      'export function a() {}',
      'export async function b() {}',
      'export const c = 1',
      'export class D {}',
      'export let e = 2',
      'function f() {}',
      'export { f }',
      'export default function g() {}',
      'export interface NotAnOperation { x: number }',
      'export type AlsoNot = string',
      '',
    ].join('\n')).sort(), ['D', 'a', 'b', 'c', 'default', 'e', 'f'])
  })

  it('an exception that allows what its file no longer imports fails: the list only shrinks', () => {
    assert.deepEqual(boundaryFindings(tree({ 'routes/door.ts': '' }), owners, allow), [
      'routes/door.ts no longer imports stat (fs): remove it from EXCEPTIONS, the list only shrinks',
    ])
  })

  it('a file cannot be an owner and an exception at once', () => {
    assert.deepEqual(boundaryFindings(tree({ 'routes/door.ts': 'import { stat } from \'node:fs/promises\'\n' }), ['routes/door.ts'], allow), [
      'routes/door.ts is an owner and an exception at once',
    ])
  })
})
