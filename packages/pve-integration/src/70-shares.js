/*
 * ANAS — unified Shares view (Epic 6/7: SMB + NFS).
 *
 * One "Shares" menu item under the ANAS section, one grid listing every share
 * across BOTH protocols. Rows are SMB shares ([name] stanzas in smb.conf) and
 * NFS exports (lines in /etc/exports), tagged by a Protocol column. A path
 * shared via SMB and NFS shows as two clearly-labeled rows (DESIGN 5d).
 *
 * Populated by merging GET /shares/smb and GET /shares/nfs client-side into
 * ShareEntry-shaped rows (packages/shared schemas/shares.ts). Toolbar:
 * + SMB Share, + NFS Export, SMB Settings (global config), plus Edit / Remove
 * dispatching on the selected row's protocol. Every mutation is a job
 * (202 + { job }) routed through ANAS.runJob; deletes go through the daemon's
 * confirmation gate (409 + X-Anas-Confirm-Code), reusing the exact challenge →
 * dialog → confirmed-DELETE flow from 60-datasets.js.
 *
 * Near-zero-typing SMB create defaults (DESIGN 5d): browseable=yes,
 * read-only=no, guest=no, a getent-backed user/@group picker for `valid users`.
 * NFS create seeds a client row with rw,sync,no_subtree_check,root_squash.
 * SMB Settings surfaces the 5c network-binding levers: interfaces +
 * bind interfaces only, alongside workgroup / server string.
 *
 * The SMB dialog's "Self-service" fieldset (DESIGN "Self-service on SMB
 * shares", smbsvc.1–3) carries one row per per-share feature the user
 * toggles for their own clients — Previous Versions (smbsvc.1), the
 * Recycle bin (smbsvc.2) and the Time Machine target (smbsvc.3, BETA: the
 * server side is configured per Samba's documentation; the client side is
 * community-verified). Each row is a
 * checkbox + a read-only sentence the dialog fills; a share whose `vfs
 * objects` line is hand-made (ANAS.smb.hasCustomVfsObjects, the daemon's
 * own refusal rule) greys its row with the reason instead of sending a
 * mutation the daemon would refuse 400.
 *
 * ANAS.shares.openSmbCreate / openNfsCreate are exported so 60-datasets.js can
 * offer a contextual "Share…" action pre-filled from a filesystem dataset's
 * mountpoint (this file loads after 60 in lexical concat order; the datasets
 * handler resolves ANAS.shares lazily at click time).
 *
 * Data (paths relative to /v1):
 *   GET    /shares/smb                 → { data: SmbShare[] | ShareEntry(smb)[] }
 *   GET    /shares/nfs                 → { data: NfsExport[] | ShareEntry(nfs)[] }
 *   POST   /shares/smb                 → 202 { job }  (CreateSmbShareRequest)
 *   PUT    /shares/smb/:name           → 202 { job }  (UpdateSmbShareRequest)
 *   DELETE /shares/smb/:name           → 409-confirm then 202
 *   GET    /shares/smb/global          → { data: SmbGlobalConfig }
 *   PUT    /shares/smb/global          → 202 { job }  (UpdateSmbGlobalConfigRequest)
 *   POST   /shares/nfs                 → 202 { job }  (CreateNfsExportRequest)
 *   PUT    /shares/nfs/:path           → 202 { job }  (UpdateNfsExportRequest)
 *   DELETE /shares/nfs/:path           → 409-confirm then 202
 *   GET    /identity/users             → { data: SystemUser[] }
 *   GET    /identity/groups            → { data: SystemGroup[] }
 *
 * Test hooks: view panel cls 'anas-view anas-view-shares', grid cls
 * 'anas-grid-shares', toolbar buttons 'anas-btn-smb-add' / 'anas-btn-nfs-add' /
 * 'anas-btn-smb-settings' / 'anas-btn-share-details' / 'anas-btn-share-edit' /
 * 'anas-btn-share-remove', windows 'anas-win-smb-share' / 'anas-win-nfs-export'
 * / 'anas-win-smb-settings' / 'anas-win-share-remove' / 'anas-win-share-details',
 * field hooks 'anas-fld-smb-name' / 'anas-fld-smb-path' / 'anas-fld-valid-users'
 * / 'anas-fld-hosts-allow' / 'anas-fld-hosts-deny' / 'anas-fld-nfs-path' /
 * 'anas-fld-client-spec' / 'anas-fld-client-options' / 'anas-fld-workgroup' /
 * 'anas-fld-server-string' / 'anas-fld-interfaces'; the SMB dialog's
 * Self-service fieldset (smbsvc.1/.2) 'anas-fld-smb-self-service' /
 * 'anas-fld-smb-previous-versions' / 'anas-fld-smb-previous-versions-note' /
 * 'anas-fld-smb-recycle' / 'anas-fld-smb-recycle-purge' /
 * 'anas-fld-smb-recycle-note' / 'anas-fld-smb-time-machine' /
 * 'anas-fld-smb-time-machine-size' / 'anas-fld-smb-time-machine-unit' /
 * 'anas-fld-smb-time-machine-note';
 * details window
 * 'anas-fld-details-addr' / 'anas-fld-connect' / 'anas-btn-copy'.
 *
 * Plain ES5 to match PVE's compiled ExtJS bundle — no build step, no deps.
 */
