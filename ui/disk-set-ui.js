// disk-set-ui.js — a set of disks for the first drive, on the Spectrum page
//
// A ZIP with more than one disk image of the machine's format, or several
// disks chosen or dropped at once, make a set for drive A (Microdrive 1):
// the first in the set's order is booted, and ◀ Disk / Disk ▶ under the
// screen put the set's other disks into that drive as a hand would, the
// machine running on.
//
// The order is the names' only (core/disk-set.js): a TOSEC place, "(Disk 2 of
// 3)" / "(Side B)", first, the rest by name. No looking into the disks.
//
// A disk that was written to is kept as it is when it leaves the drive (its
// bytes read back from the controller), so a game's save to disk 2 is still
// there when disk 2 comes round again.

import { orderDisks, diskLabel } from '../core/disk-set.js';

const extOf = (name) => {
    const m = /\.([a-z0-9#$]+)$/i.exec(name || '');
    return m ? m[1].toLowerCase() : '';
};

// The controller a load result went to (as the media catalogue names them)
export function diskController(result) {
    return result.isDSK ? 'fdc'
        : result.diskType === 'mdr' ? 'if1'
        : result.diskType === 'mgt' ? 'plusd'
        : result.diskType === 'opd' ? 'opus'
        : result.diskType === 'd80' ? 'didaktik'
        : result.diskType === 'fdd3' ? 'fdd3'
        : result.diskType === 'kdi' ? 'kdi'
        : result.diskType === 'oliger' ? 'oliger'
        : result.diskType === 'larken' ? 'larken'
        : result.diskType === 'aerco' ? 'aerco'
        : 'beta';
}

// What is in the first drive of `ctrl` now, if it was written to since it
// went in: { data, ext } (ext: the format the bytes are in), else null.
export function writtenDisk(sp, ctrl, name) {
    const dskOf = (d) => (d && d.modified && d.toBuffer ? { data: new Uint8Array(d.toBuffer()), ext: 'dsk' } : null);
    const rawOf = (drv, allowed, fallback) => (drv && drv.modified && drv.diskData
        ? { data: new Uint8Array(drv.diskData), ext: allowed.includes(extOf(name)) ? extOf(name) : fallback }
        : null);
    switch (ctrl) {
        // the Beta Disk keeps a TRD whatever it was loaded from (SCL, UDI)
        case 'beta': return rawOf(sp.betaDisk && sp.betaDisk.drives[0], ['trd'], 'trd');
        case 'fdc': return dskOf(sp.fdc && sp.fdc.drives[0] && sp.fdc.drives[0].disk);
        case 'fdd3': return dskOf(sp.fdd3000 && sp.fdd3000.fdc.drives[0].dsk);
        case 'kdi': return dskOf(sp.kempdisc && sp.kempdisc.fdc.drives[0].dsk);
        case 'plusd': return rawOf(sp.plusD && sp.plusD.drives[0], ['mgt', 'img'], 'mgt');
        case 'opus': return rawOf(sp.opus && sp.opus.drives[0], ['opd', 'opu'], 'opd');
        case 'didaktik': return rawOf(sp.didaktik && sp.didaktik.drives[0], ['d80', 'd40'], 'd80');
        case 'oliger': {
            const { disk } = sp.oliger.fdc.drives[0];
            return disk && disk.modified ? { data: new Uint8Array(sp.loadedOligerDisks[0].data), ext: 'img' } : null;
        }
        case 'larken': {
            const { disk } = sp.larken.fdc.drives[0];
            return disk && disk.modified ? { data: new Uint8Array(sp.loadedLarkenDisks[0].data), ext: 'img' } : null;
        }
        case 'aerco': {
            const { disk } = sp.aerco.fdc.drives[0];
            return disk && disk.modified ? { data: new Uint8Array(sp.loadedAercoDisks[0].data), ext: 'img' } : null;
        }
        case 'if1': {
            const drv = sp.microdrive && sp.microdrive.drives && sp.microdrive.drives[0];
            return drv && drv.modified ? { data: new Uint8Array(sp.microdrive.getCartridgeData(0)), ext: 'mdr' } : null;
        }
    }
    return null;
}

// A File-like for spectrum.loadFile
const fileLike = (name, data) => ({
    name,
    arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.length),
});

/**
 * The set itself. getSpectrum: the machine; onChange(set): to redraw.
 *   make(files, first)  files: [{ name, data }] -> the item to boot (first's, else
 *                the first in order), or null (fewer than two)
 *   swap(k)      -> the load result of the set's k-th disk, put into drive 0
 *   noteInserted(drive, name)  something else went into drive 0: the set is over
 */
export function createDiskSet({ getSpectrum, onChange = () => {} }) {
    let set = null;          // { items: [{ name, loadName, data }], i, ctrl }

    const api = {
        get active() { return !!set; },
        get index() { return set ? set.i : -1; },
        get names() { return set ? set.items.map(x => x.name) : []; },
        get current() { return set ? set.items[set.i] : null; },
        label() { return set ? `${set.i + 1}/${set.items.length} ${diskLabel(set.items[set.i].name)}` : ''; },
        title() { return set ? set.items.map((x, k) => `${k + 1}: ${x.name}`).join('\n') : ''; },

        // first: the name of the disk to start with (else the first in order)
        make(files, first = '') {
            const items = orderDisks(files).map(x => ({ name: x.name, loadName: x.name, data: new Uint8Array(x.data) }));
            const i = Math.max(0, items.findIndex(x => x.name === first));
            set = items.length > 1 ? { items, i, ctrl: null } : null;
            onChange(api);
            return set ? set.items[i] : null;
        },
        clear() {
            if (!set) return;
            set = null;
            onChange(api);
        },
        // the first disk is in: which controller holds the set
        inserted(result) {
            if (set && result && result.diskInserted) set.ctrl = diskController(result);
        },
        noteInserted(drive, name) {
            if (set && drive === 0 && name !== set.items[set.i].loadName) api.clear();
        },
        // what to load for item k: its name and its bytes as they are now
        fileFor(k) {
            const it = set.items[k];
            return fileLike(it.loadName, it.data);
        },

        async swap(k) {
            if (!set) return null;
            const sp = getSpectrum();
            const cur = set.items[set.i];
            const w = set.ctrl ? writtenDisk(sp, set.ctrl, cur.loadName) : null;
            if (w) {
                cur.data = w.data;
                if (extOf(cur.loadName) !== w.ext) cur.loadName = cur.loadName.replace(/(\.[a-z0-9#$]+)?$/i, '.' + w.ext);
            }
            const n = set.items.length;
            const to = ((k % n) + n) % n;
            const result = await sp.loadFile(api.fileFor(to), 0);
            set.i = to;
            api.inserted(result);
            onChange(api);
            return result;
        },
    };
    return api;
}

// Of `files` ([{ name, ... }]), the disks of the first of `systems` (lists of
// extensions, the selected disk system first) that has two or more; else []
export function setFiles(files, systems) {
    for (const types of systems) {
        const disks = files.filter(f => types.includes(extOf(f.name)));
        if (disks.length > 1) return disks;
    }
    return [];
}
