/**
 * ZX-M8XXX - Aerco FD-68 disks: Aerco's own DOS and RP/M (CP/M 2.2)
 * @license GPL-3.0-or-later
 *
 * After five disks dumped by the TS-2068-Disk-Imaging-Tools project:
 *   - a track is 5K: 10 sectors of 512 bytes for DOS, 5 of 1024 for RP/M (its
 *     BIOS and FORMAT68 say so; a dump does not), numbered from 1. Sector 1 of
 *     track 0 begins 18 0E, then 'T' (DOS) or 'R' (RP/M), an ID and the name;
 *   - DOS: a map of used tracks at $200, 32 bytes a file from $220: type, name
 *     (10), three words, then the tracks, bit 7 the second side. A file's first
 *     track repeats the type and name, save for type 4;
 *   - RP/M: four system tracks, then 2KB blocks through both sides of a track in
 *     turn; the directory is blocks 0 and 1, 128 entries;
 *   - a dump holds the sides of a track in turn, or the whole of side 0 first.
 */

const TRACK = 5120, ENTRIES = 0x220, ENTRY = 32, RPM_DIR = 4 * TRACK, RPM_DIR_SIZE = 4096;

export const AERCO_TYPE_NAMES = ['BASIC', 'NumArr', 'ChrArr', 'CODE', 'DATA'];

const word = (d, at) => d[at] | (d[at + 1] << 8);
const text = (d, at, n) => String.fromCharCode(...d.subarray(at, at + n)).replace(/\0/g, ' ').trimEnd();

export class AercoLoader {
    static isDisk(data) {
        return data.length >= 35 * TRACK && data[0] === 0x18 && data[1] === 0x0E &&
            (data[2] === 0x54 || data[2] === 0x52) && !AercoLoader._blank(data, 6, 10);
    }

    static _blank(data, at, n) { return data.subarray(at, at + n).every(b => b === 0 || b === 0xE5); }

    static isRpm(data) { return AercoLoader.isDisk(data) && data[2] === 0x52; }

    static diskName(data) { return text(data, 6, 10); }

    /** The sectors of an RP/M disk, for RawDisk */
    static RPM_SECTORS = { sectorsPerTrack: 5, bytesPerSector: 1024 };

    /** A data disk for RP/M, as FORMAT68 leaves it without the system tracks */
    static createBlankRpm() { return new Uint8Array(80 * TRACK).fill(0xE5); }

    /** Does a disk with no boot sector of Aerco's hold a CP/M directory, be it empty? */
    static looksRpm(data) {
        if (data.length < RPM_DIR + RPM_DIR_SIZE) return false;
        for (let at = RPM_DIR; at < RPM_DIR + RPM_DIR_SIZE; at += ENTRY) {
            if (data[at] === 0xE5) continue;
            if (data[at] > 15 || data.subarray(at + 1, at + 12).some(c => (c & 0x7F) < 32)) return false;
        }
        return true;
    }

    /** { tracks, sides, step, sequential }: side 0 whole and then side 1, if so; null: not Aerco's */
    static geometry(data) {
        if (!AercoLoader.isDisk(data)) return null;
        const count = Math.ceil(data.length / TRACK), sides = count <= 42 ? 1 : 2;
        const tracks = Math.ceil(count / sides);
        return { tracks, sides, step: sides, ...(AercoLoader.isRpm(data) ? AercoLoader.RPM_SECTORS : {}),
            sequential: sides === 2 && !AercoLoader.isRpm(data) && AercoLoader._isSequential(data, tracks) };
    }

    /** Which way round do more files begin with their own names? */
    static _isSequential(data, tracks) {
        const found = (place) => AercoLoader._entries(data).filter(f => {
            const at = place(f.tracks[0]) * TRACK;
            return f.name && text(data, at + 1, 10) === f.name;
        }).length;
        return found(t => (t & 0x7F) + (t >> 7) * tracks) > found(t => (t & 0x7F) * 2 + (t >> 7));
    }

    /** From side after side to track after track, or back again */
    static interleave(data, tracks, back = false) {
        const out = new Uint8Array(tracks * 2 * TRACK);
        for (let t = 0; t < tracks; t++) {
            for (let side = 0; side < 2; side++) {
                const apart = side * tracks + t, inTurn = t * 2 + side;
                const [from, to] = back ? [inTurn, apart] : [apart, inTurn];
                out.set(data.subarray(from * TRACK, (from + 1) * TRACK), to * TRACK);
            }
        }
        return out;
    }

    static listFiles(data) {
        if (!AercoLoader.isDisk(data)) return [];
        return AercoLoader.isRpm(data) ? AercoLoader.rpmFiles(data) : AercoLoader._entries(data);
    }

    static _entries(data) {
        const files = [];
        for (let at = ENTRIES; at + ENTRY <= TRACK; at += ENTRY) {
            const type = data[at], name = text(data, at + 1, 10);
            const tracks = [];
            for (let i = at + 17; i < at + ENTRY && data[i]; i++) tracks.push(data[i]);
            if (type > 15 || !name || !tracks.length) continue;     // E5: never written
            const start = word(data, at + 13), kind = type & 7;
            files.push({
                name, type, typeName: AERCO_TYPE_NAMES[kind] || '?', length: word(data, at + 11),
                start, startAddr: kind === 3 ? start : 0,
                autostart: kind === 0 && start < 0x4000 ? start : null, tracks,
            });
        }
        return files;
    }

    static rpmFiles(data) {
        const files = new Map();
        for (let at = RPM_DIR; at < RPM_DIR + RPM_DIR_SIZE; at += ENTRY) {
            if (data[at] > 15) continue;
            const chars = [...data.subarray(at + 1, at + 12)].map(c => String.fromCharCode(c & 0x7F)).join('');
            const name = chars.slice(0, 8).trimEnd(), ext = chars.slice(8).trimEnd();
            const key = `${data[at]}:${name}.${ext}`;
            const records = (data[at + 12] & 0x1F) * 128 + data[at + 15];
            const file = files.get(key) || { name: ext ? `${name}.${ext}` : name, type: 0, typeName: 'CP/M', length: 0, startAddr: 0, autostart: null };
            file.length = Math.max(file.length, records * 128);
            files.set(key, file);
        }
        return [...files.values()];
    }
}
