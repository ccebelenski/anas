import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

/**
 * The scanner the config-file owners tripwire shares (fstab, smb.conf and
 * exports), so the mechanism lives once and the table carries only each
 * owner's rules, survivors and planted cases.
 * It walks every *.ts under a source root (skipping `__tests__` directories and
 * `fixtures`, comment lines ignored) and reports, per owner rule, the lines
 * outside the owning file that re-derive the owned fact. An allow entry covers
 * its file's hits up to `max`; an allow entry that no longer matches anything
 * is reported as `gone` so the list cannot rot.
 *
 * What it cannot see (found by review instead):
 *  - a fact reached through a variable whose name does not say the file, such as
 *    a rename or a destructured option;
 *  - a question composed on a parser's result (a second derivation that agrees
 *    with the parser without reading the file);
 *  - a path built by joining pieces the rule's pattern does not name;
 *  - a read whose call spans lines, the variable on a line after the opening
 *    parenthesis (the scan is line by line);
 *  - a dynamic import whose path is computed at runtime
 *    (`import('../parsers/' + name)`): only a string literal inside the
 *    parentheses is named;
 *  - a rule matching a called or caught NAME does not see that name imported
 *    under another (`import { editConfig as e }`), a call with type arguments,
 *    or an opening parenthesis on the next line.
 */

/** One owned fact: what re-derives it, the file allowed to, and what to do instead. */
export interface OwnerRule {
  /** Short name shared with the allow-list entries. */
  name: string
  /** A line that re-derives the owned fact, right there outside the owner. */
  re: RegExp
  /** The file allowed to derive this fact; hits inside it are the owner's work. */
  home: string
  /** What was found and where to ask instead — said on every failure. */
  message: string
}

/**
 * One survivor: a file holding `max` allowed calls of `rule`'s question. A
 * `pattern` narrows which lines the entry covers; without one, the rule's own
 * pattern does. `reason` says why the survivor stays.
 */
export interface AllowEntry {
  rule: string
  file: string
  pattern?: RegExp
  max: number
  reason: string
}

export interface ScanHit {
  file: string
  line: number
  rule: string
  text: string
}

export interface OwnerScan {
  hits: ScanHit[]
  gone: AllowEntry[]
  describeHit: (hit: ScanHit) => string
  describeGone: (entry: AllowEntry) => string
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

/**
 * Scan every *.ts under `root` for `rules`' owned facts; an allow entry covers
 * its file's hits up to `max`. Returns the reported hits and the allow entries
 * that match nothing any more (both are failures on the real tree), plus the
 * two sentence builders the test bodies use.
 */
export function scanOwners(root: string, rules: OwnerRule[], allows: AllowEntry[]): OwnerScan {
  const hits: ScanHit[] = []
  const spent = new Map<AllowEntry, number>()
  for (const path of sources(root)) {
    const file = relative(root, path)
    readFileSync(path, 'utf8').split('\n').forEach((text, i) => {
      if (isComment(text))
        return
      for (const rule of rules) {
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
    const re = a.pattern ?? rules.find(r => r.name === a.rule)?.re
    if (!re)
      return true
    try {
      return !readFileSync(path, 'utf8').split('\n').some(l => !isComment(l) && re.test(l))
    }
    catch {
      return true
    }
  })
  const describeHit = (h: ScanHit): string => `${h.file}:${h.line}: ${h.text.trim()} — ${rules.find(r => r.name === h.rule)!.message}`
  const describeGone = (a: AllowEntry): string => `${a.rule} in ${a.file} (${a.reason}) — allowed survivor is gone: remove it from the list`
  return { hits, gone, describeHit, describeGone }
}
