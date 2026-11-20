import type { BackupRepo, BackupSnapshot, IscsiLun, IscsiSession, IscsiTargetDetail } from '@anas/shared'
import type { CommandExecutor } from '../../executor/types.js'
import assert from 'node:assert/strict'
import { constants, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { composeSnapshotId } from '@anas/shared'
import { MockExecutor } from '../../executor/mock.js'
import { StreamNotStartedError } from '../../executor/stream-errors.js'
import { parseSnapshotList } from '../backup-reads.js'
import {
  assertSizeMatch,
  explainRestoreFailure,
  imageArchiveSize,
  imageBytesWritten,
  imageRestoreArgs,
  liveSessionsAtRunRefusal,
  liveSessionsRefusal,
  parseRestoreProgress,
  readBackWarnings,
  readTargetSize,
  restoreTargetFlags,
  runImageRestore,
  snapshotGroup,
  volsizeArgs,
} from '../backup-restore.js'
import { buildBackupEnv, PBC } from '../backup-runner.js'
import { withIscsiLock } from '../iscsi-mutate.js'

/**
 * backup2.7 — the whole-image LUN restore, at the service level.
 *
 * The ROUTE tests own the pre-flight gates (`routes/__tests__/backup-restore
 * .test.ts`); what is proven HERE is the sequence itself, as an exact call log,
 * plus every parser built on the story's real captures.
 *
 * Every fixture referenced below is a REAL CAPTURE from story backup2.1 against
 * the disposable stunt PBS (client/server 4.2.5), not a synthetic transcript.
 */

const __dirname = dirname(fileURLToPath(import.meta.url))
const fixturesDir = join(__dirname, '../../fixtures/backup')

function fixture(name: string): string {
  return readFileSync(join(fixturesDir, name), 'utf-8')
}

/**
 * The exact bytes pbc wrote to STDERR during the real rate-limited restore.
 *
 * `restore-progress.txt` is an ANNOTATED transcript: the capture harness
 * prefixed each line with `[+ NNNN ms] ` (which is how the doubling interval
 * was measured at all) and joined them with newlines. The real stream is those
 * same lines CR-terminated, so both the prefix and the newline joining are
 * undone here — anything less would be testing the harness, not the client.
 */
function realProgressStderr(): string {
  const lines = fixture('restore-progress.txt')
    .split('\n')
    .filter(l => /^\[\+\s*\d+ ms\] /.test(l))
    .map(l => l.replace(/^\[\+\s*\d+ ms\] /, ''))
  assert.equal(lines.length, 5, 'the capture should hold 4 progress lines + the completion line')
  return `${lines.join('\r')}\r`
}

const TARGETCLI = '/usr/bin/targetcli'
const ZFS = '/usr/sbin/zfs'

const IQN = 'iqn.2026-08.nas.anas:vmstore'
const SNAP = 'host/gtimgboth/2026-08-25T19:28:38Z'
/** The real capture's zvol image, byte-for-byte: 512 MiB. */
const IMAGE_SIZE = 536870912

const REPO: BackupRepo = {
  name: 'pbs-main',
  host: 'pbs.example',
  port: 8007,
  datastore: 'store',
  authType: 'token',
  tokenId: 'root@pam!anas',
}

function zvolLun(over: Partial<IscsiLun> = {}): IscsiLun {
  return {
    index: 0,
    name: 'vmdisk1',
    kind: 'zvol',
    plugin: 'block',
    backingPath: '/dev/zvol/tank/vol1',
    size: IMAGE_SIZE,
    serial: '9bc6e907-6015-4267-be4f-5a0617cb3d71',
    attributes: { emulateTpu: true, emulateTpws: true, blockSize: 512, writeBack: false, maxUnmapLbaCount: 524288 },
    connectedInitiators: [],
    present: true,
    backingExists: true,
    pool: 'tank',
    dataset: 'tank/vol1',
    ...over,
  }
}

function fileLun(path: string): IscsiLun {
  return zvolLun({
    index: 1,
    name: 'vmdisk2',
    kind: 'file',
    plugin: 'fileio',
    backingPath: path,
    dataset: 'tank/images',
  })
}

function target(luns: IscsiLun[], over: Partial<IscsiTargetDetail> = {}): IscsiTargetDetail {
  return {
    iqn: IQN,
    name: 'vmstore',
    ownership: 'anas',
    ownershipReason: 'anas-managed',
    ownershipDetail: 'IQN follows the ANAS naming convention',
    tpgTag: 1,
    enabled: true,
    portals: [],
    lunCount: luns.length,
    aclCount: 0,
    sessionCount: 0,
    security: { authentication: false, generateNodeAcls: false, demoModeDiscovery: false },
    present: true,
    persisted: true,
    missingLunCount: 0,
    portalsWithoutInterfaceCount: 0,
    luns,
    acls: [],
    sessions: [],
    ...over,
  }
}

const MARK_VALUE_RE = /^anas:restore=\{.*\}$/

/** No restore mark on the volume (`zfs get ... anas:restore` answers `-\t-`): the run starts clean. */
const NO_MARK = { command: ZFS, argsMatch: (a: string[]) => a[0] === 'get' && a.includes('anas:restore'), result: { stdout: '-\t-\n', stderr: '', exitCode: 0 } }

/** The call log with the restore mark's JSON value elided (it carries the start time). */
function argvOf(mock: MockExecutor): string[] {
  return mock.calls.map(c => `${c.command} ${c.args.map(a => (MARK_VALUE_RE.test(a) ? 'anas:restore=<mark>' : a)).join(' ')}`)
}

/** A mock wired for a SUCCESSFUL restore: targetcli ok, the stream delivers all. */
function successMock(opts: { stderr?: string, bytesWritten?: number } = {}): MockExecutor {
  const mock = new MockExecutor()
  mock.addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
  mock.addFixture(NO_MARK)
  mock.addFixture({ command: ZFS, result: { stdout: `${IMAGE_SIZE}\n`, stderr: '', exitCode: 0 } })
  mock.addStreamFixture({
    command: PBC,
    result: {
      stderr: opts.stderr ?? 'restore complete (512 MiB processed in 0.6s, average 802.99 MiB/s)    \n',
      exitCode: 0,
      bytesWritten: opts.bytesWritten ?? IMAGE_SIZE,
    },
  })
  return mock
}

function deps(mock: MockExecutor, lun: IscsiLun, tgt: IscsiTargetDetail, over: Record<string, unknown> = {}) {
  return {
    repo: REPO,
    secret: 'super-secret',
    namespace: 'gtrestore',
    snapshot: SNAP,
    archive: 'vol.img',
    imageSize: IMAGE_SIZE,
    target: tgt,
    lun,
    env: buildBackupEnv(REPO, 'super-secret'),
    readBack: async () => [tgt],
    // The run-time session re-read (R1 / issue #52). The default is the healthy
    // case — nobody logged back in while the job waited in the queue — so every
    // test that is about something else keeps reading as it did.
    readSessions: async () => [],
    // ident.2: the run-time LUN re-read. The default is the healthy case —
    // the same LUN, at the size the restore was accepted for.
    reverify: async () => ({ target: tgt, lun, size: (over.imageSize as number | undefined) ?? IMAGE_SIZE }),
    mutate: { executor: mock },
    ...over,
  }
}

/** A live session on the target, in the shape LIO's `acls/<iqn>/info` yields. */
function session(initiatorIqn = 'iqn.1993-08.org.debian:01:ae3d2ec18ad'): IscsiSession {
  return {
    initiatorIqn,
    initiatorAlias: 'anas-pve',
    targetIqn: IQN,
    tpgTag: 1,
    sessionId: 1,
    state: 'TARG_SESS_STATE_LOGGED_IN',
    connections: [{ cid: 0, address: '192.168.200.60', state: 'TARG_CONN_STATE_LOGGED_IN' }],
    mappedLuns: [0],
  }
}

function noop(): void {}

// ============================================================================
//  Parsers, against the real captures
// ============================================================================

describe('reading the manifest — through backup2.5\'s parser, not a second one', () => {
  /** The real `gtimgboth` snapshot, parsed by the picker layer that owns it. */
  function gtimgboth(): BackupSnapshot {
    const parsed = parseSnapshotList(JSON.stringify([{
      'backup-id': 'gtimgboth',
      'backup-type': 'host',
      'backup-time': 1787686118,
      'files': JSON.parse(fixture('snapshot-files-img.json')),
      'owner': 'root@pam!anas-test',
      'protected': false,
      'size': 1073742192,
    }]))
    assert.ok(parsed && parsed.length === 1, 'backup2.5 should parse this real capture')
    return parsed[0]
  }

  it('the restore reads the SAME composed id the picker shows (GT-1/GT-57)', () => {
    const snap = gtimgboth()
    // A full three-segment id: a bare group SILENTLY restores the latest
    // snapshot, so ANAS must never be able to produce one by omission.
    assert.match(snap.snapshot, /^host\/gtimgboth\/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
    assert.equal(snap.snapshot, composeSnapshotId('host', 'gtimgboth', 1787686118))
  })

  it('snapshotGroup takes the group back out of a full id — the list argument', () => {
    assert.equal(snapshotGroup('host/gtimgboth/2026-08-25T19:28:38Z'), 'host/gtimgboth')
    assert.equal(snapshotGroup(gtimgboth().snapshot), 'host/gtimgboth')
    // Degenerate input keeps its shape rather than inventing a group.
    assert.equal(snapshotGroup('host'), 'host')
  })

  it('imageArchiveSize reads files[].size for an .img — the equality pre-check input', () => {
    const snap = gtimgboth()
    // The two real `.img` archives, keyed by the name pbc takes on the command
    // line (the stored `<name>.img.fidx` minus its index suffix).
    assert.equal(imageArchiveSize(snap, 'vol.img'), IMAGE_SIZE)
    assert.equal(imageArchiveSize(snap, 'lun.img'), IMAGE_SIZE)
    // Bookkeeping is never a restore source, and an unknown name is null.
    assert.equal(imageArchiveSize(snap, 'index.json.blob'), null)
    assert.equal(imageArchiveSize(snap, 'nope.img'), null)
  })

  it('a PXAR archive can never be handed to a block restore, whatever it is called', () => {
    const parsed = parseSnapshotList(JSON.stringify([{
      'backup-id': 'trap',
      'backup-type': 'host',
      'backup-time': 1787686118,
      // A tree archive whose NAME ends in `.img` — the KIND, not the name, is
      // what decides, so this must not be offered as an image.
      'files': [{ 'crypt-mode': 'none', 'filename': 'weird.img.pxar.didx', 'size': 123 }],
    }]))
    assert.ok(parsed)
    assert.equal(parsed[0].files[0].kind, 'pxar')
    assert.equal(imageArchiveSize(parsed[0], 'weird.img.pxar'), null)
  })

  it('the real multi-snapshot namespace listing still yields usable image sizes', () => {
    const parsed = parseSnapshotList(fixture('snapshot-list-namespace.json'))
    assert.ok(parsed && parsed.length > 5, `only ${parsed?.length} entries parsed`)
    const withImages = parsed.filter(s => s.files.some(f => f.kind === 'img'))
    assert.ok(withImages.length > 0, 'the capture holds .img snapshots')
    for (const snap of withImages) {
      for (const f of snap.files.filter(x => x.kind === 'img')) {
        assert.ok(f.archive, 'an image file must carry the archive argument')
        assert.equal(imageArchiveSize(snap, f.archive as string), f.size ?? null)
        assert.equal(snapshotGroup(snap.snapshot), `${snap.backupType}/${snap.backupId}`)
      }
    }
  })
})

describe('parseRestoreProgress — STDERR, CR-terminated, doubling interval (GT-59)', () => {
  it('reads the real rate-limited capture, splitting on \\r as well as \\n', () => {
    const p = parseRestoreProgress(realProgressStderr())
    // The last `progress` line of the capture is 86%, and the completion line
    // follows it. The whole stream is ONE CR-joined blob, so a parser that
    // split on `\n` alone would see a single unparseable line.
    assert.equal(p.percent, 86)
    assert.match(p.lastLine ?? '', /^progress 86% \(216\.344 MiB of 250\.001 MiB/)
    assert.match(p.complete ?? '', /^restore complete \(250\.001 MiB processed in 1m 27\.5s/)
  })

  it('the interval really does DOUBLE — silence between lines is normal', () => {
    // 6 s, 16 s, 36 s, 79 s on an 87-second restore: four lines in total, which
    // is why the job must report "running" rather than reading silence as a
    // stall. This asserts the capture still says so.
    const stamps = fixture('restore-progress.txt')
      .split('\n')
      .filter(l => /^\[\+\s*\d+ ms\] progress /.test(l))
      .map(l => Number(/^\[\+\s*(\d+) ms\]/.exec(l)![1]))
    assert.deepEqual(stamps.length, 4)
    for (let i = 1; i < stamps.length; i++)
      assert.ok(stamps[i] > stamps[i - 1] * 1.8, `interval ${i} did not roughly double: ${stamps.join(', ')}`)
  })

  it('a CR-only stream (the pty shape) parses line by line', () => {
    const p = parseRestoreProgress(
      'progress 4% (12.409 MiB of 250.001 MiB in 5.9s, 2.088 MiB/s)    \r'
      + 'progress 17% (43.939 MiB of 250.001 MiB in 16.1s, 3.096 MiB/s)    \r',
    )
    assert.equal(p.percent, 17)
    assert.equal(p.complete, null)
  })

  it('silence is not a stall — no progress line yields nulls, never a zero', () => {
    assert.deepEqual(parseRestoreProgress(''), { percent: null, lastLine: null, complete: null })
  })
})

describe('imageBytesWritten — how much of the image reached the LUN (live-proof wave 2)', () => {
  const SIZE = 2147483648

  it('trusts the descriptor when it moved', () => {
    assert.deepEqual(
      imageBytesWritten(1234, { percent: 10, lastLine: null, complete: null }, SIZE, 1),
      { bytes: 1234, estimated: false },
    )
  })

  it('a COMPLETED restore wrote the whole image even though our offset never moved', () => {
    // `restore … -` OPENS /dev/stdout: the client gets its own file description
    // on the same device, so the descriptor ANAS holds stays at 0. Without this
    // the success path would warn "the client reported a complete restore but 0
    // bytes reached …" on every single restore.
    assert.deepEqual(
      imageBytesWritten(0, { percent: 86, lastLine: null, complete: 'restore complete (2 GiB processed in 7.3s)' }, SIZE, 0),
      { bytes: SIZE, estimated: false },
    )
  })

  it('an INTERRUPTED restore reports the last percentage as a labelled LOWER BOUND', () => {
    // The number the "partially written" verdict is built on. Reporting 0 here
    // would say "Nothing was written" over a half-overwritten device.
    assert.deepEqual(
      imageBytesWritten(0, { percent: 22, lastLine: 'progress 22% (…)', complete: null }, SIZE, 1),
      { bytes: Math.floor(0.22 * SIZE), estimated: true },
    )
  })

  it('a failure before the first progress line really is zero bytes', () => {
    assert.deepEqual(
      imageBytesWritten(0, { percent: null, lastLine: null, complete: null }, SIZE, 1),
      { bytes: 0, estimated: false },
    )
  })
})

describe('explainRestoreFailure — the real taxonomy (GT-56)', () => {
  const taxonomy = fixture('restore-failure-taxonomy.txt')

  it('says the three collapsed causes are collapsed, instead of faking precision', () => {
    const line = 'Error: snapshot host/gtrestore/2020-01-01T00:00:00Z does not exist.'
    assert.ok(taxonomy.includes(line))
    const said = explainRestoreFailure(line)
    assert.match(said, /does not exist/)
    assert.match(said, /missing NAMESPACE/)
  })

  it('names the archive-not-in-manifest case', () => {
    assert.ok(taxonomy.includes('Error: archive not found in manifest'))
    assert.match(explainRestoreFailure('Error: archive not found in manifest'), /holds no archive by that name/)
  })

  it('explains the unknown-suffix case in terms of the .img/.img.fidx trap', () => {
    assert.match(
      explainRestoreFailure('Error: failed to parse archive type for \'data.zzz\''),
      /not the stored '\.img\.fidx' file name/,
    )
  })

  it('discriminates PBS-down from a permission refusal', () => {
    const down = 'Error: client error (Connect)\n\nCaused by:\n    error connecting to https://localhost:8007/ - tcp connect error: Connection refused (os error 111)'
    assert.ok(taxonomy.includes('Connection refused (os error 111)'))
    assert.match(explainRestoreFailure(down), /could not be reached \(the connection was refused\)/)

    const perm = 'Error: no permissions on /datastore/anastest-store/gtrestore'
    assert.ok(taxonomy.includes(perm))
    assert.match(explainRestoreFailure(perm), /not allowed to read this datastore/)
  })

  it('names a dropped connection mid-image (GT-61)', () => {
    assert.match(
      explainRestoreFailure('Error: error extracting archive - failed to copy file contents: connection closed because of a broken pipe'),
      /dropped part-way through the image/,
    )
  })

  it('a KILLED client says HOW it ended, never a progress line (D5)', () => {
    // Live-proof F16 for the image door: a killed pbc leaves only progress on
    // stderr, and a progress line is not a reason. The executor's signal name
    // is the only honest record of what happened.
    const stderr = 'progress 22% (55.001 MiB of 250.001 MiB in 16.1s, 3.097 MiB/s)    \r'
    const said = explainRestoreFailure(stderr, 'SIGKILL')
    assert.match(said, /killed by SIGKILL/)
    assert.ok(!said.includes('progress 22%'), 'the progress line must not be quoted as the reason')
  })

  it('a client that said something real before dying keeps its words (D5)', () => {
    const stderr = 'progress 22% (55.001 MiB of 250.001 MiB in 16.1s, 3.097 MiB/s)    \rError: archive not found in manifest'
    assert.match(explainRestoreFailure(stderr, 'SIGKILL'), /holds no archive by that name/)
  })

  it('the auth-vs-privileges split is the ONE classifier\'s (R5)', () => {
    // A bare `permission check failed` is a REJECTED credential — an
    // authentication failure, not a Datastore.Audit problem.
    const bare = explainRestoreFailure('Error: permission check failed.')
    assert.match(bare, /authentication failure/)
    assert.ok(!/not allowed to read this datastore/.test(bare))
    // The `- missing` suffix keeps the privileges wording.
    const privs = explainRestoreFailure('Error: permission check failed - missing Datastore.Audit|Datastore.Backup on /datastore/anastest-store/gtrestore')
    assert.match(privs, /not allowed to read this datastore/)
  })

  it('cr.48d: an echoed repo secret is masked in every classified detail, the verdict unchanged', () => {
    // A pbc line that echoes the repo password/token secret appears in the
    // quoted `Error:` line; the classification must stay on the RAW text and
    // the sentence that leaves must show `[secret]`, never the plain value.
    const dropped = explainRestoreFailure(
      'Error: error extracting archive - connection closed because of a broken pipe while using super-secret\n',
      undefined,
      ['super-secret'],
    )
    assert.match(dropped, /dropped part-way through the image/, 'the broken-pipe wording survived the mask')
    assert.ok(dropped.includes('[secret]'), dropped)
    assert.ok(!dropped.includes('super-secret'), dropped)

    const missing = explainRestoreFailure(
      'Error: snapshot host/gtrestore/2020-01-01T00:00:00Z does not exist - super-secret\n',
      undefined,
      ['super-secret'],
    )
    assert.match(missing, /missing NAMESPACE/, 'the collapsed-causes wording survived the mask')
    assert.ok(missing.includes('[secret]'), missing)
    assert.ok(!missing.includes('super-secret'), missing)
  })

  it('cr.48d: the generic fallback masks the echoed secret too (b)', () => {
    // None of the taxonomy branches match, so the sentence is the quoted
    // `Error:` line itself — it must still be masked at the boundary.
    const said = explainRestoreFailure(
      'Error: proxmox-backup-client rejected super-secret\n',
      undefined,
      ['super-secret'],
    )
    assert.match(said, /^Error: /, 'the ERROR line is still the sentence')
    assert.ok(said.includes('[secret]'), said)
    assert.ok(!said.includes('super-secret'), said)
  })

  it('cr.48d: with no secret values the sentence is untouched', () => {
    const said = explainRestoreFailure('Error: archive not found in manifest\n', undefined, [])
    assert.match(said, /holds no archive by that name/)
    assert.equal(said.includes('[secret]'), false)
  })
})

// ============================================================================
//  The size pre-check — the guard nothing below ANAS provides (GT-42)
// ============================================================================

describe('assertSizeMatch — a mismatch is a refusal, with BOTH numbers', () => {
  const ctx = { archive: 'vol.img', targetPath: '/dev/zvol/tank/vol2' }

  it('equal sizes pass', () => {
    assert.equal(assertSizeMatch(IMAGE_SIZE, IMAGE_SIZE, ctx), null)
  })

  it('a LARGER image is refused, naming both sizes and the ENOSPC outcome', () => {
    // The exact real-capture pair: a 512 MiB image onto a 256 MiB zvol wrote
    // the first 256 MiB and then died on `No space left on device`.
    const msg = assertSizeMatch(IMAGE_SIZE, 268435456, ctx) ?? ''
    assert.match(msg, /536870912 bytes/)
    assert.match(msg, /268435456 bytes/)
    assert.match(msg, /LARGER/)
    assert.match(msg, /half-overwritten/)
  })

  it('a SMALLER image is refused too — it succeeds and leaves stale tail bytes', () => {
    const msg = assertSizeMatch(268435456, IMAGE_SIZE, ctx) ?? ''
    assert.match(msg, /SMALLER/)
    assert.match(msg, /stale bytes/)
    assert.match(msg, /536870912/)
    assert.match(msg, /268435456/)
  })

  it('an UNKNOWN image size is refused — no proof, no restore', () => {
    const msg = assertSizeMatch(null, IMAGE_SIZE, ctx) ?? ''
    assert.match(msg, /not in the snapshot manifest/)
    assert.match(msg, /Neither PBS nor LIO checks this/)
  })
})

describe('readTargetSize — volsize for a zvol, stat for an image file', () => {
  it('reads a zvol through `zfs get -Hp -o value volsize` (structured, one row)', async () => {
    const mock = new MockExecutor()
    mock.addFixture({ command: ZFS, result: { stdout: `${IMAGE_SIZE}\n`, stderr: '', exitCode: 0 } })
    const size = await readTargetSize(mock, { kind: 'zvol', backingPath: '/dev/zvol/tank/vol1', dataset: 'tank/vol1' })
    assert.deepEqual(size, { size: IMAGE_SIZE })
    assert.deepEqual(mock.calls[0], { command: ZFS, args: volsizeArgs('tank/vol1') })
  })

  it('derives the dataset from the device path when the LUN carries none', async () => {
    const mock = new MockExecutor()
    mock.addFixture({ command: ZFS, result: { stdout: '1024\n', stderr: '', exitCode: 0 } })
    await readTargetSize(mock, { kind: 'zvol', backingPath: '/dev/zvol/tank/vol9' })
    assert.deepEqual(mock.calls[0].args, volsizeArgs('tank/vol9'))
  })

  it('a zfs failure is an error, never a guessed size', async () => {
    const mock = new MockExecutor()
    mock.addFixture({ command: ZFS, result: { stdout: '', stderr: 'cannot open', exitCode: 1 } })
    const size = await readTargetSize(mock, { kind: 'zvol', backingPath: '/dev/zvol/tank/vol1' })
    assert.ok('error' in size)
  })

  it('an image file is stat-ed, and a missing one is an error', async () => {
    const mock = new MockExecutor()
    const self = fileURLToPath(import.meta.url)
    const size = await readTargetSize(mock, { kind: 'file', backingPath: self })
    assert.ok('size' in size && size.size > 0)
    const gone = await readTargetSize(mock, { kind: 'file', backingPath: join(__dirname, 'no-such-image.raw') })
    assert.ok('error' in gone)
  })
})

// ============================================================================
//  argv + open flags
// ============================================================================

describe('imageRestoreArgs — the target is ALWAYS `-` (GT-39/GT-40)', () => {
  it('never puts the device on the command line', () => {
    const args = imageRestoreArgs(SNAP, 'vol.img', 'gtrestore')
    assert.deepEqual(args, ['restore', SNAP, 'vol.img', '-', '--ns', 'gtrestore'])
    assert.equal(args.includes('/dev/zvol/tank/vol1'), false)
    // `--overwrite` does not help and is never emitted.
    assert.equal(args.includes('--overwrite'), false)
  })

  it('omits --ns when there is none, and emits --rate only when asked', () => {
    assert.deepEqual(imageRestoreArgs(SNAP, 'vol.img'), ['restore', SNAP, 'vol.img', '-'])
    assert.deepEqual(
      imageRestoreArgs(SNAP, 'vol.img', 'gtrestore', '3MB'),
      ['restore', SNAP, 'vol.img', '-', '--ns', 'gtrestore', '--rate', '3MB'],
    )
  })
})

describe('restoreTargetFlags — O_WRONLY on a device, `w` on a file', () => {
  it('a zvol is opened WRITE-ONLY, with no O_CREAT and no O_TRUNC', () => {
    assert.equal(restoreTargetFlags('zvol'), constants.O_WRONLY)
    // Belt and braces: whatever the platform's numbers are, the flags must not
    // carry the create or truncate bits.
    assert.equal((restoreTargetFlags('zvol') as number) & constants.O_CREAT, 0)
    assert.equal((restoreTargetFlags('zvol') as number) & constants.O_TRUNC, 0)
  })

  it('an image file is opened `w` — rewritten in place, SAME inode', () => {
    assert.equal(restoreTargetFlags('file'), 'w')
  })
})

// ============================================================================
//  The sequence
// ============================================================================

describe('runImageRestore — the happy sequence, as an exact call log', () => {
  it('disables the TPG, streams into the device, then re-enables', async () => {
    const mock = successMock()
    const lun = zvolLun()
    const tgt = target([lun])
    const result = await runImageRestore(mock, deps(mock, lun, tgt), noop)

    // The whole sequence, in order, with nothing between the halves.
    assert.deepEqual(argvOf(mock), [
      `${ZFS} get -Hp -o value,source anas:restore -- tank/vol1`,
      `${TARGETCLI} /iscsi/${IQN}/tpg1 disable`,
      `${TARGETCLI} saveconfig`,
      // cr3.lunrestore: the breadcrumb before the first byte,
      `${ZFS} set anas:restore=<mark> -- tank/vol1`,
      `${PBC} restore ${SNAP} vol.img - --ns gtrestore`,
      // then the size read back, and the mark removed once it is verified.
      `${ZFS} get -Hp -o value volsize -- tank/vol1`,
      `${ZFS} inherit anas:restore -- tank/vol1`,
      `${TARGETCLI} /iscsi/${IQN}/tpg1 enable`,
      `${TARGETCLI} saveconfig`,
    ])

    // The stream went to the LUN's own backing path, write-only.
    assert.equal(mock.streamCalls.length, 1)
    assert.deepEqual(mock.streamCalls[0].target, {
      path: '/dev/zvol/tank/vol1',
      flags: constants.O_WRONLY,
    })

    assert.equal(result.complete, true)
    assert.equal(result.bytesWritten, IMAGE_SIZE)
    assert.equal(result.targetDisabled, true)
    assert.equal(result.targetReEnabled, true)
    assert.equal(result.targetPath, '/dev/zvol/tank/vol1')
    assert.match(result.duration ?? '', /^restore complete/)
    assert.equal(result.warnings, undefined)
  })

  it('the secret rides the ENVIRONMENT and never argv', async () => {
    const mock = successMock()
    const lun = zvolLun()
    const tgt = target([lun])
    await runImageRestore(mock, deps(mock, lun, tgt), noop)
    for (const call of mock.calls) {
      for (const arg of call.args)
        assert.equal(arg.includes('super-secret'), false, `secret on argv: ${arg}`)
    }
  })

  it('a FILE target is opened `w` on the SAME path — no recreate, no replay', async () => {
    // A real file so the post-write size read-back has something to stat.
    const self = fileURLToPath(import.meta.url)
    const size = readFileSync(self).length
    const mock = successMock({ bytesWritten: size })
    const lun = fileLun(self)
    const tgt = target([lun])
    const result = await runImageRestore(mock, deps(mock, lun, tgt, { imageSize: size }), noop)

    assert.deepEqual(mock.streamCalls[0].target, { path: self, flags: 'w' })
    // NOTHING recreated a backstore: no `/backstores/fileio delete`, no
    // `create name=…`, no `wwn=` replay — which is the whole reason the serial
    // and the attributes survive here where `resizeFileLun` has to replay them.
    const argv = mock.calls.map(c => c.args.join(' ')).join(' | ')
    assert.equal(/backstores\/fileio (?:delete|create)/.test(argv), false, argv)
    assert.equal(/wwn=/.test(argv), false, argv)
    assert.equal(result.complete, true)
    assert.equal(result.warnings, undefined)
  })

  it('forwards each new progress percentage from the real capture', async () => {
    const seen: string[] = []
    const mock = successMock({ stderr: realProgressStderr() })
    const lun = zvolLun()
    const tgt = target([lun])
    await runImageRestore(mock, deps(mock, lun, tgt), m => seen.push(m))
    // The last percentage the capture reports, and the completion line.
    assert.ok(seen.some(m => /progress 86%/.test(m)), seen.join('\n'))
  })

  it('leaves a target that was ALREADY disabled exactly as it found it', async () => {
    const mock = successMock()
    const lun = zvolLun()
    const tgt = target([lun], { enabled: false })
    const result = await runImageRestore(mock, deps(mock, lun, tgt), noop)
    assert.equal(mock.calls.some(c => c.args.includes('disable')), false)
    assert.equal(mock.calls.some(c => c.args.includes('enable')), false)
    assert.equal(result.targetDisabled, false)
    assert.equal(result.targetReEnabled, false)
  })
})

describe('runImageRestore — the run-time LUN re-read (ident.2, audit #10)', () => {
  it('a LUN that is no longer the one accepted fails the job — nothing disabled, nothing written', async () => {
    const mock = successMock()
    const lun = zvolLun()
    const tgt = target([lun])
    await assert.rejects(
      runImageRestore(mock, deps(mock, lun, tgt, {
        reverify: async () => {
          throw new Error('LUN 0 of x is no longer the LUN this request was accepted for: a different LUN took the index.')
        },
      }), noop),
      /no longer the LUN this request was accepted for/,
    )
    assert.deepEqual(mock.calls, [])
    assert.deepEqual(mock.streamCalls, [])
  })

  it('a backing whose size changed while the job waited fails it — both numbers named, nothing touched', async () => {
    const mock = successMock()
    const lun = zvolLun()
    const tgt = target([lun])
    await assert.rejects(
      runImageRestore(mock, deps(mock, lun, tgt, { reverify: async () => ({ target: tgt, lun, size: IMAGE_SIZE * 2 }) }), noop),
      (err: Error) => {
        assert.match(err.message, new RegExp(`is ${IMAGE_SIZE * 2} bytes now, not the ${IMAGE_SIZE} bytes`))
        assert.match(err.message, /Nothing was disabled and nothing was written/)
        return true
      },
    )
    assert.deepEqual(mock.calls, [])
    assert.deepEqual(mock.streamCalls, [])
  })

  // cr.40 (WAVE3-DESIGN §2.4 "image restore in place"): `enabled` is the
  // run-time read's, not the request's.
  it('a target the operator DISABLED while the job waited is left disabled — no disable, no re-enable', async () => {
    const mock = successMock()
    const lun = zvolLun()
    const tgt = target([lun])
    const now = target([lun], { enabled: false })
    const result = await runImageRestore(mock, deps(mock, lun, tgt, { reverify: async () => ({ target: now, lun, size: IMAGE_SIZE }) }), noop)
    assert.equal(mock.calls.some(c => c.args.includes('disable')), false, 'not disabled again')
    assert.equal(mock.calls.some(c => c.args.includes('enable')), false, 'not switched back on behind the operator')
    assert.equal(result.targetDisabled, false)
    assert.equal(result.targetReEnabled, false)
    assert.equal(mock.streamCalls.length, 1, 'the image still streamed')
  })

  it('a target ENABLED while the job waited is disabled for the stream and re-enabled after', async () => {
    const mock = successMock()
    const lun = zvolLun()
    const tgt = target([lun], { enabled: false })
    const now = target([lun])
    const result = await runImageRestore(mock, deps(mock, lun, tgt, { reverify: async () => ({ target: now, lun, size: IMAGE_SIZE }) }), noop)
    assert.ok(mock.calls.some(c => c.args.join(' ') === `/iscsi/${IQN}/tpg1 disable`))
    assert.equal(result.targetDisabled, true)
    assert.equal(result.targetReEnabled, true)
  })

  it('an unreadable size at run time refuses too', async () => {
    const mock = successMock()
    const lun = zvolLun()
    const tgt = target([lun])
    await assert.rejects(
      runImageRestore(mock, deps(mock, lun, tgt, { reverify: async () => ({ target: tgt, lun, size: null }) }), noop),
      /of unknown size now/,
    )
    assert.deepEqual(mock.calls, [])
  })

  // own.4 (f): the KIND decides HOW the image is written (a volume is opened
  // write-only, an image file `w`), and it is taken from the LUN the reverify
  // just re-proved — never the request's.
  it('writes in the shape of the LUN reverify returned: a request-time FILE LUN that is a ZVOL now streams write-only at the volume', async () => {
    const mock = successMock()
    const path = fileURLToPath(import.meta.url)
    const lun = fileLun(path)
    // Same index, same serial, same path — only the CLASSIFICATION moved.
    const nowLun = zvolLun({ index: 1, name: 'vmdisk2', plugin: 'block', backingPath: path, dataset: 'tank/images' })
    const tgt = target([lun])
    const result = await runImageRestore(mock, deps(mock, lun, tgt, {
      reverify: async () => ({ target: target([nowLun]), lun: nowLun, size: IMAGE_SIZE }),
      readBack: async () => [target([nowLun])],
    }), noop)
    assert.deepEqual(mock.streamCalls[0].target, { path, flags: constants.O_WRONLY })
    assert.equal(result.complete, true)
  })

  it('a reverify that returns a kind a restore cannot write at throws BEFORE the disable — it is never mapped to a file', async () => {
    const mock = successMock()
    const path = fileURLToPath(import.meta.url)
    const lun = fileLun(path)
    const foreign = fileLun(path)
    foreign.kind = 'foreign'
    const tgt = target([lun])
    await assert.rejects(
      runImageRestore(mock, deps(mock, lun, tgt, { reverify: async () => ({ target: target([foreign]), lun: foreign, size: IMAGE_SIZE }) }), noop),
      /unreachable: LUN 1 was re-read as 'foreign' backing for a restore whose door admits only a ZFS volume or an image file/,
    )
    assert.deepEqual(mock.calls, [])
    assert.deepEqual(mock.streamCalls, [])
  })
})

describe('runImageRestore — the run-time session re-check (R1, issue #52)', () => {
  /**
   * The gap this closes: the route's entry gate reads the sessions when the
   * REQUEST arrives, and the job it submits can sit in the queue for hours
   * behind other work (four run at a time). open-iscsi and Windows reconnect on
   * their own, so by the time the job runs, "no sessions" is a fact about the
   * past. Without a re-read the designed "gate, then disable" pair degrades to
   * "disable only" and the image is written under a live initiator.
   */
  it('a session that came back while the job waited fails it — nothing disabled, nothing written', async () => {
    const mock = successMock()
    const lun = zvolLun()
    const tgt = target([lun])
    await assert.rejects(
      // The target the job carries is the one the REQUEST saw: no sessions on
      // it. The re-read is what knows better.
      runImageRestore(mock, deps(mock, lun, tgt, { readSessions: async () => [session()] }), noop),
      (err: Error) => {
        assert.match(err.message, /1 initiator is logged in to/)
        assert.match(err.message, /iqn\.1993-08\.org\.debian:01:ae3d2ec18ad/)
        assert.match(err.message, /Log the initiator\(s\) out first/)
        // The one fact only the job can report.
        assert.match(err.message, /appeared AFTER the restore was accepted/)
        return true
      },
    )
    // NOTHING ran: no disable, no saveconfig, no stream. The target is exactly
    // as the job found it, which is what makes this refusal safe to retry.
    assert.deepEqual(mock.calls, [])
    assert.deepEqual(mock.streamCalls, [])
  })

  it('the re-check is asked for THIS target, and BEFORE anything is disabled', async () => {
    const mock = successMock()
    const lun = zvolLun()
    const tgt = target([lun])
    const asked: string[] = []
    let callsWhenAsked: number | null = null
    await runImageRestore(mock, deps(mock, lun, tgt, {
      readSessions: async (iqn: string) => {
        asked.push(iqn)
        callsWhenAsked = mock.calls.length
        return []
      },
    }), noop)
    assert.deepEqual(asked, [IQN])
    // Zero commands had run when the question was asked — the answer decides
    // whether the disable happens at all, so it cannot come after it.
    assert.equal(callsWhenAsked, 0)
    // And with no session, the sequence is the one it always was.
    assert.deepEqual(argvOf(mock), [
      `${ZFS} get -Hp -o value,source anas:restore -- tank/vol1`,
      `${TARGETCLI} /iscsi/${IQN}/tpg1 disable`,
      `${TARGETCLI} saveconfig`,
      // cr3.lunrestore: the breadcrumb before the first byte,
      `${ZFS} set anas:restore=<mark> -- tank/vol1`,
      `${PBC} restore ${SNAP} vol.img - --ns gtrestore`,
      // then the size read back, and the mark removed once it is verified.
      `${ZFS} get -Hp -o value volsize -- tank/vol1`,
      `${ZFS} inherit anas:restore -- tank/vol1`,
      `${TARGETCLI} /iscsi/${IQN}/tpg1 enable`,
      `${TARGETCLI} saveconfig`,
    ])
  })

  it('says it in the SAME words the request-time 409 uses — one sentence, two doors', () => {
    const one = liveSessionsRefusal(IQN, [session()])
    assert.match(one, /^1 initiator is logged in to /)
    assert.match(one, /under a mounted filesystem/)
    // The in-job refusal is that sentence plus the fact that is only true there.
    assert.ok(liveSessionsAtRunRefusal(IQN, [session()]).startsWith(one))
    assert.match(liveSessionsAtRunRefusal(IQN, [session()]), /Nothing was disabled and nothing was written/)
  })

  it('counts INITIATORS, not sessions — two connections from one host are one name', () => {
    const two = liveSessionsRefusal(IQN, [session(), session()])
    assert.match(two, /^1 initiator is logged in to /)
    const both = liveSessionsRefusal(IQN, [session(), session('iqn.1991-05.com.microsoft:win')])
    assert.match(both, /^2 initiators are logged in to /)
    assert.match(both, /iqn\.1991-05\.com\.microsoft:win/)
  })
})

describe('runImageRestore — where the iSCSI lock is held, and where it is not', () => {
  /** Resolves 'waited' if `p` has not settled within a few event-loop turns. */
  async function raceAgainstTime(p: Promise<unknown>, ms = 50): Promise<string> {
    let timer: NodeJS.Timeout | undefined
    const verdict = await Promise.race([
      p.then(() => 'ran'),
      new Promise<string>((r) => {
        timer = setTimeout(r, ms, 'waited')
      }),
    ])
    if (timer)
      clearTimeout(timer)
    return verdict
  }

  it('the re-check and the disable are ONE locked section — a concurrent mutation waits', async () => {
    const mock = successMock()
    const lun = zvolLun()
    const tgt = target([lun])
    let entered!: () => void
    const inCheck = new Promise<void>((r) => {
      entered = r
    })
    let release!: () => void
    const held = new Promise<void>((r) => {
      release = r
    })

    const run = runImageRestore(mock, deps(mock, lun, tgt, {
      readSessions: async () => {
        entered()
        await held
        return []
      },
    }), noop)
    // A restore that never asks fails HERE rather than hanging the suite.
    assert.equal(await raceAgainstTime(inCheck, 200), 'ran', 'the job must re-read the sessions')

    // Any other iSCSI mutation queued now must wait: reading the sessions and
    // acting on the answer is one decision, and a targetcli run in between
    // would make the answer stale before the disable lands.
    let ran = false
    const other = withIscsiLock(async () => {
      ran = true
    })
    assert.equal(await raceAgainstTime(other), 'waited')
    assert.equal(ran, false)

    release()
    await run
    await other
    assert.equal(ran, true)
  })

  it('the image STREAM does not hold the lock — an hours-long restore blocks no mutation', async () => {
    const mock = successMock()
    const lun = zvolLun()
    const tgt = target([lun])
    let streaming!: () => void
    const hasStarted = new Promise<void>((r) => {
      streaming = r
    })
    let release!: () => void
    const finish = new Promise<void>((r) => {
      release = r
    })

    // The mock has no notion of a slow child, so the stream is gated here: the
    // restore is parked mid-image, exactly where a real one spends its hours.
    const gated: CommandExecutor = {
      exec: (c, a, o) => mock.exec(c, a, o),
      pipeline: (c1, a1, c2, a2) => mock.pipeline(c1, a1, c2, a2),
      execToStream: async (c, a, t, o) => {
        streaming()
        await finish
        return mock.execToStream(c, a, t, o)
      },
    }

    const run = runImageRestore(gated, deps(mock, lun, tgt), noop)
    await hasStarted
    // The disable has landed and the lock is free again.
    assert.ok(mock.calls.some(c => c.args.includes('disable')), JSON.stringify(mock.calls))
    const other = withIscsiLock(async () => 'mutated')
    assert.equal(await raceAgainstTime(other), 'ran')

    release()
    await run
    // And the re-enable still ran, after the stream, under the lock again.
    assert.ok(mock.calls.some(c => c.args.includes('enable')))
  })
})

describe('runImageRestore — failures', () => {
  it('a MID-STREAM failure leaves the target DISABLED and says the LUN is partial', async () => {
    const mock = new MockExecutor()
    // cr3.lunrestore: the volume takes the restore mark (zfs set / inherit) and its size is read back.
    mock.addFixture(NO_MARK)
    mock.addFixture({ command: ZFS, result: { stdout: `${IMAGE_SIZE}\n`, stderr: '', exitCode: 0 } })
    mock.addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addStreamFixture({
      command: PBC,
      result: {
        // The real ENOSPC transcript from the size-mismatch capture.
        stderr: 'Error: No space left on device (os error 28)\n',
        exitCode: 255,
        bytesWritten: 268435456,
      },
    })
    const lun = zvolLun()
    const tgt = target([lun])
    await assert.rejects(
      runImageRestore(mock, deps(mock, lun, tgt), noop),
      (err: Error) => {
        assert.match(err.message, /the image was partially written \(268435456 of 536870912 bytes reached/)
        assert.match(err.message, /disabled until you restore again or accept the state/)
        // cr3.lunrestore (D5 e): the way to accept is named.
        assert.match(err.message, /Enable on the iSCSI screen asks you to confirm that you accept the partial image, and removes the restore mark on tank\/vol1/)
        return true
      },
    )
    // The `finally` did NOT re-enable: a half-written LUN must not be served —
    // and the mark set before the stream stays on the volume.
    assert.deepEqual(argvOf(mock), [
      `${ZFS} get -Hp -o value,source anas:restore -- tank/vol1`,
      `${TARGETCLI} /iscsi/${IQN}/tpg1 disable`,
      `${TARGETCLI} saveconfig`,
      `${ZFS} set anas:restore=<mark> -- tank/vol1`,
      `${PBC} restore ${SNAP} vol.img - --ns gtrestore`,
    ])
  })

  it('a failure BEFORE any byte lands re-enables the target in the finally', async () => {
    const mock = new MockExecutor()
    // cr3.lunrestore: the volume takes the restore mark (zfs set / inherit) and its size is read back.
    mock.addFixture(NO_MARK)
    mock.addFixture({ command: ZFS, result: { stdout: `${IMAGE_SIZE}\n`, stderr: '', exitCode: 0 } })
    mock.addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addStreamFixture({
      command: PBC,
      result: {
        stderr: 'Error: snapshot host/gtrestore/2020-01-01T00:00:00Z does not exist.\n',
        exitCode: 255,
        bytesWritten: 0,
      },
    })
    const lun = zvolLun()
    const tgt = target([lun])
    await assert.rejects(
      runImageRestore(mock, deps(mock, lun, tgt), noop),
      (err: Error) => {
        assert.match(err.message, /does not exist/)
        assert.match(err.message, /Nothing was written to \/dev\/zvol\/tank\/vol1/)
        return true
      },
    )
    // cr3.lunrestore: nothing was written, so the mark set before the stream is
    // removed again before the target comes back.
    assert.deepEqual(argvOf(mock), [
      `${ZFS} get -Hp -o value,source anas:restore -- tank/vol1`,
      `${TARGETCLI} /iscsi/${IQN}/tpg1 disable`,
      `${TARGETCLI} saveconfig`,
      `${ZFS} set anas:restore=<mark> -- tank/vol1`,
      `${PBC} restore ${SNAP} vol.img - --ns gtrestore`,
      `${ZFS} inherit anas:restore -- tank/vol1`,
      `${TARGETCLI} /iscsi/${IQN}/tpg1 enable`,
      `${TARGETCLI} saveconfig`,
    ])
  })

  it('a re-enable that itself fails does not replace the restore error — it is said loudly', async () => {
    const mock = new MockExecutor()
    // cr3.lunrestore: the volume takes the restore mark (zfs set / inherit) and its size is read back.
    mock.addFixture(NO_MARK)
    mock.addFixture({ command: ZFS, result: { stdout: `${IMAGE_SIZE}\n`, stderr: '', exitCode: 0 } })
    // disable + its saveconfig succeed; the enable fails.
    mock.addFixture({
      command: TARGETCLI,
      results: [
        { stdout: '', stderr: '', exitCode: 0 },
        { stdout: '', stderr: '', exitCode: 0 },
        { stdout: '', stderr: 'targetcli: enable failed', exitCode: 1 },
      ],
    })
    mock.addStreamFixture({
      command: PBC,
      result: { stderr: 'restore complete (512 MiB processed in 0.6s)    \n', exitCode: 0, bytesWritten: IMAGE_SIZE },
    })
    const lun = zvolLun()
    const tgt = target([lun])
    const result = await runImageRestore(mock, deps(mock, lun, tgt), noop)
    assert.equal(result.complete, true)
    assert.equal(result.targetReEnabled, false)
    assert.ok(result.warnings?.some(w => /THE TARGET IS STILL DISABLED/.test(w)), JSON.stringify(result.warnings))
  })

  it('cr3.backup BACKUP-M5: a FAILED restore whose re-enable also fails says the target is still disabled in its error', async () => {
    const mock = new MockExecutor()
    mock.addFixture(NO_MARK)
    mock.addFixture({ command: ZFS, result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({
      command: TARGETCLI,
      results: [
        { stdout: '', stderr: '', exitCode: 0 },
        { stdout: '', stderr: '', exitCode: 0 },
        { stdout: '', stderr: 'targetcli: enable failed', exitCode: 1 },
      ],
    })
    // pbc fails before a byte is written (auth): the error says "Nothing was
    // written" and, before this fix, dropped the re-enable failure entirely.
    mock.addStreamFixture({
      command: PBC,
      // cr3.lunrestore (review2 B): a failure pbc reports before it fetches any data (GT-56).
      // review3 3: the CAPTURED line, with its stop (backup-failure-taxonomy.txt CASE 4).
      result: { stderr: 'Error: permission check failed.\n', exitCode: 255, bytesWritten: 0 },
    })
    const lun = zvolLun()
    await assert.rejects(
      runImageRestore(mock, deps(mock, lun, target([lun])), noop),
      (err: Error) => {
        assert.match(err.message, /Nothing was written/)
        assert.match(err.message, /THE TARGET IS STILL DISABLED: re-enabling iqn\.2026-08\.nas\.anas:vmstore failed/)
        return true
      },
    )
  })

  it('a byte count that disagrees with the manifest is not a silent pass: unverified, the target stays disabled (review3 6: it used to be a warning beside a re-enable)', async () => {
    const mock = successMock({ bytesWritten: IMAGE_SIZE - 4096 })
    const lun = zvolLun()
    const tgt = target([lun])
    await assert.rejects(runImageRestore(mock, deps(mock, lun, tgt), noop), (err: Error) => {
      assert.match(err.message, /^the client reported the image complete, but 536866816 bytes reached \/dev\/zvol\/tank\/vol1, not the image's 536870912: target .* stays disabled/)
      assert.equal((err as Error & { jobErrorCode?: string }).jobErrorCode, 'IMAGE_UNVERIFIED')
      assert.doesNotMatch(err.message, /verify the LUN's contents before serving it/)
      return true
    })
    assert.equal(mock.calls.filter(c => c.command === TARGETCLI && c.args.includes('enable')).length, 0, 'never served')
  })

  it('cr.48d: a classified failure whose pbc stderr echoes the repo secret is masked in the thrown job error', async () => {
    // The `detail` sentence rides the job error AND the audit line verbatim
    // (the route's completion reading), so a pbc error line that echoes the
    // secret this restore handed it must meet `[secret]` there — twice: once
    // on the partial-write path (the LUN stays disabled), once before any byte
    // lands (the target comes back).
    const caseImpl = async (stderr: string, bytesWritten: number, expected: RegExp, noBytes: boolean) => {
      const mock = new MockExecutor()
      // cr3.lunrestore: the volume takes the restore mark (zfs set / inherit) and its size is read back.
      mock.addFixture(NO_MARK)
      mock.addFixture({ command: ZFS, result: { stdout: `${IMAGE_SIZE}\n`, stderr: '', exitCode: 0 } })
      mock.addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
      mock.addStreamFixture({ command: PBC, result: { stderr, exitCode: 255, bytesWritten } })
      const lun = zvolLun()
      const tgt = target([lun])
      await assert.rejects(
        runImageRestore(mock, deps(mock, lun, tgt), noop),
        (err: Error) => {
          assert.match(err.message, expected, err.message)
          assert.ok(err.message.includes('[secret]'), err.message)
          assert.ok(!err.message.includes('super-secret'), err.message)
          return true
        },
      )
      const enables = mock.calls.filter(c => c.command === TARGETCLI && c.args.includes('enable'))
      if (noBytes)
        assert.equal(enables.length, 1, 'a clean miss re-enables the target')
      else
        assert.deepEqual(enables, [], 'a partial write stays offline')
    }

    // (a) a classified failure — the dropped-connection wording, partial and clean.
    await caseImpl(
      'Error: error extracting archive - connection closed because of a broken pipe while using super-secret\n',
      268435456,
      /dropped part-way through the image/,
      false,
    )
    // A snapshot the client cannot find, before any byte landed.
    await caseImpl(
      // review3 3: the captured line's shape (F1), the secret inside the name it echoes.
      'Error: snapshot host/super-secret/2020-01-01T00:00:00Z does not exist.\n',
      0,
      /missing NAMESPACE/,
      true,
    )
  })

  it('cr.48d: the generic fallback masks the echoed secret in the thrown job error too (b)', async () => {
    const mock = new MockExecutor()
    // cr3.lunrestore: the volume takes the restore mark (zfs set / inherit) and its size is read back.
    mock.addFixture(NO_MARK)
    mock.addFixture({ command: ZFS, result: { stdout: `${IMAGE_SIZE}\n`, stderr: '', exitCode: 0 } })
    mock.addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addStreamFixture({
      command: PBC,
      result: { stderr: 'Error: proxmox-backup-client rejected super-secret\n', exitCode: 255, bytesWritten: 0 },
    })
    const lun = zvolLun()
    const tgt = target([lun])
    await assert.rejects(
      runImageRestore(mock, deps(mock, lun, tgt), noop),
      (err: Error) => {
        // cr3.lunrestore (review2 B): an unclassified failure with no progress is
        // not proof that nothing was written — the sentence says it is not known.
        assert.match(err.message, /how much of the image reached \/dev\/zvol\/tank\/vol1 is not known \(possibly none\)/, err.message)
        assert.match(err.message, /Error: proxmox-backup-client rejected \[secret\]$/)
        assert.ok(err.message.includes('[secret]'), err.message)
        assert.ok(!err.message.includes('super-secret'), err.message)
        return true
      },
    )
  })

  it('cr.48d: a pbc that cannot be started carries no secret in the rejection the job would record', async () => {
    const mock = new MockExecutor()
    // cr3.lunrestore: the volume takes the restore mark (zfs set / inherit) and its size is read back.
    mock.addFixture(NO_MARK)
    mock.addFixture({ command: ZFS, result: { stdout: `${IMAGE_SIZE}\n`, stderr: '', exitCode: 0 } })
    mock.addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addStreamFixture({
      command: PBC,
      // The `result` is the run-time throw's dead weight — the interface needs
      // it, and a throwing fixture never reaches it.
      result: { stderr: '', exitCode: 0, bytesWritten: 0 },
      // cr3.lunrestore (review2 B): the executor's own "never started" (only it can say so).
      throws: new StreamNotStartedError('spawn /usr/bin/proxmox-backup-client ENOENT while using super-secret'),
    })
    const lun = zvolLun()
    const tgt = target([lun])
    await assert.rejects(
      runImageRestore(mock, deps(mock, lun, tgt), noop),
      (err: Error) => {
        assert.match(err.message, /could not be started/)
        assert.ok(err.message.includes('[secret]'), err.message)
        assert.ok(!err.message.includes('super-secret'), err.message)
        return true
      },
    )
  })
})

describe('readBackWarnings — the serial and attributes must survive', () => {
  it('an unchanged LUN warns about nothing', () => {
    assert.deepEqual(readBackWarnings(zvolLun(), zvolLun()), [])
  })

  it('a changed SERIAL is named — initiators and PVE volids key on it', () => {
    const w = readBackWarnings(zvolLun(), zvolLun({ serial: 'different-uuid' }))
    assert.equal(w.length, 1)
    assert.match(w[0], /unit serial changed/)
    assert.match(w[0], /9bc6e907-6015-4267-be4f-5a0617cb3d71 -> different-uuid/)
  })

  it('a changed BACKING PATH is named', () => {
    const w = readBackWarnings(zvolLun(), zvolLun({ backingPath: '/dev/zvol/tank/other' }))
    assert.match(w[0], /now points at '\/dev\/zvol\/tank\/other'/)
  })

  it('changed ATTRIBUTES are named key by key', () => {
    const w = readBackWarnings(zvolLun(), zvolLun({
      attributes: { emulateTpu: false, emulateTpws: true, blockSize: 512, writeBack: false, maxUnmapLbaCount: 524288 },
    }))
    assert.match(w[0], /attributes changed/)
    assert.match(w[0], /emulateTpu: true -> false/)
  })

  it('a LUN that could not be read back at all says so', () => {
    const w = readBackWarnings(zvolLun(), undefined)
    assert.match(w[0], /could not be read back after the restore/)
  })

  it('the read-back failure surfaces in the result rather than failing a good write', async () => {
    const mock = successMock()
    const lun = zvolLun()
    const tgt = target([lun])
    const result = await runImageRestore(
      mock,
      deps(mock, lun, tgt, { readBack: async () => { throw new Error('configfs gone') } }),
      noop,
    )
    assert.equal(result.complete, true)
    assert.ok(result.warnings?.some(w => /LIO read-back failed: configfs gone/.test(w)))
  })
})

// ============================================================================
//  cr.48e — the forwarded progress line is masked at the door
// ============================================================================

describe('cr.48e — the in-place door masks the forwarded progress line', () => {
  it('a progress-shaped line echoing the repo secret forwards [secret]; the percent still parses off the raw chunk', async () => {
    // The progress SHAPE does not guarantee the CONTENT: a line matching
    // `progress N% (…)` can carry an error fragment quoting the credential
    // (cr.48d left this line verbatim — that is the carrier this step closes).
    const mock = new MockExecutor()
    // cr3.lunrestore: the volume takes the restore mark (zfs set / inherit) and its size is read back.
    mock.addFixture(NO_MARK)
    mock.addFixture({ command: ZFS, result: { stdout: `${IMAGE_SIZE}\n`, stderr: '', exitCode: 0 } })
    mock.addFixture({ command: TARGETCLI, result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addStreamFixture({
      command: PBC,
      result: {
        stderr: 'progress 25% (Error: credential rejected super-secret)\r',
        exitCode: 255,
        bytesWritten: 0,
      },
    })
    const seen: string[] = []
    const lun = zvolLun()
    // The run itself fails at exit 255 — this test is about what the progress
    // sink received on the way, so the rejection is only collected, not judged.
    await assert.rejects(runImageRestore(mock, deps(mock, lun, target([lun])), m => seen.push(m)))
    const line = seen.find(m => m.startsWith('restore progress'))
    assert.ok(line, `no forwarded progress line in: ${JSON.stringify(seen)}`)
    // The percentage survived the RAW parse — the mask runs after extraction.
    assert.match(line, /^restore progress 25%/)
    assert.match(line, /\[secret\]/)
    assert.ok(!line.includes('super-secret'), line)
  })
})