(function () {
    'use strict';

    // Guard: only register when the framework namespace is present. Our file is
    // concatenated after 00-core, so this is normally satisfied; the guard keeps
    // a standalone load (e.g. a test harness) from throwing.
    if (typeof window === 'undefined' || !window.ANAS || !window.ANAS.views) {
        return;
    }

    var ANAS = window.ANAS;

    function t(str) {
        return ANAS.t ? ANAS.t(str) : str;
    }

    function enc(s) {
        return ANAS.enc(s);
    }

    // cr3: the default ExtJS BoundList (and a tagfield's tag label) renders
    // its display field as raw HTML. Rows that carry names from the node —
    // accounts and groups from getent, interfaces and addresses — go through
    // these encoded templates instead.
    function encodedListConfig(field) {
        return { tpl: '<tpl for="."><div class="x-boundlist-item">{' + field + ':htmlEncode}</div></tpl>' };
    }

    function encodedLabelTpl(field) {
        return '{' + field + ':htmlEncode}';
    }

    // Split a free-text list (comma / whitespace separated) into a trimmed,
    // empty-filtered array — used for hosts allow/deny and NFS export options.
    function splitList(str) {
        var out = [];
        var parts = ('' + (str || '')).split(/[\s,]+/);
        for (var i = 0; i < parts.length; i++) {
            var p = parts[i].replace(/^\s+|\s+$/g, '');
            if (p) {
                out.push(p);
            }
        }
        return out;
    }

    // ---- Node network (from PVE's own API) ---------------------------------
    //
    // Two features need the node's real network config: the SMB `interfaces`
    // pick list (which NICs/addresses smbd can bind) and the "how to connect"
    // strings (which address a client points at). Both read it from PVE's own
    // API — same page, same session, no new ANAS endpoint (Don't Build
    // Undifferentiated Code). Cached per node on success; any failure falls
    // back to the address the admin's browser is already using.

    var netCache = {};

    function browserHost() {
        try {
            return (window.location && window.location.hostname) || 'localhost';
        } catch (e) {
            return 'localhost';
        }
    }

    // Fold PVE's /nodes/<node>/network array into { addresses, pick }:
    //   addresses — active interfaces that carry an IP (connect-string targets)
    //   pick      — tagfield options for `interfaces`: NIC names, IPs, CIDRs
    function summarizeNet(list) {
        var addresses = [];
        var pick = [];
        var seenAddr = {};
        var seenPick = {};
        function addPick(v) {
            if (v && !seenPick[v]) {
                seenPick[v] = 1;
                pick.push({ name: v });
            }
        }
        addPick('lo');
        for (var i = 0; i < (list || []).length; i++) {
            var n = list[i] || {};
            if (n.iface) {
                addPick(n.iface);
            }
            if (n.address) {
                addPick(n.address);
                if (n.active && !seenAddr[n.address]) {
                    seenAddr[n.address] = 1;
                    addresses.push(n.address);
                }
            }
            if (n.cidr) {
                addPick(n.cidr);
            }
        }
        if (!addresses.length) {
            addresses.push(browserHost());
        }
        return { addresses: addresses, pick: pick };
    }

    function loadNodeNet(node, cb) {
        if (netCache[node]) {
            cb(netCache[node]);
            return;
        }
        var fallback = { addresses: [browserHost()], pick: [{ name: 'lo' }] };
        try {
            Ext.Ajax.request({
                url: '/api2/json/nodes/' + encodeURIComponent(node) + '/network',
                method: 'GET',
                timeout: 8000,
                success: function (resp) {
                    var info = fallback;
                    try {
                        var body = Ext.decode(resp.responseText);
                        info = summarizeNet(body && body.data);
                    } catch (e) {
                        // keep fallback
                    }
                    netCache[node] = info;
                    cb(info);
                },
                // Don't cache a transient failure — retry next open.
                failure: function () {
                    cb(fallback);
                },
            });
        } catch (e) {
            cb(fallback);
        }
    }

    // Copy text to the clipboard, with a hidden-textarea fallback for browsers
    // that block the async Clipboard API over the PVE origin.
    function copyText(text) {
        function ok() {
            try {
                ANAS.toast(t('Copied to clipboard'));
            } catch (e) {
                // toast unavailable — silent success
            }
        }
        function fallback() {
            try {
                var ta = document.createElement('textarea');
                ta.value = text;
                ta.style.position = 'fixed';
                ta.style.top = '-1000px';
                ta.style.opacity = '0';
                document.body.appendChild(ta);
                ta.focus();
                ta.select();
                document.execCommand('copy');
                document.body.removeChild(ta);
                ok();
            } catch (e) {
                // give up silently
            }
        }
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(text).then(ok, fallback);
                return;
            }
        } catch (e) {
            // fall through
        }
        fallback();
    }

    // ---- Row normalisation -------------------------------------------------
    //
    // The daemon may return the raw schema types (SmbShare[] / NfsExport[]) or
    // the ShareEntry discriminated-union shape ({ protocol, share|export, … }).
    // Both are folded into flat grid rows carrying the original object as `raw`
    // for edit/remove dispatch.

    function normSmb(item) {
        var share;
        var active;
        if (item && item.share) {
            // ShareEntry(smb) or { share, activeConnections } wrapper.
            share = item.share;
            active = item.activeConnections;
        } else {
            // Raw SmbShare.
            share = item || {};
            active = item ? item.activeConnections : undefined;
        }
        // cr3 (INVENTED-STATE-M6): the daemon sends the real count, or null
        // when smbstatus could not be read. Absent or null is UNKNOWN — never
        // a fallback 0 (a detail payload's connection list still counts).
        if ((active === undefined || active === null) && share && share.connections
            && !share.connectionsUnknown) {
            active = share.connections.length;
        }
        if (active === undefined) {
            active = null;
        }
        return {
            protocol: 'smb',
            name: share.name,
            path: share.path,
            // Read-time staleness observation from the daemon: false = the
            // shared path is missing on disk; undefined = unknown (old daemon
            // or a stat that failed — render as today, never flag stale).
            pathExists: share.pathExists,
            // cr.35: which of the outcomes the check had (exists / missing /
            // not-answering / unreadable; cr5.sp adds not-mounted); absent
            // from an old daemon.
            pathState: share.pathState,
            // cr5.sp: the daemon's sentence for not-mounted (and for an
            // unreadable decided by the mount facts); absent otherwise.
            pathDetail: share.pathDetail,
            activeConnections: (active === null || isNaN(Number(active))) ? null : Number(active),
            raw: share,
        };
    }

    function normNfs(item) {
        var exp;
        if (item && item['export']) {
            // ShareEntry(nfs) shape.
            exp = item['export'];
        } else {
            // Raw NfsExport.
            exp = item || {};
        }
        return {
            protocol: 'nfs',
            name: exp.path,
            path: exp.path,
            pathExists: exp.pathExists,
            pathState: exp.pathState,
            pathDetail: exp.pathDetail,
            activeConnections: null,
            raw: exp,
        };
    }

    // cr3.shares (second review): the row standing in for a list that could
    // not be read — it carries the reason and offers no action.
    function readErrorRow(proto, message) {
        return {
            protocol: proto,
            name: '',
            path: '',
            pathExists: undefined,
            pathState: undefined,
            activeConnections: null,
            raw: { readError: '' + (message || '') },
        };
    }

    // own.5: the main smb.conf may load other configuration (an `include`, a
    // registry include, a `config file`). ANAS reads and manages only the main
    // file, so the panel says which other files that file names — every value
    // from the file HTML-encoded. Empty when there is nothing to say.
    function smbOtherConfigNotice(otherConfiguration) {
        if (!otherConfiguration || !otherConfiguration.entries || !otherConfiguration.entries.length) {
            return '';
        }
        var listed = [];
        var i;
        for (i = 0; i < otherConfiguration.entries.length; i++) {
            var entry = otherConfiguration.entries[i];
            var label;
            if (entry.kind === 'registry') {
                label = 'include = registry';
            } else if (entry.kind === 'config-file') {
                label = 'config file = ' + entry.value;
            } else {
                label = 'include = ' + entry.value;
            }
            listed.push(enc(label) + t(', line ') + enc(entry.line));
        }
        return '<span style="color:var(--anas-warn,#b06a12);">'
            + '<i class="fa fa-exclamation-triangle" style="margin-right:5px;"></i>'
            + enc(t('This smb.conf loads other configuration')) + ' (' + listed.join('; ') + '). '
            + enc(t('ANAS reads and manages only')) + ' ' + enc(otherConfiguration.file) + '; '
            + enc(t('shares defined elsewhere are not shown here. Run testparm -s to see everything Samba serves.'))
            + '</span>';
    }

    // Show the notice above the grid on every load, and hide it when the file
    // loads nothing else (a notice left after the include is removed is wrong).
    function updateSmbOtherConfigNotice(grid, otherConfiguration) {
        try {
            var notice = grid.down('#smbOtherConfigNotice');
            if (notice) {
                var html = smbOtherConfigNotice(otherConfiguration);
                notice.setHtml(html);
                notice.setHidden(!html);
            }
        } catch (e) {
            // non-fatal
        }
    }

    function readErrorOf(rec) {
        var raw = rec ? rec.get('raw') : null;
        return raw && raw.readError !== undefined ? raw.readError : null;
    }

    // ---- Renderers ---------------------------------------------------------

    function renderProtocol(v) {
        var proto = ('' + v).toUpperCase();
        var color = v === 'smb' ? '#3468c0' : '#8a2be2';
        return '<span class="anas-badge anas-badge-' + enc(v) + '"'
            + ' style="display:inline-block;padding:1px 8px;border-radius:3px;'
            + 'color:#fff;font-size:0.85em;background:' + color + ';">'
            + enc(proto) + '</span>';
    }

    // Tooltip text for a stale (missing-path) share. Kept as a constant so the
    // hook class + copy stay in one place.
    var STALE_TIP = 'The shared path no longer exists on disk. The share '
        + 'definition is stale — clients cannot use it. Remove it or restore '
        + 'the path.';

    // cr.35: the path did not answer a 2 s stat — a hung mount under the
    // share. Not "missing" and not "fine": the daemon could not tell.
    var HUNG_TIP = 'The shared path did not answer within 2 seconds. The '
        + 'storage under it (usually an NFS or CIFS mount) is hung, so clients '
        + 'probably cannot use the share either. Check the mount on the '
        + 'Mounts screen.';
    // cr.35: the stat answered with an error other than "missing" (stale
    // file handle, permission, I/O error).
    var UNREADABLE_TIP = 'The shared path could not be checked: the system '
        + 'reported an error other than "missing" (for example a stale file '
        + 'handle or an I/O error). See the dashboard warning for the message.';
    // cr5.sp: the path is on storage the system is configured to have and
    // does not have mounted right now — clients are served the directory
    // below the mountpoint. The daemon sends the mount's name; this is only
    // the fallback when it did not.
    var NOT_MOUNTED_TIP = 'The storage this path belongs on is not mounted.';

    function pathTag(cls, text, tip, bg) {
        return ' <span class="' + cls + '" title="' + enc(t(tip)) + '"'
            + ' style="display:inline-block;margin-left:6px;padding:0 7px;'
            + 'border-radius:9px;font-size:0.82em;font-weight:600;color:#fff;'
            + 'background:' + bg + ';vertical-align:baseline;">'
            + enc(t(text)) + '</span>';
    }

    // The daemon's sentence for a path check, when it sent one (cr5.sp): a
    // string, or null. It passes through t() unchanged because no catalog
    // carries it, as renderRowWarnings does.
    function pathDetailOf(rec) {
        var d = rec.get('pathDetail');
        return (typeof d === 'string' && d !== '') ? d : null;
    }

    // Path column. The daemon's read-time path check (pathState, cr.35,
    // cr5.sp): missing → the backing storage is gone and the share is stale: a
    // danger-styled "path missing" tag (hook class 'anas-share-stale');
    // not-answering → an amber "path not answering" tag (hung mount);
    // not-mounted → an amber "not mounted" tag: the storage this path belongs
    // on is not mounted (clients are served the directory below it, or
    // nothing when that directory is absent), with the daemon's own sentence
    // (naming the mount) as the tooltip;
    // unreadable → a muted "path unreadable" tag, whose tooltip is the
    // daemon's sentence when it decided the path through the mount facts.
    // exists, or no check at all (an old daemon), renders the bare path. An
    // old daemon's pathExists === false still gets the missing tag.
    function renderPath(v, meta, rec) {
        var html = enc(v);
        var state = rec.get('pathState');
        if (state === 'missing' || (!state && rec.get('pathExists') === false)) {
            html += pathTag('anas-share-stale', 'path missing', STALE_TIP,
                'var(--anas-danger,#c23b2c)');
        } else if (state === 'not-answering') {
            html += pathTag('anas-share-hung', 'path not answering', HUNG_TIP,
                'var(--anas-warn,#b06a12)');
        } else if (state === 'not-mounted') {
            html += pathTag('anas-share-not-mounted', 'not mounted',
                pathDetailOf(rec) || NOT_MOUNTED_TIP, 'var(--anas-warn,#b06a12)');
        } else if (state === 'unreadable') {
            // The daemon's sentence, when it sent one, IS the reason (the
            // mount facts could not be read); the constant tip describes a
            // stat error and would contradict it.
            html += pathTag('anas-share-unreadable', 'path unreadable',
                pathDetailOf(rec) || UNREADABLE_TIP, 'var(--anas-muted,gray)');
        }
        return html + renderRowWarnings(rec);
    }

    // Row warnings the daemon sends (cr4.conf D-2: an NFS path exported on
    // more than one line cannot be edited). The sentence rides the tag's
    // tooltip — the same shape as the path-state tags beside it.
    function renderRowWarnings(rec) {
        var raw = rec ? rec.get('raw') : null;
        var warnings = raw && raw.warnings;
        if (!warnings || !warnings.length) {
            return '';
        }
        return pathTag('anas-share-warning', 'warning', warnings.join(' '),
            'var(--anas-warn,#b06a12)');
    }

    // Key attributes summary. SMB: read-only/guest/valid-users; NFS: client
    // count plus a preview of the client specs.
    function renderAttrs(v, meta, rec) {
        if (readErrorOf(rec) !== null) {
            return '';
        }
        var proto = rec.get('protocol');
        var raw = rec.get('raw') || {};
        var parts = [];
        if (proto === 'smb') {
            parts.push(raw.readOnly ? t('read-only') : t('read-write'));
            if (raw.guestOk) {
                parts.push(t('guest'));
            }
            var vu = raw.validUsers || [];
            if (vu.length) {
                parts.push(t('users') + ': ' + vu.join(', '));
            } else if (!raw.guestOk) {
                parts.push(t('any authenticated'));
            }
            var ha = raw.hostsAllow || [];
            if (ha.length) {
                parts.push(t('allow') + ': ' + ha.join(', '));
            }
            return enc(parts.join(' · '));
        }
        var clients = raw.clients || [];
        var specs = [];
        for (var i = 0; i < clients.length; i++) {
            specs.push(clients[i].spec);
        }
        var n = clients.length;
        var label = n + ' ' + (n === 1 ? t('client') : t('clients'));
        if (specs.length) {
            label += ': ' + specs.join(', ');
        }
        return enc(label);
    }

    // Active SMB connection count (from smbstatus, via activeConnections). NFS
    // has no live per-export connection concept — show a dash. cr3
    // (INVENTED-STATE-M6): an SMB count the daemon could not read (null, or
    // absent from an older daemon) renders "unknown", never 0.
    function renderActive(v, meta, rec) {
        if (rec.get('protocol') !== 'smb' || readErrorOf(rec) !== null) {
            return '<span style="color:#888;">&mdash;</span>';
        }
        var raw = rec.get('activeConnections');
        if (raw === null || raw === undefined || isNaN(Number(raw))) {
            meta.tdAttr = 'data-qtip="' + enc(enc(t('The live connections could not be read (smbstatus did not answer).'))) + '"';
            return '<span class="anas-share-active-unknown" style="color:#888;">' + enc(t('unknown')) + '</span>';
        }
        var n = Number(raw);
        if (n > 0) {
            return '<b style="color:#21BF4B;">' + n + '</b>';
        }
        return enc('' + n);
    }

    // ---- Selection + button state -----------------------------------------

    function selectedShare(grid) {
        var sel = grid ? grid.getSelection() : [];
        return (sel && sel.length) ? sel[0] : null;
    }

    function setDisabled(grid, itemId, disabled) {
        var btn = grid.down('#' + itemId);
        if (btn) {
            btn.setDisabled(!!disabled);
        }
    }

    // cr3.shares (review): a share whose name holds characters ANAS does not
    // use is listed but not managed — no action is offered on it.
    function isUnmanaged(rec) {
        var raw = rec ? rec.get('raw') : null;
        // A row standing in for a list that could not be read is no share.
        return !!(raw && (raw.unmanagedName || raw.readError !== undefined));
    }

    var UNMANAGED_TIP = 'Not managed by ANAS: its name contains characters ANAS does not use '
        + '(letters, digits, underscore and hyphen only). Samba serves it; change it in smb.conf.';

    function renderShareName(v, meta, rec) {
        var failed = readErrorOf(rec);
        if (failed !== null) {
            return '<span class="anas-share-read-failed" style="color:var(--anas-warn,#b06a12);">'
                + enc(rec.get('protocol') === 'smb'
                    ? t('The SMB shares could not be read')
                    : t('The NFS exports could not be read'))
                + (failed ? ': ' + enc(failed) : '') + '</span>';
        }
        var html = enc(v);
        if (isUnmanaged(rec)) {
            html += pathTag('anas-share-unmanaged', 'not managed by ANAS', UNMANAGED_TIP,
                'var(--anas-muted,gray)');
        }
        return html;
    }

    function updateShareButtons(grid) {
        var has = !!selectedShare(grid) && !isUnmanaged(selectedShare(grid));
        setDisabled(grid, 'shareDetails', !has);
        setDisabled(grid, 'shareEdit', !has);
        setDisabled(grid, 'shareRemove', !has);
        setDisabled(grid, 'sharePerms', !has);
    }

    // ---- Load --------------------------------------------------------------

    function loadShares(grid, node) {
        if (!grid || grid.destroyed || grid.destroying) {
            return;
        }
        try {
            grid.setLoading(true);
        } catch (e) {
            // non-fatal
        }
        // cr3.shares (second review): a list that could not be read is never
        // an empty list — that half of the grid says it could not be read.
        var smbCall = ANAS.api.get(node, '/shares/smb').then(function (res) {
            return {
                rows: (res && res.data) || [],
                otherConfiguration: (res && res.otherConfiguration) || null,
            };
        }, function (err) {
            ANAS.warn('smb shares load failed: ' + ANAS.errText(err));
            return { readError: ANAS.errText(err) };
        });
        var nfsCall = ANAS.api.get(node, '/shares/nfs').then(function (res) {
            return (res && res.data) || [];
        }, function (err) {
            ANAS.warn('nfs exports load failed: ' + ANAS.errText(err));
            return { readError: ANAS.errText(err) };
        });
        Promise.all([smbCall, nfsCall]).then(function (results) {
            if (grid.destroyed || grid.destroying) {
                return;
            }
            try {
                grid.setLoading(false);
            } catch (e) {
                // non-fatal
            }
            var rows = [];
            var smb = results[0] || {};
            var nfs = results[1] || [];
            var i;
            if (smb.readError !== undefined) {
                rows.push(readErrorRow('smb', smb.readError));
            } else {
                for (i = 0; i < smb.rows.length; i++) {
                    rows.push(normSmb(smb.rows[i]));
                }
            }
            // own.5: what the main smb.conf loads, said above the grid. A read
            // that failed is not "loads nothing": the rows already say so.
            updateSmbOtherConfigNotice(grid, smb.readError !== undefined ? null : smb.otherConfiguration);
            if (nfs.readError !== undefined) {
                rows.push(readErrorRow('nfs', nfs.readError));
            } else {
                for (i = 0; i < nfs.length; i++) {
                    rows.push(normNfs(nfs[i]));
                }
            }
            try {
                grid.getStore().loadData(rows);
            } catch (e2) {
                ANAS.warn('shares store load failed: ' + ANAS.errText(e2));
            }
            updateShareButtons(grid);
        });
    }

    // ---- getent-backed user/@group picker ----------------------------------

    // Load system users (name) and groups (as '@name') into a single store so a
    // multi-value picker can offer both for SMB `valid users` (DESIGN 5d).
    function loadShareIdentity(node, store) {
        var data = [];
        var usersCall = ANAS.api.get(node, '/identity/users').then(function (res) {
            var rows = (res && res.data) || [];
            for (var i = 0; i < rows.length; i++) {
                data.push({ name: rows[i].name });
            }
        }, function (err) {
            ANAS.warn('users load failed: ' + ANAS.errText(err));
        });
        var groupsCall = ANAS.api.get(node, '/identity/groups').then(function (res) {
            var rows = (res && res.data) || [];
            for (var i = 0; i < rows.length; i++) {
                data.push({ name: '@' + rows[i].name });
            }
        }, function (err) {
            ANAS.warn('groups load failed: ' + ANAS.errText(err));
        });
        return Promise.all([usersCall, groupsCall]).then(function () {
            if (store && !store.destroyed) {
                store.loadData(data);
            }
        });
    }

    // ---- SMB self-service: Previous Versions (smbsvc.1) -------------------
    //
    // DESIGN "Self-service on SMB shares" — the row's read-only sentence. The
    // daemon picks the schedule bucket (the finest schedule on the share's
    // dataset, `daily` when none) and the stanza is the store, so the dialog
    // only ever DISPLAYS it: the share's detail carries the bucket when the
    // feature reads as on, and a fresh enable names the note instead. The
    // other refusal states (a flat-layout AHR pool, a path on neither ZFS nor
    // AHR) are not decidable from the share read-model — the row stays live
    // there and the daemon's 400 sentence reaches the operator in the job
    // alert (the existing reload-as-side-effect path).

    var SMB_SELF_SERVICE_GREY_REASON = 'this share has a custom vfs objects line — '
        + 'remove it first';

    // The recycle row's sentence (smbsvc.2), shown while the box is ticked —
    // the same note treatment as Previous Versions. It carries the ground
    // truth (GT 2026-09-22): deleting inside #recycle is a real delete (the
    // module never nests a bin), and turning the feature off never deletes
    // data — the existing bin just stays.
    var SMB_RECYCLE_NOTE = 'Deleted files move to a #recycle folder at the share root, '
        + 'keeping their path. Files deleted from #recycle are gone for real; deleting '
        + 'the folder empties the bin. Turning this off leaves #recycle in place.';

    // The Time Machine row's sentence (smbsvc.3, BETA), shown while the box is
    // ticked — the dedicated-share warning (the cap counts only sparsebundle
    // contents), the ZFS-quota hint, the no-avahi selection sentence, and the
    // beta disclosure (release notes carry the same wording and ask for
    // reports).
    var SMB_TM_NOTE = 'Dedicate this share to Time Machine — the cap counts only '
        + 'sparsebundle contents. On ZFS a dataset quota is the hard limit '
        + '(Datasets). Select it on the Mac by mounting the share in Finder or '
        + 'with tmutil setdestination. Beta: the server side is configured per '
        + "Samba's documentation; the client side is community-verified — please "
        + 'report.';

    // Binary size units — Samba's fruit max-size suffixes are MiB/GiB/TiB, so
    // the dialog's unit combo and its conversions are binary too.
    var MIB = 1024 * 1024;
    var GIB = 1024 * 1024 * 1024;
    var TIB = 1024 * 1024 * 1024 * 1024;

    // A byte cap → the field's { size, unit } split: the largest unit that
    // divides it exactly (T, then G, then M), else whole MiB floored — the
    // round-trip the edit dialog needs when the feature is already on.
    function smbTmSplit(bytes) {
        if (bytes % TIB === 0) { return { size: bytes / TIB, unit: 'T' }; }
        if (bytes % GIB === 0) { return { size: bytes / GIB, unit: 'G' }; }
        if (bytes % MIB === 0) { return { size: bytes / MIB, unit: 'M' }; }
        return { size: Math.floor(bytes / MIB), unit: 'M' };
    }

    // The cap suggestion (smbsvc.3): HALF the storage's available bytes,
    // floored to whole GiB — the design's suggested value, applied only when
    // the box is ticked and the field is still empty.
    function smbTmSuggestedSize(capacity) {
        var avail = capacity && capacity.availableBytes;
        if (!avail || avail <= 0) { return null; }
        return Math.floor(avail / 2 / GIB);
    }

    // A stored cap as the detail sentence reads it: "500 GiB" / "2000 MiB" —
    // the largest unit that divides it exactly, MiB as the smallest step
    // (ANAS never writes below one).
    function smbTmCapText(bytes) {
        var split = smbTmSplit(bytes);
        var unit = { M: t('MiB'), G: t('GiB'), T: t('TiB') }[split.unit];
        return split.size + ' ' + unit;
    }

    // The sentence beside a TICKED box: the bucket the share exposes when the
    // detail already carries one (an edit), the empty-until-a-schedule-runs
    // note for a fresh enable.
    function smbPvNoteText(share) {
        var bucket = share && share.previousVersions && share.previousVersions.bucket;
        if (bucket) {
            return t('exposes the') + ' ' + bucket + ' ' + t("schedule's snapshots");
        }
        return t("Previous Versions will expose this share's finest snapshot "
            + 'schedule; it stays empty until a schedule on this dataset runs (Snapshots menu)');
    }

    // One row's note: the reason when greyed (stands in every box state —
    // the row is hands-off until the line is removed), the row's sentence
    // when ticked, nothing when unticked.
    function syncSmbRowNote(win, noteId, boxId, tickedText, greyed) {
        var note = win.down(noteId);
        var box = win.down(boxId);
        if (!note || !box) {
            return;
        }
        var text = greyed ? t(SMB_SELF_SERVICE_GREY_REASON)
            : (box.getValue() ? tickedText : '');
        if (!text) {
            note.setHtml('');
            note.setHidden(true);
            return;
        }
        note.setHtml('<div style="color:#888;font-size:11px;">' + enc(text) + '</div>');
        note.setHidden(false);
    }

    // The Self-service fieldset (smbsvc.1–3): ALL rows share the same
    // custom-`vfs objects` rule and sentence — one greyed state, one helper,
    // no copy. The purge combo and the Time Machine cap field are live
    // exactly while their boxes are ticked.
    function syncSmbSelfServiceNotes(win, share, greyed) {
        syncSmbRowNote(win, '#previousVersionsNote', '#previousVersions',
            smbPvNoteText(share), greyed);
        var recycleBox = win.down('#recycle');
        syncSmbRowNote(win, '#recycleNote', '#recycle', t(SMB_RECYCLE_NOTE), greyed);
        var purgeCombo = win.down('#recyclePurge');
        if (purgeCombo) {
            purgeCombo.setDisabled(greyed || !(recycleBox && recycleBox.getValue()));
        }
        var tmBox = win.down('#timeMachine');
        syncSmbRowNote(win, '#timeMachineNote', '#timeMachine', t(SMB_TM_NOTE), greyed);
        var tmSize = win.down('#timeMachineSize');
        var tmUnit = win.down('#timeMachineUnit');
        var tmLive = !greyed && !!(tmBox && tmBox.getValue());
        if (tmSize) {
            tmSize.setDisabled(!tmLive);
        }
        if (tmUnit) {
            tmUnit.setDisabled(!tmLive);
        }
    }

    // The purge combo's value as the wire shape: the `never` entry maps to
    // `null`, the days entries to their number.
    function smbPurgeDaysValue(win) {
        var combo = win.down('#recyclePurge');
        var v = combo ? combo.getValue() : null;
        if (v === 'never') {
            return null;
        }
        var days = parseInt(v, 10);
        return isNaN(days) ? 30 : days;
    }

    // ---- SMB share create / edit ------------------------------------------

    // ---- access.1: the share-path grant (GitHub #75) -----------------------
    //
    // The ONE sentence the dialog states about the grant: what happens to the
    // files already there, and that nothing is ever taken away.
    var SMB_GRANT_NOTE = 'Existing files keep their permissions unless applied. '
        + 'Removing a user or deleting the share never takes access away; '
        + 'use Permissions on the share for that.';

    // Same members, any order (a reorder of `valid users` is not a change).
    function sameMembers(a, b) {
        a = a || [];
        b = b || [];
        var seen = {};
        var i;
        for (i = 0; i < a.length; i++) { seen['$' + a[i]] = true; }
        var bSet = {};
        for (i = 0; i < b.length; i++) {
            if (!seen['$' + b[i]]) { return false; }
            bSet['$' + b[i]] = true;
        }
        for (i = 0; i < a.length; i++) {
            if (!bSet['$' + a[i]]) { return false; }
        }
        return true;
    }

    // Does an edit change anything the grant answers to? The daemon asks the
    // same question of the stanza; asking it here keeps an untouched edit's
    // body byte-identical (no grantAccess key).
    function grantRelevantEdit(existing, body) {
        return !sameMembers(existing.validUsers, body.validUsers)
            || !!existing.guestOk !== !!body.guestOk
            || !!existing.readOnly !== !!body.readOnly
            || (existing.path || '') !== (body.path || '');
    }

    // The grant's outcome rides on the job result (ShareAccessGrantResult).
    // The share itself is saved either way, so a refusal or a failure is an
    // alert that says so — never a silent success.
    function reportGrant(job) {
        var grant = job && job.result && job.result.grant;
        if (!grant) {
            return;
        }
        var skipped = (grant.skipped && grant.skipped.length)
            ? ' ' + t('Not granted (no such user or group)') + ': ' + grant.skipped.join(', ') + '.'
            : '';
        // A guest share that lists valid users admits no guest (Samba checks
        // the list against the guest account too), so Everyone was not
        // granted — the daemon's own sentence rides on every outcome.
        var guestNote = grant.guestNote ? ' ' + grant.guestNote : '';
        if (grant.status === 'refused' || grant.status === 'failed') {
            try {
                Ext.Msg.alert(t('Share saved; access not granted'),
                    enc((grant.message || t('The grant did not run.')) + skipped + guestNote));
            } catch (e) {
                ANAS.warn('grant: ' + (grant.message || ''));
            }
        } else if (grant.incomplete) {
            // cr3.shares (fourth review): the walk over the existing files had
            // to leave something out — the daemon's sentence says what.
            try {
                Ext.Msg.alert(t('Share saved; access granted with exceptions'),
                    enc((grant.message || '') + skipped + guestNote));
            } catch (e) {
                ANAS.warn('grant: ' + (grant.message || ''));
            }
        } else {
            // A recursive grant on ZFS switches POSIX ACLs on for the child
            // datasets it crosses (ruling 2026-10-11) — say which.
            var children = (grant.childAclEnabled && grant.childAclEnabled.length)
                ? ' ' + t('POSIX ACLs switched on for child datasets') + ': ' + grant.childAclEnabled.join(', ') + '.'
                : '';
            if (skipped || children || guestNote) {
                ANAS.toast((skipped + children + guestNote).replace(/^ /, ''));
            }
        }
    }

    function openSmbShareWindow(node, existing, preset, onDone) {
        var isEdit = !!existing;
        preset = preset || {};
        // The greyed-with-reason state (smbsvc.1, shared with the recycle row
        // in smbsvc.2): a share whose `vfs objects` line is hand-made cannot
        // enable a self-service feature — the SAME rule the daemon refuses on
        // (ANAS.smb, 10-api.js), so the dialog never offers a toggle the
        // daemon would 400. Static for the dialog's life: the stanza's line
        // does not change while it is open.
        var selfServiceGreyed = !!(isEdit && existing
            && ANAS.smb.hasCustomVfsObjects(existing));
        // The stored purge age on an edit (`never` when the marker is absent
        // or says so), 30 days otherwise — the combo's default and what a
        // fresh enable sends.
        var recyclePurgeInitial = '30';
        if (isEdit && existing && existing.recycle) {
            recyclePurgeInitial = existing.recycle.purgeDays == null
                ? 'never' : String(existing.recycle.purgeDays);
        }
        // The stored Time Machine cap on an edit, split for the size field +
        // unit combo (smbsvc.3); empty on a create — the tick fills the
        // suggestion (half the storage's available space) when it can.
        var tmInitialSize = '';
        var tmInitialUnit = 'G';
        if (isEdit && existing && existing.timeMachine) {
            var tmSplit = smbTmSplit(existing.timeMachine.maxSize);
            tmInitialSize = String(tmSplit.size);
            tmInitialUnit = tmSplit.unit;
        }
        var userGroupStore = Ext.create('Ext.data.Store', {
            fields: ['name'],
            data: [],
        });

        var win;
        try {
            win = Ext.create('Ext.window.Window', {
                cls: 'anas-win-smb-share',
                title: isEdit
                    ? t('Edit SMB Share') + ': ' + enc(existing.name)
                    : t('Add SMB Share'),
                modal: true,
                width: 540,
                resizable: false,
                layout: 'fit',
                items: [{
                    xtype: 'form',
                    itemId: 'form',
                    bodyPadding: 12,
                    border: false,
                    scrollable: true,
                    defaults: { anchor: '100%', labelWidth: 160 },
                    items: [
                        {
                            xtype: 'textfield',
                            itemId: 'name',
                            cls: 'anas-fld-smb-name',
                            fieldLabel: t('Share name'),
                            emptyText: 'media',
                            allowBlank: false,
                            readOnly: isEdit,
                            value: isEdit ? existing.name : (preset.name || ''),
                        },
                        {
                            xtype: 'textfield',
                            itemId: 'path',
                            cls: 'anas-fld-smb-path',
                            fieldLabel: t('Path'),
                            emptyText: '/tank/media',
                            allowBlank: false,
                            value: isEdit ? existing.path : (preset.path || ''),
                        },
                        {
                            xtype: 'textfield',
                            itemId: 'comment',
                            cls: 'anas-fld-smb-comment',
                            fieldLabel: t('Comment'),
                            value: isEdit ? (existing.comment || '') : '',
                        },
                        {
                            xtype: 'checkboxfield',
                            itemId: 'browseable',
                            fieldLabel: t('Browseable'),
                            boxLabel: t('Visible in network browse lists'),
                            checked: isEdit ? !!existing.browseable : true,
                        },
                        {
                            xtype: 'checkboxfield',
                            itemId: 'readOnly',
                            fieldLabel: t('Read-only'),
                            boxLabel: t('Reject writes to this share'),
                            checked: isEdit ? !!existing.readOnly : false,
                        },
                        {
                            xtype: 'checkboxfield',
                            itemId: 'guestOk',
                            fieldLabel: t('Guest access'),
                            boxLabel: t('Allow access without authentication'),
                            checked: isEdit ? !!existing.guestOk : false,
                        },
                        {
                            xtype: 'tagfield',
                            itemId: 'validUsers',
                            cls: 'anas-fld-valid-users',
                            fieldLabel: t('Valid users'),
                            store: userGroupStore,
                            displayField: 'name',
                            listConfig: encodedListConfig('name'),
                            labelTpl: encodedLabelTpl('name'),
                            valueField: 'name',
                            queryMode: 'local',
                            filterPickList: true,
                            forceSelection: false,
                            createNewOnEnter: true,
                            createNewOnBlur: true,
                            emptyText: t('(any authenticated user; @group for a group)'),
                            value: isEdit ? (existing.validUsers || []) : [],
                        },
                        {
                            // access.1 (GitHub #75): the share-path grant —
                            // the Permissions editor with its form pre-filled
                            // from the users above (Read-Write, Read on a
                            // read-only share; guest access → Everyone).
                            xtype: 'fieldset',
                            itemId: 'grantSet',
                            cls: 'anas-fld-smb-grant-set',
                            title: t('Access on the share path'),
                            defaults: { anchor: '100%' },
                            items: [
                                {
                                    xtype: 'checkboxfield',
                                    itemId: 'grantAccess',
                                    cls: 'anas-fld-smb-grant',
                                    boxLabel: t('Grant the selected users access on the share path'),
                                    checked: true,
                                },
                                {
                                    xtype: 'checkboxfield',
                                    itemId: 'grantExisting',
                                    cls: 'anas-fld-smb-grant-existing',
                                    boxLabel: t('Apply to existing files'),
                                    margin: '0 0 0 18',
                                    checked: false,
                                },
                                {
                                    xtype: 'component',
                                    itemId: 'grantNote',
                                    cls: 'anas-note-smb-grant',
                                    style: 'color:#888;font-size:11px;margin:2px 0 6px 18px;',
                                    html: enc(SMB_GRANT_NOTE),
                                },
                            ],
                        },
                        {
                            xtype: 'textfield',
                            itemId: 'hostsAllow',
                            cls: 'anas-fld-hosts-allow',
                            fieldLabel: t('Hosts allow'),
                            emptyText: '10.0.0.0/24, 192.168.1.5',
                            value: isEdit ? (existing.hostsAllow || []).join(', ') : '',
                        },
                        {
                            xtype: 'textfield',
                            itemId: 'hostsDeny',
                            cls: 'anas-fld-hosts-deny',
                            fieldLabel: t('Hosts deny'),
                            value: isEdit ? (existing.hostsDeny || []).join(', ') : '',
                        },
                        {
                            // Self-service (smbsvc.1–3): per-share features
                            // the user's own clients use — Previous Versions,
                            // the Recycle bin and the Time Machine target
                            // (beta).
                            xtype: 'fieldset',
                            itemId: 'selfService',
                            cls: 'anas-fld-smb-self-service',
                            title: t('Self-service'),
                            defaults: { anchor: '100%', labelWidth: 160 },
                            items: [
                                {
                                    xtype: 'checkboxfield',
                                    itemId: 'previousVersions',
                                    cls: 'anas-fld-smb-previous-versions',
                                    fieldLabel: t('Previous Versions'),
                                    boxLabel: t('Let users restore old files from the snapshot schedule'),
                                    checked: isEdit && !!existing.previousVersions,
                                    disabled: selfServiceGreyed,
                                },
                                {
                                    // The read-only sentence beside the box —
                                    // filled by syncSmbSelfServiceNotes below.
                                    xtype: 'component',
                                    itemId: 'previousVersionsNote',
                                    cls: 'anas-fld-smb-previous-versions-note',
                                    hidden: true,
                                    html: '',
                                },
                                {
                                    // Recycle bin (smbsvc.2): vfs_recycle on
                                    // the share, purge age its only knob.
                                    xtype: 'checkboxfield',
                                    itemId: 'recycle',
                                    cls: 'anas-fld-smb-recycle',
                                    fieldLabel: t('Recycle bin'),
                                    boxLabel: t('Let users recover deleted files'),
                                    checked: isEdit && !!existing.recycle,
                                    disabled: selfServiceGreyed,
                                },
                                {
                                    xtype: 'combobox',
                                    itemId: 'recyclePurge',
                                    cls: 'anas-fld-smb-recycle-purge',
                                    fieldLabel: t('Purge deleted files after'),
                                    store: {
                                        fields: ['val', 'label'],
                                        data: [
                                            { val: '7', label: t('7 days') },
                                            { val: '14', label: t('14 days') },
                                            { val: '30', label: t('30 days') },
                                            { val: '90', label: t('90 days') },
                                            { val: 'never', label: t('never') },
                                        ],
                                    },
                                    displayField: 'label',
                                    valueField: 'val',
                                    queryMode: 'local',
                                    editable: false,
                                    forceSelection: true,
                                    value: recyclePurgeInitial,
                                    // Live exactly while the box is ticked;
                                    // synced by syncSmbSelfServiceNotes below.
                                    disabled: true,
                                },
                                {
                                    // The sentence under the row — filled by
                                    // syncSmbSelfServiceNotes below.
                                    xtype: 'component',
                                    itemId: 'recycleNote',
                                    cls: 'anas-fld-smb-recycle-note',
                                    hidden: true,
                                    html: '',
                                },
                                {
                                    // Time Machine target (smbsvc.3, BETA):
                                    // vfs_fruit on the share, the size cap
                                    // its only knob. Beta is IN the label —
                                    // the dialog row, the detail line and the
                                    // release notes all say so.
                                    xtype: 'checkboxfield',
                                    itemId: 'timeMachine',
                                    cls: 'anas-fld-smb-time-machine',
                                    fieldLabel: t('Time Machine target (beta)'),
                                    boxLabel: t('Let a Mac back up to this share'),
                                    checked: isEdit && !!existing.timeMachine,
                                    disabled: selfServiceGreyed,
                                },
                                {
                                    // The required cap, in a size + unit
                                    // field (G the default). Ticked with an
                                    // empty field, it prefills with HALF the
                                    // storage's available space (the share's
                                    // detail carries it) floored to whole GiB.
                                    xtype: 'fieldcontainer',
                                    fieldLabel: t('Size cap'),
                                    labelWidth: 160,
                                    layout: { type: 'hbox' },
                                    defaults: { anchor: '100%' },
                                    items: [
                                        {
                                            xtype: 'numberfield',
                                            itemId: 'timeMachineSize',
                                            cls: 'anas-fld-smb-time-machine-size',
                                            flex: 1,
                                            minValue: 1,
                                            allowDecimals: false,
                                            allowBlank: true,
                                            value: tmInitialSize,
                                            disabled: !tmInitialSize,
                                        },
                                        {
                                            xtype: 'combobox',
                                            itemId: 'timeMachineUnit',
                                            cls: 'anas-fld-smb-time-machine-unit',
                                            width: 80,
                                            margin: '0 0 0 6',
                                            store: {
                                                fields: ['val', 'label'],
                                                data: [
                                                    { val: 'M', label: t('MiB') },
                                                    { val: 'G', label: t('GiB') },
                                                    { val: 'T', label: t('TiB') },
                                                ],
                                            },
                                            displayField: 'label',
                                            valueField: 'val',
                                            queryMode: 'local',
                                            editable: false,
                                            forceSelection: true,
                                            value: tmInitialUnit,
                                            disabled: !tmInitialSize,
                                        },
                                    ],
                                },
                                {
                                    // The sentence under the row — shown
                                    // while the box is ticked; filled by
                                    // syncSmbSelfServiceNotes below.
                                    xtype: 'component',
                                    itemId: 'timeMachineNote',
                                    cls: 'anas-fld-smb-time-machine-note',
                                    hidden: true,
                                    html: '',
                                },
                            ],
                        },
                    ],
                }],
                buttons: [
                    {
                        text: t('Cancel'),
                        handler: function () {
                            win.close();
                        },
                    },
                    {
                        text: isEdit ? t('Save') : t('Create'),
                        cls: 'anas-btn-smb-share-submit',
                        handler: function () {
                            try {
                                submitSmbShare(win, node, isEdit, existing, onDone);
                            } catch (e) {
                                ANAS.warn('smb share submit failed: ' + ANAS.errText(e));
                            }
                        },
                    },
                ],
            });
        } catch (e) {
            ANAS.warn('smb share window failed: ' + ANAS.errText(e));
            return;
        }
        win.show();
        // access.1: "apply to existing files" belongs to the grant — live only
        // while the grant is ticked (an unticked grant sends nothing at all).
        var grantBox = win.down('#grantAccess');
        var grantExisting = win.down('#grantExisting');
        if (grantBox && grantExisting) {
            grantBox.on('change', function () {
                var on = !!grantBox.getValue();
                if (!on) { grantExisting.setValue(false); }
                grantExisting.setDisabled(!on);
            });
        }
        var pvBox = win.down('#previousVersions');
        if (pvBox) {
            pvBox.on('change', function () {
                syncSmbSelfServiceNotes(win, existing, selfServiceGreyed);
            });
        }
        var recycleBox = win.down('#recycle');
        if (recycleBox) {
            recycleBox.on('change', function () {
                syncSmbSelfServiceNotes(win, existing, selfServiceGreyed);
            });
        }
        var tmBox = win.down('#timeMachine');
        if (tmBox) {
            tmBox.on('change', function () {
                // The cap suggestion (smbsvc.3): ticked with an empty field,
                // prefill HALF the storage's available space floored to whole
                // GiB (the share's detail carries it — an edit; a create has
                // no capacity to read and stays empty). An already-filled
                // field is never overwritten.
                if (tmBox.getValue()) {
                    var tmSize = win.down('#timeMachineSize');
                    if (tmSize && (tmSize.getValue() === null || tmSize.getValue() === '')) {
                        var suggested = smbTmSuggestedSize(existing && existing.capacity);
                        if (suggested !== null && suggested > 0) {
                            tmSize.setValue(suggested);
                        }
                    }
                }
                syncSmbSelfServiceNotes(win, existing, selfServiceGreyed);
            });
        }
        // The initial sentences: the greyed reason on both rows, the bucket
        // note for a ticked Previous Versions edit, the #recycle note for a
        // ticked recycle edit, nothing for unticked ones — and the purge
        // combo enabled exactly while its box is ticked.
        syncSmbSelfServiceNotes(win, existing, selfServiceGreyed);
        loadShareIdentity(node, userGroupStore);
    }

    function submitSmbShare(win, node, isEdit, existing, onDone) {
        var form = win.down('#form');
        var basicForm = form && form.getForm();
        if (basicForm && basicForm.isValid && !basicForm.isValid()) {
            return;
        }
        var name = (win.down('#name').getValue() || '').replace(/^\s+|\s+$/g, '');
        var path = (win.down('#path').getValue() || '').replace(/^\s+|\s+$/g, '');
        if (!isEdit && !name) {
            ANAS.alertMsg('Invalid input', t('Enter a share name.'));
            return;
        }
        if (!path || path.charAt(0) !== '/') {
            ANAS.alertMsg('Invalid input', t('Enter an absolute path (starting with /).'));
            return;
        }

        var comment = (win.down('#comment').getValue() || '').replace(/^\s+|\s+$/g, '');
        var validUsers = win.down('#validUsers').getValue() || [];
        var hostsAllow = splitList(win.down('#hostsAllow').getValue());
        var hostsDeny = splitList(win.down('#hostsDeny').getValue());

        var body = {
            path: path,
            comment: comment,
            browseable: !!win.down('#browseable').getValue(),
            readOnly: !!win.down('#readOnly').getValue(),
            guestOk: !!win.down('#guestOk').getValue(),
            validUsers: validUsers,
            hostsAllow: hostsAllow,
            hostsDeny: hostsDeny,
        };

        // Self-service Previous Versions (smbsvc.1) — the §2 three-valued
        // contract: value = set, omitted = keep. The checkbox IS the feature
        // state (no separate clear gesture), so send `{ enabled: … }` ONLY
        // when the operator changed it and an untouched edit stays
        // byte-identical. A greyed box is disabled and cannot change, so it
        // never sends a mutation the daemon would refuse 400.
        var pvBox = win.down('#previousVersions');
        var pvWasOn = !!(isEdit && existing && existing.previousVersions);
        var pvNowOn = pvBox ? !!pvBox.getValue() : pvWasOn;
        if (pvNowOn !== pvWasOn) {
            body.previousVersions = { enabled: pvNowOn };
        }

        // Self-service Recycle bin (smbsvc.2) — the same §2 three-valued
        // contract: a tick sends { purgeDays: … } (`never` = `null` inside),
        // a purge-age change on an already-on share sends the new age, an
        // untick sends `null`, and an untouched edit sends no key at all.
        // The combo is disabled while the box is unticked, so it cannot send
        // an age for a feature that is off.
        var recycleBox = win.down('#recycle');
        var recycleWasOn = !!(isEdit && existing && existing.recycle != null);
        var recycleNowOn = recycleBox ? !!recycleBox.getValue() : recycleWasOn;
        var purgeDays = smbPurgeDaysValue(win);
        if (recycleNowOn !== recycleWasOn) {
            body.recycle = recycleNowOn ? { purgeDays: purgeDays } : null;
        } else if (recycleNowOn && purgeDays !== existing.recycle.purgeDays) {
            body.recycle = { purgeDays: purgeDays };
        }

        // Self-service Time Machine target (smbsvc.3, BETA) — the same §2
        // three-valued contract: a tick sends { maxSize: bytes } (the cap is
        // REQUIRED), a cap change on an already-on share sends the new cap,
        // an untick sends `null`, and an untouched edit sends no key at all.
        // A ticked box with an empty or non-positive cap is refused HERE,
        // before anything is sent.
        var tmBox = win.down('#timeMachine');
        var tmWasOn = !!(isEdit && existing && existing.timeMachine != null);
        var tmNowOn = tmBox ? !!tmBox.getValue() : tmWasOn;
        if (tmNowOn) {
            var tmSizeField = win.down('#timeMachineSize');
            var tmUnit = win.down('#timeMachineUnit');
            var tmVal = tmSizeField ? tmSizeField.getValue() : null;
            var tmMult = { M: MIB, G: GIB, T: TIB }[(tmUnit && tmUnit.getValue()) || 'G'] || GIB;
            var tmBytes = (typeof tmVal === 'number' && isFinite(tmVal) && tmVal > 0)
                ? Math.floor(tmVal) * tmMult
                : null;
            if (tmBytes === null) {
                ANAS.alertMsg('Invalid input', t('Enter a size cap for the Time Machine target.'));
                return;
            }
            if (tmNowOn !== tmWasOn || tmBytes !== existing.timeMachine.maxSize) {
                body.timeMachine = { maxSize: tmBytes };
            }
        } else if (tmNowOn !== tmWasOn) {
            body.timeMachine = null;
        }

        // access.1: the share-path grant. A create sends it while the box is
        // ticked (the default); an edit sends it only when something the grant
        // answers to changed, or "apply to existing files" asks for it — an
        // untouched edit stays byte-identical.
        var grantBox = win.down('#grantAccess');
        var grantOn = grantBox ? !!grantBox.getValue() : false;
        var grantExistingBox = win.down('#grantExisting');
        var grantExisting = grantOn && grantExistingBox ? !!grantExistingBox.getValue() : false;
        if (grantOn && (!isEdit || grantExisting || grantRelevantEdit(existing, body))) {
            body.grantAccess = grantExisting ? { applyToExisting: true } : {};
        }

        var method;
        var url;
        var label;
        if (isEdit) {
            method = 'put';
            url = '/shares/smb/' + encodeURIComponent(existing.name);
            label = existing.name;
        } else {
            body.name = name;
            method = 'post';
            url = '/shares/smb';
            label = name;
        }

        // Rewriting the files already under the path is the user's explicit
        // choice — ticked AND confirmed. The daemon owns the confirm (ruling
        // 2026-10-11): a grant with applyToExisting answers 409 +
        // X-Anas-Confirm-Code with the same headline and warnings the
        // Permissions dialog shows, and the standard flow resends with the
        // code on OK. Without the flag the daemon never asks, so this is the
        // plain submit.
        var grantRecursive = !!(body.grantAccess && body.grantAccess.applyToExisting);
        function send() {
            (grantRecursive ? ANAS.confirmAndRun : ANAS.runJob)({
                node: node,
                method: method,
                path: url,
                body: body,
                view: win,
                confirmTitle: t('Apply to existing files'),
                confirmHeadline: true,
                failTitle: isEdit ? 'Update failed' : 'Create failed',
                successMsg: (isEdit ? t('SMB share updated') : t('SMB share created')) + ': ' + label,
                onComplete: function (job) {
                    if (!win.destroyed && !win.destroying) {
                        win.close();
                    }
                    reportGrant(job);
                    if (onDone) {
                        onDone();
                    }
                },
                // Timeliness (smbsvc.1): the grid reflects the share's real state
                // even when the job fails — the daemon's refusal sentence itself
                // rides the failure alert above. The dialog stays open for a retry.
                onFailed: function () {
                    if (onDone) {
                        onDone();
                    }
                },
            });
        }

        send();
    }

    // ---- NFS export create / edit -----------------------------------------

    // Seeded into NEW client rows as a real, editable value (a sane read-write
    // export), NOT as ghost text: clearing the cell exports the client with NO
    // option list, and the kernel then applies ITS defaults — which are
    // read-only. See NFS_BLANK_OPTS_HINT.
    var DEFAULT_NFS_OPTS = 'rw,sync,no_subtree_check,root_squash';
    // What a BLANK options cell actually does (exports(5) defaults).
    var NFS_BLANK_OPTS_HINT = 'blank = NFS defaults (ro, sync, root_squash)';

    function clientRowsFromExport(exp) {
        var rows = [];
        var clients = (exp && exp.clients) || [];
        for (var i = 0; i < clients.length; i++) {
            rows.push({
                spec: clients[i].spec || '',
                options: (clients[i].options || []).join(','),
            });
        }
        if (!rows.length) {
            rows.push({ spec: '', options: DEFAULT_NFS_OPTS });
        }
        return rows;
    }

    function openNfsExportWindow(node, existing, preset, onDone) {
        var isEdit = !!existing;
        preset = preset || {};

        var clientStore = Ext.create('Ext.data.Store', {
            fields: ['spec', 'options'],
            data: isEdit
                ? clientRowsFromExport(existing)
                : [{ spec: '', options: DEFAULT_NFS_OPTS }],
        });

        var win;
        try {
            win = Ext.create('Ext.window.Window', {
                cls: 'anas-win-nfs-export',
                title: isEdit
                    ? t('Edit NFS Export') + ': ' + enc(existing.path)
                    : t('Add NFS Export'),
                modal: true,
                width: 620,
                height: 440,
                resizable: true,
                layout: { type: 'vbox', align: 'stretch' },
                items: [
                    {
                        xtype: 'form',
                        itemId: 'form',
                        border: false,
                        bodyPadding: 12,
                        items: [{
                            xtype: 'textfield',
                            itemId: 'path',
                            cls: 'anas-fld-nfs-path',
                            fieldLabel: t('Export path'),
                            labelWidth: 120,
                            anchor: '100%',
                            emptyText: '/tank/media',
                            allowBlank: false,
                            readOnly: isEdit,
                            value: isEdit ? existing.path : (preset.path || ''),
                        }],
                    },
                    {
                        xtype: 'grid',
                        itemId: 'clients',
                        cls: 'anas-grid-nfs-clients',
                        flex: 1,
                        border: true,
                        margin: '0 12 12 12',
                        store: clientStore,
                        selModel: { mode: 'SINGLE' },
                        plugins: [{ ptype: 'cellediting', clicksToEdit: 1 }],
                        emptyText: t('Add at least one client'),
                        columns: [
                            {
                                text: t('Client (host / subnet / *)'),
                                dataIndex: 'spec',
                                flex: 1,
                                renderer: Ext.String.htmlEncode,
                                editor: {
                                    xtype: 'textfield',
                                    cls: 'anas-fld-client-spec',
                                    allowBlank: false,
                                    emptyText: '10.0.0.0/24',
                                },
                            },
                            {
                                text: t('Options'),
                                dataIndex: 'options',
                                flex: 1,
                                // A blank cell is legal (empty option list) —
                                // say what it will actually do rather than show
                                // options we are not going to write.
                                renderer: function (v) {
                                    if (v) {
                                        return Ext.String.htmlEncode(v);
                                    }
                                    return '<span style="color:var(--anas-muted,gray);">'
                                        + Ext.String.htmlEncode(t(NFS_BLANK_OPTS_HINT)) + '</span>';
                                },
                                editor: {
                                    xtype: 'textfield',
                                    cls: 'anas-fld-client-options',
                                    // Ghost text states what LEAVING IT BLANK
                                    // does — it is not a value we would write.
                                    emptyText: t(NFS_BLANK_OPTS_HINT),
                                },
                            },
                        ],
                        tbar: ANAS.tbar([
                            {
                                text: t('Add Client'),
                                cls: 'anas-btn-nfs-client-add',
                                iconCls: 'fa fa-plus',
                                handler: function () {
                                    clientStore.add({ spec: '', options: DEFAULT_NFS_OPTS });
                                },
                            },
                            {
                                text: t('Remove Client'),
                                cls: 'anas-btn-nfs-client-remove',
                                iconCls: 'fa fa-minus',
                                handler: function () {
                                    var g = win.down('#clients');
                                    var sel = g ? g.getSelection() : [];
                                    if (sel && sel.length) {
                                        clientStore.remove(sel[0]);
                                    }
                                },
                            },
                        ]),
                    },
                ],
                buttons: [
                    {
                        text: t('Cancel'),
                        handler: function () {
                            win.close();
                        },
                    },
                    {
                        text: isEdit ? t('Save') : t('Create'),
                        cls: 'anas-btn-nfs-export-submit',
                        handler: function () {
                            try {
                                submitNfsExport(win, node, isEdit, existing, onDone);
                            } catch (e) {
                                ANAS.warn('nfs export submit failed: ' + ANAS.errText(e));
                            }
                        },
                    },
                ],
            });
        } catch (e) {
            ANAS.warn('nfs export window failed: ' + ANAS.errText(e));
            return;
        }
        win.show();
    }

    function submitNfsExport(win, node, isEdit, existing, onDone) {
        var path = (win.down('#path').getValue() || '').replace(/^\s+|\s+$/g, '');
        if (!path || path.charAt(0) !== '/') {
            ANAS.alertMsg('Invalid input', t('Enter an absolute export path (starting with /).'));
            return;
        }
        var grid = win.down('#clients');
        var store = grid && grid.getStore();
        var clients = [];
        if (store) {
            store.each(function (r) {
                var spec = ('' + (r.get('spec') || '')).replace(/^\s+|\s+$/g, '');
                if (!spec) {
                    return;
                }
                clients.push({ spec: spec, options: splitList(r.get('options')) });
            });
        }
        if (!clients.length) {
            ANAS.alertMsg('Invalid input', t('At least one client (host/subnet) is required.'));
            return;
        }

        var method;
        var url;
        var body;
        if (isEdit) {
            method = 'put';
            url = '/shares/nfs/' + encodeURIComponent(existing.path);
            body = { clients: clients };
        } else {
            method = 'post';
            url = '/shares/nfs';
            body = { path: path, clients: clients };
        }

        ANAS.runJob({
            node: node,
            method: method,
            path: url,
            body: body,
            view: win,
            failTitle: isEdit ? 'Update failed' : 'Create failed',
            successMsg: (isEdit ? t('NFS export updated') : t('NFS export created')) + ': ' + path,
            onComplete: function () {
                if (!win.destroyed && !win.destroying) {
                    win.close();
                }
                if (onDone) {
                    onDone();
                }
            },
        });
    }

    // ---- SMB global settings (DESIGN 5c network binding) -------------------

    function openSmbSettings(node) {
        if (typeof ANAS.editWindow !== 'function') {
            ANAS.warn('ANAS.editWindow unavailable — cannot edit SMB settings');
            return;
        }
        ANAS.editWindow({
            cls: 'anas-win-smb-settings',
            title: t('SMB Settings'),
            submitText: 'Save',
            submitCls: 'anas-btn-smb-settings-submit',
            width: 540,
            items: [
                {
                    xtype: 'textfield',
                    name: 'workgroup',
                    cls: 'anas-fld-workgroup',
                    fieldLabel: t('Workgroup'),
                    emptyText: 'WORKGROUP',
                },
                {
                    xtype: 'textfield',
                    name: 'serverString',
                    cls: 'anas-fld-server-string',
                    fieldLabel: t('Server string'),
                    emptyText: '%h server (Samba)',
                },
                {
                    xtype: 'tagfield',
                    name: 'interfaces',
                    itemId: 'interfaces',
                    cls: 'anas-fld-interfaces',
                    fieldLabel: t('Interfaces'),
                    // Options are populated from the node's real NICs/addresses
                    // in load() below; free entry (createNewOnEnter/Blur) still
                    // allows arbitrary interface names or subnets.
                    store: Ext.create('Ext.data.Store', { fields: ['name'], data: [] }),
                    displayField: 'name',
                    listConfig: encodedListConfig('name'),
                    labelTpl: encodedLabelTpl('name'),
                    valueField: 'name',
                    queryMode: 'local',
                    forceSelection: false,
                    createNewOnEnter: true,
                    createNewOnBlur: true,
                    emptyText: t('(all interfaces) — e.g. lo, eth1, 10.0.0.0/24'),
                },
                {
                    xtype: 'checkboxfield',
                    name: 'bindInterfacesOnly',
                    cls: 'anas-fld-bind-interfaces-only',
                    fieldLabel: t('Bind interfaces only'),
                    boxLabel: t('Restrict smbd to the interfaces listed above'),
                },
            ],

            load: function (form, done) {
                if (!form) {
                    done(t('Form unavailable'));
                    return;
                }
                // Populate the interfaces pick list from the node's real NICs
                // and addresses (parallel, best-effort; a set value survives a
                // late store load since the tagfield keeps its own value store).
                loadNodeNet(node, function (info) {
                    var fld = form.findField('interfaces');
                    if (fld && !fld.destroyed && fld.getStore) {
                        try {
                            fld.getStore().loadData(info.pick || []);
                        } catch (e) {
                            // non-fatal — free entry still works
                        }
                    }
                });
                ANAS.api.get(node, '/shares/smb/global').then(function (res) {
                    var g = (res && res.data) || {};
                    form.setValues({
                        workgroup: g.workgroup || '',
                        serverString: g.serverString || '',
                        interfaces: g.interfaces || [],
                        bindInterfacesOnly: !!g.bindInterfacesOnly,
                    });
                    done();
                }, function (err) {
                    done(t('Failed to load SMB settings') + ': ' + ANAS.errText(err));
                });
            },

            submit: function (form, win) {
                var body = {
                    workgroup: '' + (form.findField('workgroup').getValue() || ''),
                    serverString: '' + (form.findField('serverString').getValue() || ''),
                    interfaces: form.findField('interfaces').getValue() || [],
                    bindInterfacesOnly: !!form.findField('bindInterfacesOnly').getValue(),
                };
                // Changing the interface binding while clients are connected is
                // confirmation-gated by the daemon (409 + warnings); cosmetic
                // edits apply straight through. confirmAndRun surfaces the
                // warnings and resends with the confirm code on approval.
                ANAS.confirmAndRun({
                    node: node,
                    method: 'put',
                    path: '/shares/smb/global',
                    body: body,
                    view: win,
                    failTitle: 'Update failed',
                    successMsg: t('SMB settings updated'),
                    confirmTitle: 'Disconnect clients?',
                    confirmIntro: t('This SMB interface change reloads smbd and may disconnect active clients:'),
                    onComplete: function () {
                        win.close();
                    },
                });
            },
        });
    }

    // ---- Remove (confirmation-gated) --------------------------------------
    //
    // Deletes are dangerous: the daemon returns 409 + X-Anas-Confirm-Code +
    // warnings (SMB warns on active connections; NFS warns it's a live export).
    // Mirror the datasets destroy flow: an unconfirmed DELETE surfaces the
    // warnings in a dialog; on confirm we resend with the code. The confirm code
    // is NOT bound to any modifier.

    function sharePath(proto, id) {
        if (proto === 'smb') {
            return '/shares/smb/' + encodeURIComponent(id);
        }
        return '/shares/nfs/' + encodeURIComponent(id);
    }

    // access.1: the shared Permissions dialog (14-permissions.js) on a share's
    // path. The daemon resolves the share from its config and the path onto
    // its home, and the GET's `backing` tells the dialog which filesystem
    // differences to state.
    function openSharePermissions(node, grid, rec) {
        if (!rec) {
            return;
        }
        if (!ANAS.permissions || typeof ANAS.permissions.open !== 'function') {
            ANAS.warn('the shared Permissions dialog is not loaded');
            return;
        }
        var proto = rec.get('protocol');
        var id = rec.get('name');
        var path = rec.get('path') || '';
        var reload = function () {
            loadShares(grid, node);
        };
        ANAS.permissions.open({
            node: node,
            accessPath: sharePath(proto, id) + '/access',
            title: proto === 'smb' ? id + ' (' + path + ')' : path,
            onDone: reload,
            onFailed: reload,
        });
    }

    function openRemove(node, grid, rec) {
        if (!rec) {
            return;
        }
        var proto = rec.get('protocol');
        var raw = rec.get('raw') || {};
        var id = proto === 'smb' ? raw.name : raw.path;
        var label = rec.get('name');
        var heading = proto === 'smb'
            ? t('Remove SMB share') + ' "' + label + '"?'
            : t('Remove NFS export') + ' "' + label + '"?';
        // confirmAndRun fires the unconfirmed DELETE, then on the 409 challenge
        // shows the warnings in a confirm window (no extra widgets here). A hard
        // error surfaces via failTitle.
        ANAS.confirmAndRun({
            node: node,
            method: 'del',
            path: sharePath(proto, id),
            view: grid,
            failTitle: 'Remove failed',
            successMsg: t('Removed') + ' ' + label,
            maxMs: 30000,
            onComplete: function () { loadShares(grid, node); },
            // The same timeliness rule as the save dialog (smbsvc.1): the
            // grid reflects reality even when the removal fails.
            onFailed: function () { loadShares(grid, node); },
            confirmWindow: true,
            confirmTitle: proto === 'smb' ? 'Remove SMB share' : 'Remove NFS export',
            confirmWidth: 480,
            confirmIntro: '<b>' + enc(heading) + '</b>',
            confirmButtonText: 'Remove',
            confirmCls: 'anas-win-share-remove',
            confirmButtonCls: 'anas-btn-share-remove-confirm',
        });
    }

    // ---- Edit dispatch -----------------------------------------------------

    function openEdit(node, grid, rec) {
        if (!rec) {
            return;
        }
        var reload = function () {
            loadShares(grid, node);
        };
        if (rec.get('protocol') === 'smb') {
            // The edit dialog opens on the share's DETAIL (smbsvc.3): the
            // detail carries `capacity` — the storage's free space the Time
            // Machine cap suggestion prefills from — which the list rows do
            // not. Fail-open: a failed detail read opens the dialog on the
            // row (the tick then starts with an empty cap field).
            var raw = rec.get('raw');
            var detailCall = raw && raw.name && ANAS.api.get
                ? ANAS.api.get(node, '/shares/smb/' + encodeURIComponent(raw.name))
                : Promise.reject(new Error('no share name'));
            detailCall.then(function (res) {
                openSmbShareWindow(node, (res && res.data) || raw, null, reload);
            }, function () {
                openSmbShareWindow(node, raw, null, reload);
            });
        } else {
            openNfsExportWindow(node, rec.get('raw'), null, reload);
        }
    }

    // ---- Details: "how to connect" from a client --------------------------
    //
    // A read-only window that turns a share into copy-pasteable client connect
    // strings (Windows/macOS/Linux for SMB; mount + fstab for NFS), keyed off
    // the node's real addresses (from PVE). Distinct from the Active column:
    // that counts who IS connected; this tells a user how to connect.

    // Client mount-point basename: the SMB share name, or the last path segment
    // of an NFS export.
    function mountName(proto, id, path) {
        if (proto === 'smb') {
            return id || 'share';
        }
        var parts = ('' + (path || id || '')).split('/');
        for (var i = parts.length - 1; i >= 0; i--) {
            if (parts[i]) {
                return parts[i];
            }
        }
        return 'share';
    }

    // Connect strings for one server address. Returns [{ label, text }].
    function connectStrings(proto, addr, name, path) {
        if (proto === 'smb') {
            return [
                { label: t('Windows'), text: '\\\\' + addr + '\\' + name },
                { label: t('macOS (Finder)'), text: 'smb://' + addr + '/' + name },
                { label: t('Linux'), text: 'sudo mount -t cifs //' + addr + '/' + name + ' /mnt/' + name + ' -o username=YOU' },
            ];
        }
        return [
            { label: t('Linux'), text: 'sudo mount -t nfs ' + addr + ':' + path + ' /mnt/' + name },
            { label: t('/etc/fstab'), text: addr + ':' + path + '  /mnt/' + name + '  nfs  defaults  0 0' },
        ];
    }

    function detailsSummaryHtml(proto, rec) {
        var raw = rec.get('raw') || {};
        var lines = [];
        if (proto === 'smb') {
            lines.push('<b>' + t('SMB share') + ':</b> ' + enc(raw.name));
            lines.push('<b>' + t('Path') + ':</b> ' + enc(raw.path));
            lines.push('<b>' + t('Access') + ':</b> ' + enc(raw.readOnly ? t('read-only') : t('read-write'))
                + (raw.guestOk ? ' · ' + enc(t('guest allowed')) : ''));
            var vu = raw.validUsers || [];
            lines.push('<b>' + t('Valid users') + ':</b> ' + enc(vu.length ? vu.join(', ') : t('any authenticated user')));
            var ha = raw.hostsAllow || [];
            if (ha.length) {
                lines.push('<b>' + t('Hosts allow') + ':</b> ' + enc(ha.join(', ')));
            }
            // Self-service state (smbsvc.1): which snapshot schedule bucket
            // the share exposes — the daemon's pick, parsed back from the
            // stanza — or off.
            var pv = raw.previousVersions;
            lines.push('<b>' + t('Previous Versions') + ':</b> '
                + (pv && pv.bucket
                    ? t('on') + ' — ' + enc(pv.bucket) + ' ' + t('schedule')
                    : t('off')));
            // Recycle bin (smbsvc.2): the effective purge age, parsed back
            // from the stanza + its marker — or off.
            var rc = raw.recycle;
            lines.push('<b>' + t('Recycle bin') + ':</b> '
                + (rc
                    ? t('on') + ' — ' + (rc.purgeDays == null
                        ? t('never purged')
                        : t('purge after') + ' ' + rc.purgeDays + ' ' + t('days'))
                    : t('off')));
            // Time Machine target (smbsvc.3, BETA): the effective cap, parsed
            // back from the stanza's fruit keys — or off. Beta is in the
            // label, matching the dialog row.
            var tm = raw.timeMachine;
            lines.push('<b>' + t('Time Machine target (beta)') + ':</b> '
                + (tm
                    ? t('on') + ' — ' + t('cap') + ' ' + smbTmCapText(tm.maxSize)
                    : t('off')));
        } else {
            lines.push('<b>' + t('NFS export') + ':</b> ' + enc(raw.path));
            var clients = raw.clients || [];
            var specs = [];
            for (var i = 0; i < clients.length; i++) {
                var c = clients[i] || {};
                specs.push(enc(c.spec) + (c.options && c.options.length ? '(' + enc(c.options.join(',')) + ')' : ''));
            }
            lines.push('<b>' + t('Allowed clients') + ':</b> ' + (specs.length ? specs.join('<br>') : enc(t('none'))));
        }
        return '<div style="line-height:1.6em;">' + lines.join('<br>') + '</div>';
    }

    function openShareDetails(node, rec) {
        if (!rec) {
            return;
        }
        var proto = rec.get('protocol');
        var raw = rec.get('raw') || {};
        var id = proto === 'smb' ? raw.name : raw.path;
        var path = raw.path;
        var name = mountName(proto, id, path);

        var addrStore = Ext.create('Ext.data.Store', { fields: ['name'], data: [] });
        // Strict pick-list: the addresses come from PVE (the node's real,
        // known-good addresses). This is a read-only display helper, so free
        // entry would only invite typos that yield a broken connect string —
        // pick from the authoritative set, don't hand-type.
        var addrCombo = Ext.create('Ext.form.field.ComboBox', {
            fieldLabel: t('Server address'),
            cls: 'anas-fld-details-addr',
            labelWidth: 110,
            width: 360,
            store: addrStore,
            displayField: 'name',
            listConfig: encodedListConfig('name'),
            valueField: 'name',
            queryMode: 'local',
            forceSelection: true,
            editable: false,
            emptyText: t('Select an address…'),
        });

        var tmpl = connectStrings(proto, '', name, path);
        var rowItems = [];
        var r;
        for (r = 0; r < tmpl.length; r++) {
            rowItems.push({
                xtype: 'fieldcontainer',
                fieldLabel: tmpl[r].label,
                labelWidth: 110,
                layout: 'hbox',
                items: [
                    {
                        xtype: 'textfield',
                        itemId: 'cs' + r,
                        cls: 'anas-fld-connect anas-fld-connect-' + r,
                        readOnly: true,
                        selectOnFocus: true,
                        flex: 1,
                    },
                    {
                        xtype: 'button',
                        text: t('Copy'),
                        cls: 'anas-btn-copy',
                        margin: '0 0 0 6',
                        handler: function (b) {
                            var f = b.up('fieldcontainer').down('textfield');
                            if (f) {
                                copyText(f.getValue());
                            }
                        },
                    },
                ],
            });
        }

        var items = [
            { xtype: 'component', html: detailsSummaryHtml(proto, rec), margin: '0 0 10 0' },
            addrCombo,
            {
                xtype: 'component',
                margin: '2 0 6 0',
                html: '<div style="color:#888;font-size:0.9em;">'
                    + enc(t('Reachable on the addresses below; pick the one clients should use.')) + '</div>',
            },
        ].concat(rowItems);

        // SMB: a live-connections block, filled from the detail endpoint.
        var connsCmp = null;
        if (proto === 'smb') {
            connsCmp = Ext.create('Ext.Component', {
                cls: 'anas-details-connections',
                margin: '10 0 0 0',
                html: '',
            });
            items.push(connsCmp);
        }

        var win = Ext.create('Ext.window.Window', {
            cls: 'anas-win-share-details',
            title: t('Connect to') + ' ' + enc(proto === 'smb' ? (raw.name || '') : (raw.path || '')),
            modal: true,
            width: 640,
            resizable: true,
            layout: 'anchor',
            bodyPadding: 12,
            autoScroll: true,
            defaults: { anchor: '100%', labelWidth: 110 },
            items: items,
            buttons: [
                {
                    text: t('Close'),
                    handler: function () {
                        win.close();
                    },
                },
            ],
        });

        function refresh(addr) {
            addr = addr || browserHost();
            var cs = connectStrings(proto, addr, name, path);
            for (var j = 0; j < cs.length; j++) {
                var f = win.down('#cs' + j);
                if (f) {
                    f.setValue(cs[j].text);
                }
            }
        }

        addrCombo.on('change', function (c, v) {
            refresh(v);
        });

        win.show();
        refresh(browserHost());

        // Populate real addresses from PVE, then re-render strings on the first.
        loadNodeNet(node, function (info) {
            if (win.destroyed) {
                return;
            }
            var addrs = (info && info.addresses) || [browserHost()];
            var data = [];
            for (var k = 0; k < addrs.length; k++) {
                data.push({ name: addrs[k] });
            }
            try {
                addrStore.loadData(data);
            } catch (e) {
                // non-fatal
            }
            addrCombo.setValue(addrs[0]);
            refresh(addrs[0]);
        });

        // SMB: fetch live connections for this share (who is connected now).
        if (proto === 'smb' && connsCmp) {
            ANAS.api.get(node, '/shares/smb/' + encodeURIComponent(raw.name)).then(function (res) {
                if (win.destroyed) {
                    return;
                }
                var conns = (res && res.data && res.data.connections) || [];
                var html;
                if (res && res.data && res.data.connectionsUnknown) {
                    // cr3 (SHARES-L8): an empty list the daemon could not read
                    // is not "no connections".
                    html = '<div class="anas-details-connections-unknown" style="color:#b06a12;">'
                        + enc(t('Active connections could not be read (smbstatus did not answer).')) + '</div>';
                } else if (!conns.length) {
                    html = '<div style="color:#888;">' + enc(t('No active connections.')) + '</div>';
                } else {
                    var rowsHtml = [];
                    for (var i = 0; i < conns.length; i++) {
                        rowsHtml.push(enc(conns[i].user) + ' @ ' + enc(conns[i].machine));
                    }
                    html = '<b>' + enc(t('Active connections')) + ' (' + conns.length + '):</b><br>'
                        + '<div style="line-height:1.5em;">' + rowsHtml.join('<br>') + '</div>';
                }
                connsCmp.setHtml(html);
            }, function () {
                // Detail fetch failed: say so — never an empty block that
                // reads as "nobody connected" (cr3).
                if (!win.destroyed) {
                    connsCmp.setHtml('<div class="anas-details-connections-unknown" style="color:#b06a12;">'
                        + enc(t('Active connections could not be read.')) + '</div>');
                }
            });
        }
    }

    // ---- View --------------------------------------------------------------

    function sharesView(node) {
        var store = Ext.create('Ext.data.Store', {
            fields: [
                'protocol', 'name', 'path',
                { name: 'pathExists', type: 'auto' },
                { name: 'pathState', type: 'auto' },
                { name: 'pathDetail', type: 'auto' },
                { name: 'activeConnections', type: 'auto' },
                { name: 'raw', type: 'auto' },
            ],
            data: [],
            sorters: [
                { property: 'protocol', direction: 'ASC' },
                { property: 'name', direction: 'ASC' },
            ],
        });

        return {
            xtype: 'panel',
            cls: 'anas-view anas-view-shares',
            title: t('Shares'),
            layout: 'fit',
            border: false,
            items: [{
                xtype: 'gridpanel',
                itemId: 'sharesGrid',
                cls: 'anas-grid-shares',
                border: false,
                store: store,
                selModel: { mode: 'SINGLE' },
                emptyText: t('No shares defined'),
                // own.5: shown by loadShares when the main smb.conf loads other
                // configuration (the mounts-table notice's pattern).
                dockedItems: [{
                    xtype: 'component',
                    dock: 'top',
                    itemId: 'smbOtherConfigNotice',
                    cls: 'anas-shares-other-config-notice',
                    hidden: true,
                    padding: '6 10',
                    html: '',
                }],
                columns: [
                    {
                        text: t('Protocol'),
                        dataIndex: 'protocol',
                        width: 90,
                        renderer: renderProtocol,
                    },
                    {
                        text: t('Name'),
                        dataIndex: 'name',
                        width: 180,
                        renderer: renderShareName,
                    },
                    {
                        text: t('Path'),
                        dataIndex: 'path',
                        flex: 1,
                        renderer: renderPath,
                    },
                    {
                        text: t('Attributes'),
                        dataIndex: 'raw',
                        flex: 1,
                        renderer: renderAttrs,
                    },
                    {
                        text: t('Active'),
                        dataIndex: 'activeConnections',
                        width: 80,
                        align: 'center',
                        renderer: renderActive,
                    },
                ],
                tbar: ANAS.tbar([
                    {
                        text: t('Reload'),
                        cls: 'anas-btn-refresh',
                        iconCls: 'fa fa-refresh',
                        handler: function (btn) {
                            loadShares(btn.up('grid'), node);
                        },
                    },
                    {
                        text: t('SMB Share'),
                        cls: 'anas-btn-smb-add',
                        iconCls: 'fa fa-plus',
                        handler: function (btn) {
                            var grid = btn.up('grid');
                            openSmbShareWindow(node, null, null, function () {
                                loadShares(grid, node);
                            });
                        },
                    },
                    {
                        text: t('NFS Export'),
                        cls: 'anas-btn-nfs-add',
                        iconCls: 'fa fa-plus',
                        handler: function (btn) {
                            var grid = btn.up('grid');
                            openNfsExportWindow(node, null, null, function () {
                                loadShares(grid, node);
                            });
                        },
                    },
                    {
                        text: t('SMB Settings'),
                        cls: 'anas-btn-smb-settings',
                        iconCls: 'fa fa-cog',
                        handler: function () {
                            openSmbSettings(node);
                        },
                    },
                    '-',
                    {
                        text: t('Details'),
                        itemId: 'shareDetails',
                        cls: 'anas-btn-share-details',
                        iconCls: 'fa fa-info-circle',
                        disabled: true,
                        handler: function (btn) {
                            var grid = btn.up('grid');
                            openShareDetails(node, selectedShare(grid));
                        },
                    },
                    {
                        text: t('Edit'),
                        itemId: 'shareEdit',
                        cls: 'anas-btn-share-edit',
                        iconCls: 'fa fa-pencil',
                        disabled: true,
                        handler: function (btn) {
                            var grid = btn.up('grid');
                            openEdit(node, grid, selectedShare(grid));
                        },
                    },
                    {
                        // access.1: the shared Permissions dialog on the
                        // share's path (SMB and NFS alike — an export has no
                        // principal list, so this is its only grant door).
                        text: t('Permissions'),
                        itemId: 'sharePerms',
                        cls: 'anas-btn-share-perms',
                        iconCls: 'fa fa-lock',
                        disabled: true,
                        handler: function (btn) {
                            var grid = btn.up('grid');
                            openSharePermissions(node, grid, selectedShare(grid));
                        },
                    },
                    {
                        text: t('Remove'),
                        itemId: 'shareRemove',
                        cls: 'anas-btn-share-remove',
                        iconCls: 'fa fa-trash',
                        disabled: true,
                        handler: function (btn) {
                            var grid = btn.up('grid');
                            openRemove(node, grid, selectedShare(grid));
                        },
                    },
                ]),
                listeners: {
                    afterrender: function (grid) {
                        loadShares(grid, node);
                    },
                    selectionchange: function () {
                        updateShareButtons(this);
                    },
                    itemdblclick: function (grid, rec) {
                        if (isUnmanaged(rec)) {
                            return;
                        }
                        openEdit(node, grid, rec);
                    },
                },
            }],
        };
    }

    // ---- Exports for the contextual "Share…" action (60-datasets.js) -------
    //
    // 60 loads before this file; its handler resolves ANAS.shares lazily at
    // click time, so these entry points exist by the time a user acts.

    ANAS.shares = ANAS.shares || {};
    ANAS.shares.reload = loadShares;
    ANAS.shares.smbOtherConfigNotice = smbOtherConfigNotice;
    ANAS.shares.openSmbCreate = function (node, preset, onDone) {
        openSmbShareWindow(node, null, preset || {}, onDone);
    };
    ANAS.shares.openNfsCreate = function (node, preset, onDone) {
        openNfsExportWindow(node, null, preset || {}, onDone);
    };

    // ---- View registration -------------------------------------------------

    ANAS.views['shares'] = {
        itemId: 'anas-shares',
        text: t('Shares'),
        iconCls: 'fa fa-share-alt',
        factory: function (node) {
            try {
                return sharesView(node);
            } catch (e) {
                ANAS.warn('shares view failed: ' + ANAS.errText(e));
                return ANAS.errorPanel(ANAS.errText(e));
            }
        },
    };
})();
