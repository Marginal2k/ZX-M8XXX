/**
 * ZX-M8XXX - JLO SAFE version 2 disks (Oliger 2068 disk interface)
 * @license GPL-3.0-or-later
 *
 * After the SAFE 2.65 source, checked on eleven disks:
 *   - 10 sectors of 512 bytes a track, numbered 1-10; a "cylinder" is one track
 *     of one side, 5K. The catalogue is cylinder 0, and a file takes whole
 *     cylinders, one after another;
 *   - $600: tracks, sides, cylinders (2, without the catalogue), free (2), then
 *     where the next file goes (track, side) and its entry (SAFE's RAM address); $610: the disk's name, 16 characters;
 *   - $620: 20 bytes a file: name (10), type (0 BASIC, 1 / 2 number / character
 *     array, 3 CODE, 4 machine state), length (2), start or autostart line (2),
 *     BASIC's length without variables (2), track, side (0 or $FF), cylinders.
 *     $80 ends the list.
 * Version 1 disks have no catalogue, only numbered 25600-byte places.
 */

const HEADER = 0x600, NAME = 0x610, ENTRIES = 0x620, ENTRY = 20, CYLINDER = 5120;

/** What SAFE writes for a program with no autostart line */
export const OLIGER_NO_LINE = 0x4000;

export const OLIGER_TYPE_NAMES = ['BASIC', 'NumArr', 'ChrArr', 'CODE', 'STATE'];

const word = (d, at) => d[at] | (d[at + 1] << 8);
const bytes2 = (n) => [n & 0xFF, (n >> 8) & 0xFF];
const putName = (d, at, name, n) => { for (let i = 0; i < n; i++) d[at + i] = i < name.length ? name.charCodeAt(i) : 0x20; };
const text = (d, at, n) => String.fromCharCode(...d.subarray(at, at + n)).trimEnd();

export class OligerLoader {
    /**
     * { tracks, sides, step } of a version 2 disk, or null. The sides come from the
     * header, since 409600 bytes is 40 x 2 as well as 80 x 1; the tracks from
     * the dump, which may stop short of the 82 or 83 the disk was formatted to.
     * `step` is 2 for a single-sided disk dumped with its empty second side.
     */
    static geometry(data) {
        if (data.length < 2 * CYLINDER) return null;
        const tracks = data[HEADER], sides = data[HEADER + 1], total = word(data, HEADER + 2);
        if (tracks < 2 || (sides !== 1 && sides !== 2) || total !== tracks * sides - 1 ||
            word(data, HEADER + 4) > total) return null;
        const step = sides === 2 || OligerLoader._hasEmptySide(data) ? 2 : 1;
        return { sides, step, tracks: Math.ceil(data.length / (CYLINDER * step)) };
    }

    /**
     * Is every other 5K of this single-sided disk's dump the side it lacks? So
     * if the files' cylinders are then less often unformatted or past the end.
     */
    static _hasEmptySide(data) {
        const bad = (step) => {
            let n = 0;
            for (const f of OligerLoader._entries(data)) {
                for (let t = f.track; t < f.track + f.cylinders; t++) {
                    const bytes = data.subarray(t * step * CYLINDER, (t * step + 1) * CYLINDER);
                    if (bytes.every(b => b === 0xE5)) n++;      // none at all counts too
                }
            }
            return n;
        };
        return bad(2) < bad(1);
    }

    /** A disk as SAFE's own FORMAT leaves it: 40 x 2 is what SAFE starts with */
    static createBlank(name = 'BLANK', { tracks = 40, sides = 2 } = {}) {
        const data = new Uint8Array(tracks * sides * CYLINDER).fill(0xE5);
        const total = tracks * sides - 1, entries = 0x2000 + ENTRIES;
        data.set([tracks, sides, total & 0xFF, total >> 8, total & 0xFF, total >> 8,
            sides === 1 ? 1 : 0, sides === 1 ? 0 : 1, entries & 0xFF, entries >> 8], HEADER);
        putName(data, NAME, name, 16);
        data[ENTRIES] = 0x80;
        return data;
    }

    static diskName(data) { return text(data, NAME, 16); }

    static freeCylinders(data) { return word(data, HEADER + 4); }

    static listFiles(data) { return OligerLoader.geometry(data) ? OligerLoader._entries(data) : []; }

    static _entries(data) {
        const files = [], seen = {};
        for (let at = ENTRIES; at + ENTRY <= CYLINDER && data[at] !== 0x80; at += ENTRY) {
            // what stays the file's own while others come, go and move
            const id = String.fromCharCode(...data.subarray(at, at + 11));
            seen[id] = (seen[id] || 0) + 1;
            const type = data[at + 10], start = word(data, at + 13);
            files.push({
                key: id + seen[id], name: text(data, at, 10), type, typeName: OLIGER_TYPE_NAMES[type] || '?',
                length: word(data, at + 11), start, startAddr: type === 3 ? start : 0,
                autostart: type === 0 && start < OLIGER_NO_LINE ? start : null,
                param2: word(data, at + 15),
                track: data[at + 17], side: data[at + 18] ? 1 : 0, cylinders: data[at + 19],
            });
        }
        return files;
    }

