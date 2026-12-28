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

export const OLIGER_TYPE_NAMES = ['BASIC', 'NumArr', 'ChrArr', 'CODE', 'STATE'];

const word = (d, at) => d[at] | (d[at + 1] << 8);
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
        data.set([...name.padEnd(16).slice(0, 16)].map(c => c.charCodeAt(0)), NAME);
        data[ENTRIES] = 0x80;
        return data;
    }

    static diskName(data) { return text(data, NAME, 16); }

    static freeCylinders(data) { return word(data, HEADER + 4); }

    static listFiles(data) { return OligerLoader.geometry(data) ? OligerLoader._entries(data) : []; }

    static _entries(data) {
        const files = [];
        for (let at = ENTRIES; at + ENTRY <= CYLINDER && data[at] !== 0x80; at += ENTRY) {
            const type = data[at + 10], start = word(data, at + 13);
            files.push({
                name: text(data, at, 10), type, typeName: OLIGER_TYPE_NAMES[type] || '?',
                length: word(data, at + 11), start, startAddr: type === 3 ? start : 0,
                autostart: type === 0 && start < 0x4000 ? start : null,
                param2: word(data, at + 15),
                track: data[at + 17], side: data[at + 18] ? 1 : 0, cylinders: data[at + 19],
            });
        }
        return files;
    }
}
