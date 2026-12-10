/**
 * The fstab entry RECORD's home (own.14 b): what one `MountEntry` — or a
 * scalar lifted from one — answers, with no file and no owner behind it: the
 * fstype tests, the serializer and the option strings a direct mount takes,
 * the CIFS auth token, the inline-secret test, the legacy disable marker and
 * the one sentence a door says about a mountpoint that already has a line.
 * None of these reads /etc/fstab or asks the owner: the file is the owner's
 * (services/fstab-owner.ts), the record is here.
 *
 * Every definition stays in the parser and is referenced directly from here:
 * each is used INSIDE the parser (the disable/enable ops, the serializer, the
 * option builders, `addNewMount`'s guard, the entry reader), so moving one
 * would make the parser import a service. The record module is the one door a
 * consumer reaches for them (the tripwire in
 * `__tests__/config-file-owners.test.ts` names this file as the record's
 * home).
 */

export { ANAS_MARKER, carriesInlineSecret, cifsAuthToken, directMountOptionArgs, isCifs, isNfs, mountAlreadyInFstab, mountOptionTokens, serializeMountLine } from '../parsers/fstab.js'
