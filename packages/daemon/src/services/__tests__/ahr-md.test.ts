import type { MdstatArray } from '../../parsers/mdstat.js'
import type { ReadMdArray, UnreadMdArray } from '../ahr-md.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { MockExecutor } from '../../executor/mock.js'
import { parsePvsReport, parseVgsReport } from '../../parsers/lvm-report.js'
import { getArrays, parseMdadmConfDoc } from '../../parsers/mdadm-conf.js'
import { mdadmDetailExportArgs, parseMdadmDetailExport } from '../../parsers/mdadm-detail.js'
import { MDSTAT_CAT_ARGS, parseMdstat } from '../../parsers/mdstat.js'
import { AhrTopologyUnreadableError, readMdArrays, readMdstat, unreadArrayHolders } from '../ahr-md.js'
import { AhrTopologyUnreadableError as ReExportedFromTopology } from '../ahr-topology.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const fixturesDir = join(__dirname, '../../fixtures/ahr')
function loadFixture(name: string): string {
  return readFileSync(join(fixturesDir, name), 'utf-8')
}
function ok(stdout: string) {
  return { stdout, stderr: '', exitCode: 0 }
}
function fail(exitCode: number, stderr: string) {
  return { stdout: '', stderr, exitCode }
}

/** The healthy pve-shape world: md126 + md127; `broken` details exit 1 instead. */
function mdWorld(broken: string[] = []): MockExecutor {
  const mock = new MockExecutor()
  mock.addFixture({ command: '/usr/bin/cat', args: MDSTAT_CAT_ARGS, result: ok(loadFixture('mdstat-clean.txt')) })
  for (const [dev, fixture] of [['md127', 'mdadm-export-r1.txt'], ['md126', 'mdadm-export-r2.txt']] as const) {
    mock.addFixture({
      command: '/usr/sbin/mdadm',
      args: mdadmDetailExportArgs(`/dev/${dev}`),
      result: broken.includes(dev)
        ? fail(1, `mdadm: cannot open /dev/${dev}: injected by the w2b node pass`)
        : ok(loadFixture(fixture)),
    })
  }
  return mock
}

describe('readMdstat — the ONE /proc/mdstat read', () => {
  it('returns the file text when the read succeeds', async () => {
    const text = await readMdstat(mdWorld())
    assert.equal(text, loadFixture('mdstat-clean.txt'))
  })

  it('answers null for an ABSENT /proc/mdstat — no md stack is honestly no arrays', async () => {
    const mock = new MockExecutor()
    mock.addFixture({ command: '/usr/bin/cat', args: MDSTAT_CAT_ARGS, result: fail(1, 'cat: /proc/mdstat: No such file or directory\n') })
    assert.equal(await readMdstat(mock), null)
  })

  it('throws the unreadable error for every OTHER failed mdstat read (D12)', async () => {
    const mock = new MockExecutor()
    mock.addFixture({ command: '/usr/bin/cat', args: MDSTAT_CAT_ARGS, result: fail(1, 'cat: /proc/mdstat: Permission denied\n') })
    await assert.rejects(
      () => readMdstat(mock),
      (err: unknown) => {
        assert.ok(err instanceof AhrTopologyUnreadableError)
        assert.equal(err.command, 'cat /proc/mdstat')
        assert.equal(err.exitCode, 1)
        assert.match(err.stderr, /Permission denied/)
        return true
      },
    )
  })
})

