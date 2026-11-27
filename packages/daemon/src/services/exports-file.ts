import { configFileOwner } from './config-file-owner.js'

/**
 * The node's /etc/exports: the one door to its path, its backup copy and its
 * three-answer read (services/config-file-owner.ts). ANAS_EXPORTS_PATH names
 * another file (mock mode seeds a copy), so code under the server uses the
 * path it is handed and asks configuredPath() only as the default when it was
 * handed none.
 */
export const exportsFile = configFileOwner({ label: 'exports', env: 'ANAS_EXPORTS_PATH', defaultPath: '/etc/exports' })
