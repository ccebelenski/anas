import { configFileOwner } from './config-file-owner.js'

/**
 * The node's /etc/mdadm/mdadm.conf: the one door to its path, its backup copy
 * and its three-answer read (services/config-file-owner.ts). ANAS_MDADM_CONF
 * names another file (mock mode points it at a throwaway copy), so code under
 * the server uses the path it is handed and asks configuredPath() only as the
 * default when it was handed none.
 */
export const mdadmFile = configFileOwner({ label: 'mdadm.conf', env: 'ANAS_MDADM_CONF', defaultPath: '/etc/mdadm/mdadm.conf' })