describe('readMdArrays — the ONE md enumeration', () => {
  it('reads every array whose --detail --export exits 0, in mdstat order', async () => {
    const { read, unread } = await readMdArrays(mdWorld())
    assert.equal(unread.length, 0)
    assert.deepEqual(read.map(r => r.mdstat.kernelName), ['md126', 'md127'])
    // The detail is the parsed export, not raw text (name + UUID identity).
    assert.equal(read[1].detail.devName, 'ahr0-r1')
    assert.equal(read[1].detail.level, 'raid5')
  })

  it('a failed --detail is a per-array unread, not a thrown read', async () => {
    const { read, unread } = await readMdArrays(mdWorld(['md127']))
    // The array that READ is still reported — one failed detail does not
    // blind the whole enumeration here; the door decides what it means.
    assert.deepEqual(read.map(r => r.mdstat.kernelName), ['md126'])
    assert.equal(unread.length, 1)
    assert.equal(unread[0].mdstat.kernelName, 'md127')
  })

  it('unreads carry exactly the error the strict doors used to throw inline', async () => {
    const { unread } = await readMdArrays(mdWorld(['md126']))
    const err = unread[0].error
    assert.ok(err instanceof AhrTopologyUnreadableError)
    assert.equal(err.command, 'mdadm --detail --export /dev/md126')
    assert.equal(err.exitCode, 1)
    assert.equal(
      err.message,
      'the AHR topology could not be read (mdadm --detail --export /dev/md126 exited 1: mdadm: cannot open /dev/md126: injected by the w2b node pass)',
    )
  })

  it('unreads keep mdstat order so unread[0] is the first failed array', async () => {
    const { read, unread } = await readMdArrays(mdWorld(['md126', 'md127']))
    assert.equal(read.length, 0)
    assert.deepEqual(unread.map(u => u.mdstat.kernelName), ['md126', 'md127'])
  })

  it('enumerates over an mdstatText it was handed, without re-reading the file', async () => {
    const mock = new MockExecutor()
    mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md127'), result: ok(loadFixture('mdadm-export-r1.txt')) })
    mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md126'), result: ok(loadFixture('mdadm-export-r2.txt')) })
    const { read } = await readMdArrays(mock, loadFixture('mdstat-clean.txt'))
    assert.deepEqual(read.map(r => r.mdstat.kernelName), ['md126', 'md127'])
    assert.equal(mock.calls.some(c => c.command === '/usr/bin/cat'), false)
  })

  it('an ABSENT /proc/mdstat reads as two empty lists', async () => {
    const mock = new MockExecutor()
    mock.addFixture({ command: '/usr/bin/cat', args: MDSTAT_CAT_ARGS, result: fail(1, 'cat: /proc/mdstat: No such file or directory\n') })
    const { read, unread } = await readMdArrays(mock)
    assert.deepEqual(read, [])
    assert.deepEqual(unread, [])
  })

  it('a failed mdstat read propagates the unreadable error (rule 1)', async () => {
    const mock = new MockExecutor()
    mock.addFixture({ command: '/usr/bin/cat', args: MDSTAT_CAT_ARGS, result: fail(1, 'cat: /proc/mdstat: Permission denied\n') })
    await assert.rejects(() => readMdArrays(mock), AhrTopologyUnreadableError)
  })
})

// ---- unreadArrayHolders: rows 6-13 of the ahr.r1 attribution table ---------