    // ---- reading and editing files (the Explorer) ----

    /** A cylinder's 5K of the dump, by its number in SAFE's order; short past the end */
    static _cylinder(data, geometry, n) {
        const at = n * (geometry.step / geometry.sides) * CYLINDER;
        return data.subarray(at, at + CYLINDER);
    }

    static _first(geometry, file) { return file.track * geometry.sides + file.side; }

    /** A file's bytes; fewer when the dump stops before the file does */
    static readFile(data, file) {
        const g = OligerLoader.geometry(data), first = OligerLoader._first(g, file);
        const out = new Uint8Array(file.length);
        let n = 0;
        for (let c = 0; n < file.length; c++) {
            const part = OligerLoader._cylinder(data, g, first + c).subarray(0, file.length - n);
            out.set(part, n);
            n += part.length;
            if (part.length < CYLINDER) break;
        }
        return out.subarray(0, n);
    }

    /**
     * A copy of the disk with its list of files changed by `change(files)`.
     * SAFE's ERASE closes the gap a file leaves, and counts on files lying one
     * after another in catalogue order: so they are laid down that way anew.
     */
    static _edit(data, change) {
        const g = OligerLoader.geometry(data);
        const files = change(OligerLoader._entries(data).map(f => {
            const body = new Uint8Array(f.cylinders * CYLINDER).fill(0xE5);
            for (let c = 0; c < f.cylinders; c++) {
                body.set(OligerLoader._cylinder(data, g, OligerLoader._first(g, f) + c), c * CYLINDER);
            }
            return { ...f, name: f.key.slice(0, 10), body };       // the name as it is, codes and all
        }));
        const total = word(data, HEADER + 2);
        const used = files.reduce((n, f) => n + f.cylinders, 0);
        if (used > total) throw new Error(`Disk full (${used * 5}K of files, room for ${total * 5}K)`);
        if (ENTRIES + files.length * ENTRY >= CYLINDER) throw new Error('Catalogue full');
        const size = ((used * g.step / g.sides) + 1) * CYLINDER;
        const out = new Uint8Array(Math.max(data.length, size)).fill(0xE5);
        out.set(data);
        // side 1 is $FF, but 1 for the first cylinder of files, FORMAT's own
        const place = (n) => g.sides === 2 ? [n >> 1, n === 1 ? 1 : n & 1 ? 0xFF : 0] : [n, 0];
        let next = 1, at = ENTRIES;
        for (const f of files) {
            for (let c = 0; c < f.cylinders; c++) {
                OligerLoader._cylinder(out, g, next + c).set(f.body.subarray(c * CYLINDER, (c + 1) * CYLINDER));
            }
            putName(out, at, f.name, 10);
            out.set([f.type, ...bytes2(f.length), ...bytes2(f.start), ...bytes2(f.param2), ...place(next), f.cylinders], at + 10);
            next += f.cylinders;
            at += ENTRY;
        }
        out[at] = 0x80;
        out.set([...bytes2(total - used), ...place(next), ...bytes2(0x2000 + at)], HEADER + 4);
        return out;
    }

    /** { name, type 0-4, data, start, param2 }: after the last file, as SAVE does */
    static addFile(data, { name, type, data: bytes, start, param2 }) {
        const cylinders = Math.max(1, Math.ceil(bytes.length / CYLINDER));
        const body = new Uint8Array(cylinders * CYLINDER);
        body.set(bytes);
        return OligerLoader._edit(data, files => [...files, { name, type, length: bytes.length, start, param2, cylinders, body }]);
    }

    static deleteFile(data, key) { return OligerLoader._edit(data, files => files.filter(f => f.key !== key)); }

    static swapFiles(data, a, b) {
        return OligerLoader._edit(data, files => {
            const i = files.findIndex(f => f.key === a), j = files.findIndex(f => f.key === b);
            if (i >= 0 && j >= 0) [files[i], files[j]] = [files[j], files[i]];
            return files;
        });
    }

    /** Changes to an entry only: { name } or { start } */
    static changeFile(data, key, { name, start }) {
        const out = new Uint8Array(data);
        const i = OligerLoader._entries(out).findIndex(f => f.key === key);
        if (i < 0) return out;
        if (name !== undefined) putName(out, ENTRIES + i * ENTRY, name, 10);
        if (start !== undefined) out.set(bytes2(start), ENTRIES + i * ENTRY + 13);
        return out;
    }

    static setDiskName(data, name) {
        const out = new Uint8Array(data);
        putName(out, NAME, name, 16);
        return out;
    }
}
