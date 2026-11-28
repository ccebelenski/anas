import type { CommandExecutor } from '../executor/types.js'
import { rm, writeFile } from 'node:fs/promises'
import { configFileOwner } from './config-file-owner.js'
import { atomicTmpPath } from './config-writer.js'

/** The validator every smb.conf write is gated with (smbsvc.1) — named here, once. */
const TESTPARM = '/usr/bin/testparm'

/**
 * The node's /etc/samba/smb.conf: the one door to its path, its backup copy
 * and its three-answer read (services/config-file-owner.ts). SMB_CONF_PATH
 * names another file (mock mode seeds a copy), so code under the server uses
 * the path it is handed and asks configuredPath() only as the default when it
 * was handed none.
 */
export const smbConfFile = configFileOwner({ label: 'smb.conf', env: 'SMB_CONF_PATH', defaultPath: '/etc/samba/smb.conf' })

/** What the gate answers: the candidate loads, or Samba said why it does not. */
export type SmbConfGate
  = | { ok: true }
    | { ok: false, reason: string }

/**
 * Is this candidate text safe for Samba to load (smbsvc.1)? The ONE gate:
 * `testparm -s` parses the candidate from a temp copy and answers (own.10:
 * the smb.conf owner holds this gate and never throws, so it says `invalid`
 * with `reason` = testparm's own output instead of throwing its sentence —
 * the caller builds that sentence). The temp is the config writer's own
 * private name (atomicTmpPath: same directory as the config, unpredictable,
 * so testparm resolves relatives exactly as it will after the rename),
 * created exclusively at mode 0600 the way writeFileAtomic does, and removed
 * in `finally` — after success AND after failure alike. A rejection from
 * `exec` (testparm cannot be STARTED) and a temp copy that cannot be written
 * are NOT Samba rejecting the text: they propagate as the error they are,
 * and the owner answers `write-failed` — never `invalid`.
 */
export async function smbConfCandidateLoads(executor: CommandExecutor, path: string, candidate: string): Promise<SmbConfGate> {
  const tmp = atomicTmpPath(path)
  await writeFile(tmp, candidate, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  try {
    const r = await executor.exec(TESTPARM, ['-s', tmp])
    if (r.exitCode !== 0)
      return { ok: false, reason: r.stderr.trim() || `testparm exited with code ${r.exitCode}` }
    return { ok: true }
  }
  finally {
    await rm(tmp, { force: true })
  }
}