// LVM rows are BUILT from the captured reports, never re-typed: every test row
// is a spread of a real `pvs`/`vgs` row with only the tested field changed.
const capturedPvs = parsePvsReport(loadFixture('lvm-pvs.json'))
const capturedVgs = parseVgsReport(loadFixture('lvm-vgs.json'))
function pvRow(name: string, vgName: string | null) {
  return { ...capturedPvs[0], name, vgName }
}
function vgRow(name: string) {
  return { ...capturedVgs[0], name }
}
/** A real mdstat entry from the captured file (md126/md127). */
function capturedEntry(kernelName: string): MdstatArray {
  const found = parseMdstat(loadFixture('mdstat-clean.txt')).find(a => a.kernelName === kernelName)
  assert.ok(found, `mdstat-clean.txt has no ${kernelName}`)
  return found
}
/** An mdstat entry for a device the captured file does not list (md125, md40 and the like). */
function extraEntry(kernelName: string): MdstatArray {
  const found = parseMdstat(`Personalities : [raid1] \n${kernelName} : active raid1 sdf1[1] sdf2[0]\n      1047552 blocks super 1.2 [2/2] [UU]\n      \nunused devices: <none>\n`)
    .find(a => a.kernelName === kernelName)
  assert.ok(found, `synthesized mdstat has no ${kernelName}`)
  return found
}
/** An unread array: the entry plus the error readMdArrays builds for a failed --detail. */
function unreadable(kernelName: string): UnreadMdArray {
  return {
    mdstat: kernelName === 'md126' || kernelName === 'md127' ? capturedEntry(kernelName) : extraEntry(kernelName),
    error: new AhrTopologyUnreadableError(`mdadm --detail --export /dev/${kernelName}`, 1, `mdadm: cannot open /dev/${kernelName}: injected by the w2b node pass`),
  }
}
/** The healthy ahr0 world: both captured band exports read, both captured PVs, one VG. */
const AHR0_READ: ReadMdArray[] = [
  { mdstat: capturedEntry('md126'), detail: parseMdadmDetailExport(loadFixture('mdadm-export-r2.txt')) },
  { mdstat: capturedEntry('md127'), detail: parseMdadmDetailExport(loadFixture('mdadm-export-r1.txt')) },
]
const AHR0_PVS = capturedPvs
const AHR0_VGS = capturedVgs
const NO_CONF = parseMdadmConfDoc('')
const AHR0_WORLD = { read: AHR0_READ, unread: [] as UnreadMdArray[], conf: NO_CONF, vgs: AHR0_VGS, pvs: AHR0_PVS }

/** The rule's four positional arguments, with `over` replacing world facts. */
function world(over: Partial<typeof AHR0_WORLD>) {
  const w = { ...AHR0_WORLD, ...over }
  return [{ read: w.read, unread: w.unread }, getArrays(w.conf), w.vgs, w.pvs] as const
}

