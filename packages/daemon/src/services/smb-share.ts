/**
 * The SMB share RECORD's home (own.14 b): what one share name or one share
 * record answers, with no file and no owner behind it — Samba's service
 * identity, the custom-`vfs objects` question, and the four sentences a door
 * says about a record. None of these reads smb.conf or asks the owner: the
 * file is the owner's (services/smb-conf-owner.ts), the record is here.
 *
 * `sectionKey`, `hasCustomVfsObjects` and `customVfsRefusal` stay DEFINED in
 * the parser and are referenced directly from here: the fold is the parser's
 * Samba table, the custom check is the composer's own output, and the
 * refusal's sentence is thrown by the parser's in-job guard, so moving the
 * definitions would make the parser import a service. The record module is
 * the one door a consumer reaches for them (the tripwire in
 * `__tests__/config-file-owners.test.ts` names this file as the record's home).
 */

export { customVfsRefusal, hasCustomVfsObjects, smbSectionKey as sectionKey } from '../parsers/smb-conf.js'

/** The quoted-account-list refusal's sentence (operator-approved; do not reword). */
export function quotedListMessage(name: string): string {
  return `The account list of share '${name}' uses quoted names, which ANAS does not edit. Change \`valid users\` in smb.conf directly; the other settings of this share can still be changed here.`
}

/** A door asked for a share by name and the file has a section of that name without a path. */
export function noPathMessage(name: string): string {
  return `smb.conf has a section '[${name}]' without a path; ANAS does not manage it. Edit the file to change it.`
}

/** A create asked for a name a pathless section already holds. */
export function nameTakenMessage(name: string): string {
  return `smb.conf already has a section '[${name}]'. It has no path, so ANAS does not list it; choose another name.`
}
