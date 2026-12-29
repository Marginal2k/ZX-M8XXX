/**
 * ZX-M8XXX - Aerco FD-68 disks: Aerco's own DOS and RP/M (CP/M 2.2)
 * @license GPL-3.0-or-later
 *
 * After five disks dumped by the TS-2068-Disk-Imaging-Tools project:
 *   - a track is 5K: 10 sectors of 512 bytes for DOS, 5 of 1024 for RP/M (its
 *     BIOS and FORMAT68 say so; a dump does not), numbered from 1. Sector 1 of
 *     track 0 begins 18 0E, then 'T' (DOS) or 'R' (RP/M), an ID and the name;
 *   - DOS: a map of used tracks at $200 (bit 7 of a byte first, side 1 from byte
 *     16 on), 32 bytes a file from $220: type, name (10), length, start or LINE,
 *     program length, then up to 15 tracks, bit 7 the second side. A file's first
 *     track begins with the first 17 of those bytes, the data after them; type 4
 *     (screens of the 512-dot mode) is whole tracks with no header and no length;
 *   - RP/M: four system tracks, then 2KB blocks through both sides of a track in
 *     turn; the directory is blocks 0 and 1, 128 entries;
 *   - a dump holds the sides of a track in turn, or the whole of side 0 first.
 */

const TRACK = 5120, ENTRIES = 0x220, ENTRY = 32, RPM_DIR = 4 * TRACK, RPM_DIR_SIZE = 4096;

const HEADER = 17, DOS_FILES = 63, DOS_FILE_TRACKS = 15, SCREENS = 4;
const RPM_BLOCK = 2048, RPM_BLOCKS = 190, CPM_EOF = 0x1A;