describe('unreadArrayHolders — rows 6-13, the per-pool hold rule', () => {
  it('row 6: a pool whose volume group lists an unread array as a PV holds it — cause pv', () => {
    // `bulk` is ANAS-known here only through its pin (evidence), and the pin
    // is an unread UUID — cause pv must still win (priority pv > pin).
    const conf = parseMdadmConfDoc('ARRAY /dev/md/bulk-r1 metadata=1.2 UUID=aaaaaaaa:bbbbbbbb:cccccccc:dddddddd\n')
    const holders = unreadArrayHolders(...world({
      unread: [unreadable('md125')],
      conf,
      vgs: [...AHR0_VGS, vgRow('bulk')],
      pvs: [...AHR0_PVS, pvRow('/dev/md125', 'bulk')],
    }))
    const bulk = holders.get('bulk')
    assert.ok(bulk)
    assert.equal(bulk.cause, 'pv')
    assert.equal(bulk.known, true)
    assert.equal(bulk.pvKernelName, 'md125')
    assert.deepEqual(bulk.unread.map(u => u.mdstat.kernelName), ['md125'])
    // The healthy pool is not held: every fact about it was READ.
    assert.equal(holders.has('ahr0'), false)
  })

  it('row 7: an [unknown] PV or an unaccounted md PV in a pool VG holds — cause unknown-pv', () => {
    // Arm 1 (captured shape, pvs-uuid-missing-pv-row.json): LVM cannot name
    // the PV at all — a dead cache slice reads that way, so the whole pool
    // (and every unread array) is held. Fail-closed over-attrtribution accepted.
    const unknown = unreadArrayHolders(...world({
      unread: [unreadable('md125')],
      pvs: [...AHR0_PVS, { ...capturedPvs[0], name: '[unknown]', vgName: 'ahr0' }],
    }))
    assert.equal(unknown.get('ahr0')?.cause, 'unknown-pv')
    assert.equal(unknown.get('ahr0')?.pvKernelName, null)
    // Arm 2: an md-shaped PV no readable array accounts for (never the
    // guessed /dev/md/<pool>-r<N> of an array that was not seen).
    const unaccounted = unreadArrayHolders(...world({
      unread: [unreadable('md125')],
      vgs: [...AHR0_VGS, vgRow('bulk')],
      pvs: [...AHR0_PVS, pvRow('/dev/md/bulk-r9', 'bulk')],
    }))
    assert.equal(unaccounted.get('bulk')?.cause, 'unknown-pv')
  })

  it('row 7: the REAL [unknown] PV row (GT2) carries vg_name — the pool holds via unknown-pv', () => {
    // GT2 verbatim (a loop-device VG with one of two PVs detached, `pvs
    // --reportformat json --units b --nosuffix -o +dev_size`). The fixture
    // pvs-uuid-missing-pv-row.json has no vg_name only because it was
    // captured with `-o pv_name,pv_uuid`; the real row names its VG.
    const gt2Row = { pv_name: '[unknown]', vg_name: 'gt2vg', pv_fmt: 'lvm2', pv_attr: 'a-m', pv_size: '62914560', pv_free: '62914560', dev_size: '0' }
    const holders = unreadArrayHolders(...world({
      unread: [unreadable('md126')],
      vgs: [...AHR0_VGS, vgRow('gt2vg')],
      pvs: [...AHR0_PVS, pvRow('/dev/md127', 'gt2vg'), ...parsePvsReport(JSON.stringify({ report: [{ pv: [gt2Row] }] }))],
    }))
    const held = holders.get('gt2vg')
    assert.equal(held?.cause, 'unknown-pv')
    assert.equal(held?.known, false)
  })

  it('row 8: a pool VG with no PV rows at all holds — cause no-pv', () => {
    const holders = unreadArrayHolders(...world({
      unread: [unreadable('md125')],
      vgs: [...AHR0_VGS, vgRow('bulk')],
    }))
    const bulk = holders.get('bulk')
    assert.equal(bulk?.cause, 'no-pv')
    assert.equal(bulk?.pvKernelName, null)
  })

  it('row 9: a pin whose UUID no readable array has holds, even with no LVM facts — cause pin', () => {
    // The GT-3 shape: the array could not be opened, LVM shows nothing for
    // the pool — mdadm.conf (ANAS's own record) still says it has bands.
    const conf = parseMdadmConfDoc('ARRAY /dev/md/bulk-r1 metadata=1.2 UUID=aaaaaaaa:bbbbbbbb:cccccccc:dddddddd\n')
    const holders = unreadArrayHolders(...world({ unread: [unreadable('md125')], conf }))
    const bulk = holders.get('bulk')
    assert.equal(bulk?.cause, 'pin')
    assert.equal(bulk?.known, true)
    // A pin whose UUID DID read is not a hold — the array is accounted for.
    const readPin = parseMdadmConfDoc(`ARRAY /dev/md/ahr0-r1 metadata=1.2 UUID=${AHR0_READ[1].detail.uuid}\n`)
    assert.equal(unreadArrayHolders(...world({ unread: [unreadable('md125')], conf: readPin })).has('ahr0'), false)
  })

  it('row 10: all arrays read and every PV accounted for — the rule never fires', () => {
    // The healthy world: both bands read, both PVs accounted for by those
    // reads, and even a pin whose UUID read holds nothing. The empty map is
    // the case every healthy node hits on every list request.
    const readPin = parseMdadmConfDoc(`ARRAY /dev/md/ahr0-r1 metadata=1.2 UUID=${AHR0_READ[1].detail.uuid}\n`)
    assert.equal(unreadArrayHolders(...world({ conf: readPin })).size, 0)
    assert.equal(unreadArrayHolders(...world({})).size, 0)
  })

  it('row 11: a VG with no AHR evidence holds but reports known false — the root-on-md pve shape', () => {
    // `pve` is LVM-real and holds an unread PV (md125 is a root-on-md array
    // here), yet nothing pins or names it as an AHR pool: known false, so the
    // per-pool door never claims "pve is not ours".
    const holders = unreadArrayHolders(...world({
      unread: [unreadable('md125')],
      vgs: [...AHR0_VGS, vgRow('pve')],
      pvs: [...AHR0_PVS, pvRow('/dev/md125', 'pve')],
    }))
    const pve = holders.get('pve')
    assert.equal(pve?.cause, 'pv')
    assert.equal(pve?.known, false)
  })

  it('row 12: an unread array no pool name meets holds nobody — the caller sees a stray', () => {
    // Foreign md40 unread, both ahr0 PVs accounted for by the readable
    // arrays, no foreign pins: an empty map, which is how the per-pool door
    // learns md40 is no pool's (ahr.r1 rule: strays = the map being empty).
    const holders = unreadArrayHolders(...world({ unread: [unreadable('md40')] }))
    assert.equal(holders.size, 0)
    assert.equal(holders.has('ahr0'), false)
  })

  it('a readable array accounts by its KERNEL name only — a foreign /dev/md/<name> twin does not (GT-1)', () => {
    // LVM names a band PV /dev/md125, never /dev/md/bulk-r1 (GT-1). A
    // readable FOREIGN array that happens to carry MD_DEVNAME=bulk-r1 must
    // not account for a VG whose PV is listed by that link name: the pool
    // still holds via unknown-pv.
    const twin: ReadMdArray = {
      mdstat: extraEntry('md40'),
      detail: parseMdadmDetailExport('MD_LEVEL=raid1\nMD_DEVICES=2\nMD_METADATA=1.2\nMD_UUID=99999999:88888888:77777777:66666666\nMD_DEVNAME=bulk-r1\n'),
    }
    const holders = unreadArrayHolders(...world({
      read: [...AHR0_READ, twin],
      unread: [unreadable('md125')],
      vgs: [...AHR0_VGS, vgRow('bulk')],
      pvs: [...AHR0_PVS, pvRow('/dev/md/bulk-r1', 'bulk')],
    }))
    assert.equal(holders.get('bulk')?.cause, 'unknown-pv')
    assert.equal(holders.has('ahr0'), false)
  })

  it('row 13: every name is judged against ALL unread arrays, mdstat order', () => {
    // One unread array (md125) is bulk's by PV; a second (md40) belongs to
    // nothing. ahr0 is held by its unread pin. Both held records must list
    // BOTH unreads in mdstat order — fail-closed: neither pool can rule
    // md40 out of what it could not read, and the strict door reads
    // unreadable[0].unread[0].error as the first-failure error.
    const unread = [unreadable('md125'), unreadable('md40')]
    const conf = parseMdadmConfDoc('ARRAY /dev/md/ahr0-r9 metadata=1.2 UUID=aaaaaaaa:bbbbbbbb:cccccccc:dddddddd\n')
    const holders = unreadArrayHolders(...world({
      unread,
      conf,
      vgs: [...AHR0_VGS, vgRow('bulk')],
      pvs: [...AHR0_PVS, pvRow('/dev/md125', 'bulk')],
    }))
    assert.equal(holders.size, 2)
    assert.equal(holders.get('bulk')?.cause, 'pv')
    assert.equal(holders.get('ahr0')?.cause, 'pin')
    for (const pool of ['ahr0', 'bulk']) {
      assert.deepEqual(holders.get(pool)?.unread.map(u => u.mdstat.kernelName), ['md125', 'md40'])
    }
  })
})

describe('the moved AhrTopologyUnreadableError', () => {
  it('is the same class ahr-topology re-exports — every existing import still resolves', () => {
    assert.equal(ReExportedFromTopology, AhrTopologyUnreadableError)
  })

  it('keeps the moved message shape, with no-stderr fallback', () => {
    assert.equal(
      new AhrTopologyUnreadableError('mdadm --detail --export /dev/md127', 2, '').message,
      'the AHR topology could not be read (mdadm --detail --export /dev/md127 exited 2: no stderr)',
    )
    assert.equal(new AhrTopologyUnreadableError('c', 1, 'x\ny').name, 'AhrTopologyUnreadableError')
  })
})
