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

/**
 * Is this candidate text safe for Samba to load (smbsvc.1)? The ONE gate:
 * `testparm -s` parses the candidate from a temp copy, and a non-zero exit
 * throws with testparm's sentence — the change must not be applied. The temp
 * is the config writer's own private name (atomicTmpPath: same directory as
 * the config, unpredictable, so testparm resolves relatives exactly as it
 * will after the rename), created exclusively at mode 0600 the way
 * writeFileAtomic does, and removed in `finally` — after success AND after
 * failure alike. The caller runs this inside editConfig's transform, so a
 * throw leaves the file's bytes untouched.
 */
export async function assertSmbConfLoads(executor: CommandExecutor, path: string, candidate: string): Promise<void> {
  const tmp = atomicTmpPath(path)
  await writeFile(tmp, candidate, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  try {
    const r = await executor.exec(TESTPARM, ['-s', tmp])
    if (r.exitCode !== 0) {
      throw new Error(`smb.conf failed testparm validation — the change was not applied: `
        + `${r.stderr.trim() || `testparm exited with code ${r.exitCode}`}`)
    }
  }
  finally {
    await rm(tmp, { force: true })
  }
}