/** By the type byte, after the extensions of Aerco's CAT */
export const AERCO_TYPE_NAMES = ['BASIC', 'NumArr', 'ChrArr', 'CODE', 'Screens', 'AROS', 'LROS', 'BUTTON', 'Vars'];
const EXTENSIONS = ['BAS', 'DAT', 'CHR', 'BIN', 'SCR', 'ARO', 'LRO', 'BUT', 'VAR'];
// the letters of the MDOS editor, which the Explorer opens these disks in
const MDOS = ['P', 'N', 'C', 'B'];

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
            const start = word(data, at + 13);
            files.push({
                name, type, typeName: AERCO_TYPE_NAMES[type] || '?',
                length: type === SCREENS ? tracks.length * TRACK : word(data, at + 11),
                start, startAddr: type === 3 ? start : 0, progLength: word(data, at + 15),
                autostart: type === 0 && start < 0x4000 ? start : null, tracks, at,
            });
        }
        return files;
    }

    static rpmFiles(data) {
        const files = new Map();
        for (const at of AercoLoader._extents(data)) {
            const key = AercoLoader._rpmKey(data, at), records = AercoLoader._extentNumber(data, at) * 128 + data[at + 15];
            const file = files.get(key) || { name: key.slice(key.indexOf(':') + 1), key, user: data[at], type: 0, typeName: 'CP/M', length: 0, startAddr: 0, autostart: null };
            file.length = Math.max(file.length, records * 128);
            files.set(key, file);
        }
        return [...files.values()];
    }

    // ---- The Explorer: one list of calls for both kinds of disk. `data` is the
    // image as it came; a file's key is its first track (DOS) or user:name (RP/M).

    /** An Aerco disk, or an RP/M data disk: no boot sector, a CP/M directory that adds up */
    static isExplorerDisk(data) {
        return AercoLoader.isDisk(data) || AercoLoader.isRpmData(data);
    }

    static isRpmData(data) {
        if (data.length !== 80 * TRACK || !data.subarray(0, RPM_DIR).every(b => b === 0xE5) || !AercoLoader.looksRpm(data)) return false;
        const seen = new Set();
        for (const at of AercoLoader._extents(data)) {
            for (const block of data.subarray(at + 16, at + ENTRY)) {
                if (!block) continue;
                if (block < 2 || block >= RPM_BLOCKS || seen.has(block)) return false;
                seen.add(block);
            }
        }
        return true;
    }

    /** The image with its sides in turn, and what puts it back the way it was */
    static _open(data) {
        const rpm = !AercoLoader.isDisk(data) || AercoLoader.isRpm(data);
        const g = AercoLoader.geometry(data) || { tracks: 40, sides: 2, sequential: false };
        return {
            rpm, g, d: g.sequential ? AercoLoader.interleave(data, g.tracks) : new Uint8Array(data),
            close: (d) => g.sequential ? AercoLoader.interleave(d, g.tracks, true).slice(0, data.length) : d,
        };
    }

    static explorerInfo(data) {
        const { rpm, g } = AercoLoader._open(data), sectors = rpm ? 5 : 10;
        return {
            aerco: true, rpm, formatName: rpm ? 'Aerco RP/M (CP/M 2.2) Disk Image' : 'Aerco FD-68 DOS Disk Image',
            diskLabel: AercoLoader.isDisk(data) ? AercoLoader.diskName(data) : '',
            tracks: g.tracks, sides: g.sides, sectorsPerTrack: sectors, bytesPerSector: TRACK / sectors,
            totalSize: data.length, totalSectors: g.tracks * g.sides * sectors,
            fileCount: AercoLoader.explorerFiles(data).length,
        };
    }

    static explorerFiles(data) {
        const { rpm, d } = AercoLoader._open(data);
        if (rpm) {
            return AercoLoader.rpmFiles(d).map(f => ({
                name: f.name, fullName: f.name, ext: '', type: 'F', typeName: f.user ? `CP/M ${f.user}:` : 'CP/M',
                length: f.length, startAddr: 0, firstSec: f.key, attributes: 0,
            }));
        }
        return AercoLoader._entries(d).map(f => ({
            name: f.name, fullName: `${f.name}.${EXTENSIONS[f.type] || f.type}`, ext: EXTENSIONS[f.type] || String(f.type),
            type: MDOS[f.type] || 'Q', typeName: f.typeName, length: f.length,
            startAddr: f.type === 0 || f.type === 3 ? f.start : 0, basicLength: f.type === 0 ? f.progLength : undefined,
            firstSec: f.tracks[0], attributes: 0,
        }));
    }

    static readFile(data, key) {
        const { rpm, g, d } = AercoLoader._open(data);
        if (rpm) {
            const f = AercoLoader.rpmFiles(d).find(x => x.key === key);
            if (!f) return null;
            const out = new Uint8Array(f.length);
            for (const at of AercoLoader._extents(d).filter(a => AercoLoader._rpmKey(d, a) === key)) {
                // the entry of a 32K stretch may say either of its two 16K extents
                const from = (AercoLoader._extentNumber(d, at) >> 1) * 0x8000;
                for (let i = 0; i < 16; i++) {
                    const block = d[at + 16 + i], to = from + i * RPM_BLOCK;
                    if (!block || to >= out.length) continue;
                    out.set(d.subarray(RPM_DIR + block * RPM_BLOCK, RPM_DIR + block * RPM_BLOCK + Math.min(RPM_BLOCK, out.length - to)), to);
                }
            }
            return out;
        }
        const f = AercoLoader._entries(d).find(x => x.tracks[0] === key);
        if (!f) return null;
        const all = new Uint8Array(f.tracks.length * TRACK);
        f.tracks.forEach((t, i) => {
            const at = AercoLoader._trackAt(t, g);
            all.set(d.subarray(at, at + TRACK), i * TRACK);
        });
        return f.type === SCREENS ? all : all.slice(HEADER, HEADER + f.length);
    }

    /** Bytes that a new file can have */
    static freeBytes(data) {
        const { rpm, g, d } = AercoLoader._open(data);
        return rpm ? AercoLoader._freeBlocks(d).length * RPM_BLOCK : AercoLoader._freeTracks(d, g).length * TRACK;
    }

    /** { name, type (MDOS letter), data, startAddr, basicLength }; throws when it does not fit */
    static addFile(data, file) {
        const disk = AercoLoader._open(data), { d, g } = disk, body = file.data;
        if (disk.rpm) {
            const field = AercoLoader._rpmName(file.name);
            AercoLoader._checkNew(d, field);
            const records = Math.ceil(body.length / 128), blocks = Math.ceil(records / 16);
            const free = AercoLoader._freeBlocks(d), slots = [];
            for (let at = RPM_DIR; at < RPM_DIR + RPM_DIR_SIZE; at += ENTRY) if (d[at] > 15) slots.push(at);
            const entries = Math.max(1, Math.ceil(blocks / 16));
            if (blocks > free.length) throw new Error(`Disk full (need ${blocks * 2}K, ${free.length * 2}K free)`);
            if (entries > slots.length) throw new Error('Directory full (128 entries)');
            for (let e = 0; e < entries; e++) {
                const at = slots[e], left = records - e * 256, here = Math.min(256, left), mine = free.slice(e * 16, Math.min(blocks, (e + 1) * 16));
                const extent = e * 2 + (here > 128 ? 1 : 0);
                d.fill(0, at, at + ENTRY);
                d.set(field, at + 1);
                d[at + 12] = extent & 0x1F;
                d[at + 14] = extent >> 5;
                d[at + 15] = here > 128 ? here - 128 : here;
                d.set(mine, at + 16);
                mine.forEach((block, i) => {
                    const from = (e * 16 + i) * RPM_BLOCK, to = RPM_DIR + block * RPM_BLOCK;
                    d.fill(CPM_EOF, to, to + RPM_BLOCK);
                    d.set(body.subarray(from, from + RPM_BLOCK), to);
                });
            }
            return disk.close(d);
        }
        const files = AercoLoader._entries(d), type = Math.max(0, MDOS.indexOf(file.type));
        const name = AercoLoader._dosName(file.name);
        AercoLoader._checkNewDos(files, name, type);
        const need = Math.ceil((body.length + HEADER) / TRACK), free = AercoLoader._freeTracks(d, g);
        if (body.length > 0xFFFF || need > DOS_FILE_TRACKS) throw new Error('Too long for an Aerco DOS file (65535 bytes)');
        if (need > free.length) throw new Error(`Disk full (need ${need} tracks, ${free.length} free)`);
        if (files.length >= DOS_FILES) throw new Error(`Directory full (max ${DOS_FILES} files)`);
        const entry = new Uint8Array(ENTRY), tracks = free.slice(0, need);
        // the third word of a CODE file is $xx01 on all the disks seen
        const words = [body.length, file.startAddr || 0, type === 0 ? (file.basicLength || body.length) : type === 3 ? 0x0301 : 0];
        entry[0] = type;
        entry.set(name, 1);
        words.forEach((w, i) => entry.set([w & 0xFF, w >> 8 & 0xFF], 11 + i * 2));
        entry.set(tracks, HEADER);
        const all = new Uint8Array(need * TRACK);
        all.set(entry.subarray(0, HEADER));
        all.set(body, HEADER);
        tracks.forEach((t, i) => {
            d.set(all.subarray(i * TRACK, (i + 1) * TRACK), AercoLoader._trackAt(t, g));
            d[0x200 + (t >> 3)] |= 0x80 >> (t & 7);
        });
        AercoLoader._writeEntries(d, [...files.map(f => d.slice(f.at, f.at + ENTRY)), entry]);
        return disk.close(d);
    }

    static deleteFile(data, key) {
        const disk = AercoLoader._open(data), { d } = disk;
        if (disk.rpm) {
            for (const at of AercoLoader._extents(d)) if (AercoLoader._rpmKey(d, at) === key) d[at] = 0xE5;
            return disk.close(d);
        }
        const files = AercoLoader._entries(d), gone = files.find(f => f.tracks[0] === key);
        if (!gone) return disk.close(d);
        for (const t of gone.tracks) d[0x200 + (t >> 3)] &= ~(0x80 >> (t & 7));
        // the rest moves up: how Aerco's DOS marks a deleted entry is not known
        AercoLoader._writeEntries(d, files.filter(f => f !== gone).map(f => d.slice(f.at, f.at + ENTRY)));
        return disk.close(d);
    }

    static renameFile(data, key, newName) {
        const disk = AercoLoader._open(data), { d } = disk;
        if (disk.rpm) {
            const field = AercoLoader._rpmName(newName), user = parseInt(key, 10);
            const mine = AercoLoader._extents(d).filter(at => AercoLoader._rpmKey(d, at) === key);
            // the same name again keeps its attribute bits
            if (!mine.length || field.every((c, i) => c === (d[mine[0] + 1 + i] & 0x7F))) return disk.close(d);
            AercoLoader._checkNew(d, field, user);
            for (const at of mine) d.set(field, at + 1);
            return disk.close(d);
        }
        const files = AercoLoader._entries(d), f = files.find(x => x.tracks[0] === key), name = AercoLoader._dosName(newName);
        if (!f || f.name === text(name, 0, 10)) return disk.close(d);
        AercoLoader._checkNewDos(files, name, f.type);
        AercoLoader._patch(disk, f, name, 1);
        return disk.close(d);
    }

    /** DOS: the address, or BASIC's LINE. RP/M has neither */
    static setStart(data, key, value) {
        const disk = AercoLoader._open(data), f = !disk.rpm && AercoLoader._entries(disk.d).find(x => x.tracks[0] === key);
        if (f && (f.type === 0 || f.type === 3)) AercoLoader._patch(disk, f, [value & 0xFF, value >> 8 & 0xFF], 13);
        return disk.close(disk.d);
    }

    /** Change places in the catalogue */
    static swapFiles(data, keyA, keyB) {
        const disk = AercoLoader._open(data), { d } = disk;
        const swap = (list, a, b) => { if (a >= 0 && b >= 0) [list[a], list[b]] = [list[b], list[a]]; };
        if (disk.rpm) {
            const slots = AercoLoader._extents(d), groups = new Map();
            for (const at of slots) {
                const key = AercoLoader._rpmKey(d, at);
                groups.set(key, [...(groups.get(key) || []), d.slice(at, at + ENTRY)]);
            }
            const order = [...groups.keys()];
            swap(order, order.indexOf(keyA), order.indexOf(keyB));
            order.flatMap(k => groups.get(k)).forEach((e, i) => d.set(e, slots[i]));
            return disk.close(d);
        }
        const files = AercoLoader._entries(d), order = files.map(f => d.slice(f.at, f.at + ENTRY));
        swap(order, files.findIndex(f => f.tracks[0] === keyA), files.findIndex(f => f.tracks[0] === keyB));
        AercoLoader._writeEntries(d, order);
        return disk.close(d);
    }

    /** The name in the boot sector; a disk without one has no name */
    static setLabel(data, label) {
        const out = new Uint8Array(data);
        // never empty: a disk with no name is not known for an Aerco one
        const clean = label.replace(/[^ -~]/g, '').trim();
        if (AercoLoader.isDisk(out) && clean) out.set(AercoLoader._dosName(clean).map(c => c || (AercoLoader.isRpm(out) ? 32 : 0)), 6);
        return out;
    }

    static _trackAt(t, g) { return ((t & 0x7F) * g.sides + (g.sides === 2 ? t >> 7 : 0)) * TRACK; }

    static _freeTracks(d, g) {
        const taken = new Set(AercoLoader._entries(d).flatMap(f => f.tracks)), free = [];
        for (let side = 0; side < g.sides; side++) {
            for (let n = side ? 0 : 1; n < g.tracks; n++) {
                const t = n | side << 7;
                if (!taken.has(t) && !(d[0x200 + (t >> 3)] & (0x80 >> (t & 7)))) free.push(t);
            }
        }
        return free;
    }

    static _dosName(name) {
        const chars = [...String(name || '').trimEnd().slice(0, 10)].map(c => c.charCodeAt(0));
        if (!chars.length || chars.some(c => c < 32 || c > 126)) throw new Error('A name is 1 to 10 characters');
        return Uint8Array.from({ length: 10 }, (_, i) => chars[i] || 0);
    }

    static _checkNewDos(files, name, type) {
        const s = text(name, 0, 10);
        if (files.some(f => f.name === s && f.type === type)) throw new Error(`"${s}" is on the disk already`);
    }

    /** Change bytes of an entry, and of the copy at the start of the file */
    static _patch({ d, g }, f, bytes, offset) {
        const copy = AercoLoader._trackAt(f.tracks[0], g);
        const same = f.type !== SCREENS && d.subarray(copy, copy + HEADER).every((b, i) => b === d[f.at + i]);
        d.set(bytes, f.at + offset);
        if (same) d.set(bytes, copy + offset);
    }

    static _writeEntries(d, entries) {
        const old = AercoLoader._entries(d), end = Math.max(ENTRIES, ...old.map(f => f.at + ENTRY));
        d.fill(0, ENTRIES, end);
        entries.forEach((e, i) => {
            const at = ENTRIES + i * ENTRY;
            // the first entry of a sector the DOS has not used yet
            if (at % 512 === 0 && at >= end) d.fill(0, at, at + 512);
            d.set(e, at);
        });
    }

    static _extents(d) {
        const out = [];
        for (let at = RPM_DIR; at < RPM_DIR + RPM_DIR_SIZE; at += ENTRY) if (d[at] <= 15) out.push(at);
        return out;
    }

    static _extentNumber(d, at) { return (d[at + 14] & 0x3F) * 32 + (d[at + 12] & 0x1F); }

    static _rpmKey(d, at) {
        const chars = [...d.subarray(at + 1, at + 12)].map(c => String.fromCharCode(c & 0x7F)).join('');
        const name = chars.slice(0, 8).trimEnd(), ext = chars.slice(8).trimEnd();
        return `${d[at]}:${ext ? `${name}.${ext}` : name}`;
    }

    static _freeBlocks(d) {
        const taken = new Set(AercoLoader._extents(d).flatMap(at => [...d.subarray(at + 16, at + ENTRY)])), free = [];
        for (let b = 2; b < RPM_BLOCKS; b++) if (!taken.has(b)) free.push(b);
        return free;
    }

    /** The 11 bytes of a directory entry; characters CP/M cannot type are dropped */
    static _rpmName(name) {
        const clean = String(name || '').toUpperCase().trim(), dot = clean.lastIndexOf('.');
        const part = (s, n) => s.replace(/[^!#-)+\-/0-9@A-Z\\^-`{}~]/g, '').slice(0, n);
        const base = part(dot > 0 ? clean.slice(0, dot) : clean, 8), ext = part(dot > 0 ? clean.slice(dot + 1) : '', 3);
        if (!base) throw new Error('A CP/M name is 8 characters and an extension of 3');
        return Uint8Array.from((base.padEnd(8) + ext.padEnd(3)), c => c.charCodeAt(0));
    }

    static _checkNew(d, field, user = 0) {
        if (AercoLoader._extents(d).some(at => d[at] === user && field.every((c, i) => c === (d[at + 1 + i] & 0x7F)))) {
            throw new Error(`"${text(field, 0, 8)}.${text(field, 8, 3)}" is on the disk already`);
        }
    }
}
