/**
 * ZX-M8XXX - LKDOS disks (Larken disk system)
 * @license GPL-3.0-or-later
 *
 * After the Larken Disk Editor's manual and the LKDOS listing, checked on disks:
 *   - 10 sectors of 512 bytes a track, numbered 1-10. A block is one track of
 *     one side, 5K; even blocks are side 0, odd ones side 1, block / 2 the track,
 *     on a single-sided disk too (it has the even ones only);
 *   - block 0: sides at 20, tracks at 21, step rate at 22; from 24 the track
 *     map, a byte a block, its own number when free or 245 when not, up to a
 *     255; then the catalogue: 255, name (9), 253, block numbers, 249 for a
 *     file, 255 254 for an unused place, 250 at the end; the disk's name at 4500;
 *   - a file's block: a 24-byte header (255, block number, name (10), address
 *     (2), bytes in this block (2), sum, autostart line (2), -, BASIC's length
 *     without variables (2), whole length (2)), then up to 5090 bytes. An
 *     array has its variable's letter in the place of the autostart line.
 * The type is not stored; LKDOS goes by what follows the name's first dot.
 */

const BLOCK = 5120, SIDES = 20, TRACKS = 21, MAP = 24, NAME = 4500;
const USED = 245, FILE = 255, UNUSED = 254, BLOCKS = 253, BLOCKS_END = 249, END = 250;

const HEADER = 24, DATA = BLOCK - 30, PLACE = 34;      // a file block's header and data; a place in the catalogue
const NAME_LENGTH = 9, LABEL_LENGTH = 20;               // the label: what fits after CAT's "Disk Name : "
const PROG = 26710, NO_LINE = 0xFFFE;                   // where a TC2068's BASIC begins; SAVE without a LINE

// the letters of the MDOS editor, which the Explorer opens these disks in
const MDOS = { BASIC: 'P', NumArr: 'N', ChrArr: 'C' };

const word = (d, at) => d[at] | (d[at + 1] << 8);
const bytes2 = (n) => [n & 0xFF, (n >> 8) & 0xFF];

export class LarkenLoader {
    /** Where the track map ends, or 0 if there is no such map: nobody else's disk has one */
    static _mapEnd(data) {
        for (let i = 0; i <= 168 && MAP + i < data.length; i++) {
            const b = data[MAP + i];
            if (b === FILE) return i >= 35 ? MAP + i : 0;
            if (b !== USED && b !== i) return 0;
        }
        return 0;
    }

    /**
     * { tracks, sides, step }, or null. The tracks come from the dump, which may
     * hold a few more or fewer than the disk was formatted to. `step` is 2 for a
     * single-sided disk dumped with its empty second side.
     */
    static geometry(data) {
        if (data.length < 2 * BLOCK) return null;
        const sides = data[SIDES];
        if ((sides !== 1 && sides !== 2) || data[TRACKS] < 35 || !LarkenLoader._mapEnd(data)) return null;
        const step = sides === 2 || LarkenLoader._hasEmptySide(data) ? 2 : 1;
        return { sides, step, tracks: Math.ceil(data.length / (BLOCK * step)) };
    }

    /**
     * Is every other 5K of this single-sided disk's dump the side it lacks? Every
     * file block carries its own number, so the layout that finds more of them
     * where the catalogue says is the right one; without files, the size says.
     */
    static _hasEmptySide(data) {
        const blocks = LarkenLoader._entries(data).flatMap(f => f.blocks);
        const right = (step) => blocks.filter(n => {
            const at = (n >> 1) * step * BLOCK;
            return data[at] === FILE && data[at + 1] === n;
        }).length;
        const one = right(1), two = right(2);
        return one === two ? data.length > (data[TRACKS] + 4) * BLOCK : two > one;
    }

    /** A disk as Larken's FORMAT program leaves it, for a 6 ms drive */
    static createBlank(name = 'BLANK', { tracks = 40, sides = 2 } = {}) {
        const d = new Uint8Array(tracks * sides * BLOCK);
        d.set([sides, tracks, 0], SIDES);
        for (let n = 0; n < 164; n++) d[MAP + n] = n && n < tracks * 2 && !(sides === 1 && n & 1) ? n : USED;
        let at = MAP + 164;
        for (let i = 0; i < 100; i++, at += 34) { d.set([FILE, UNUSED], at); d.set([BLOCKS, BLOCKS_END], at + 10); }
        d[at] = END;
        d.set([...name].map(c => c.charCodeAt(0)), NAME);
        return d;
    }

    static diskName(data) {
        let s = '';
        for (let at = NAME; at < BLOCK && data[at]; at++) if (data[at] >= 32 && data[at] < 127) s += String.fromCharCode(data[at]);
        return s.trim();
    }

    /** As LKDOS lists them: a file whose block list is empty has length 0 */
    static listFiles(data) {
        const geometry = LarkenLoader.geometry(data);
        if (!geometry) return [];
        return LarkenLoader._entries(data).map(({ name, blocks }) => {
            const file = { name, typeName: LarkenLoader.typeName(name), blocks, length: 0, startAddr: 0 };
            const n = blocks[0], at = (geometry.step === 2 ? n : n >> 1) * BLOCK;
            if (blocks.length && at + 24 <= data.length && data[at] === FILE) {
                file.length = word(data, at + 22);
                if (file.typeName === 'CODE') file.startAddr = word(data, at + 12);
            }
            return file;
        });
    }

    static typeName(name) {
        const ext = name.slice(name.indexOf('.') + 1).toUpperCase();
        if (!name.includes('.')) return '';
        return ext[0] === 'B' ? 'BASIC' : ext[0] === 'C' ? 'CODE' : ext.startsWith('A$') ? 'ChrArr' : ext[0] === 'A' ? 'NumArr' : '';
    }

    static _entries(data) {
        const files = [];
        let at = LarkenLoader._mapEnd(data);
        while (at < BLOCK && data[at] !== END) {
            const place = at;
            if (data[at++] !== FILE || data[at] === UNUSED) continue;
            let name = '';
            while (at < BLOCK && data[at] !== BLOCKS && data[at] < 128) name += String.fromCharCode(data[at++]);
            if (data[at] !== BLOCKS) continue;
            const blocks = [];
            for (at++; at < BLOCK && data[at] < BLOCKS_END; at++) if (data[at] < USED) blocks.push(data[at]);
            files.push({ name: name.trimEnd(), blocks, place });
        }
        return files;
    }

    // ---- reading and editing files (the Explorer) ----

    static isExplorerDisk(data) { return !!LarkenLoader.geometry(data); }

    static explorerInfo(data) {
        const { tracks, sides, step } = LarkenLoader.geometry(data);
        return {
            lkdos: true, formatName: 'Larken (LKDOS) Disk Image', diskLabel: LarkenLoader.diskName(data).slice(0, LABEL_LENGTH),
            tracks, sides, step, sectorsPerTrack: 10, bytesPerSector: 512, totalSize: data.length,
            totalSectors: tracks * sides * 10, fileCount: LarkenLoader._entries(data).length,
        };
    }

    /**
     * firstSec is the name, and for a second file of that name its number too.
     * `cylinders`: the 5K tracks it takes, both sides of a track in turn.
     */
    static explorerFiles(data) {
        const g = LarkenLoader.geometry(data), seen = {};
        return LarkenLoader._entries(data).map(({ name, blocks, place }) => {
            const n = seen[name] = (seen[name] || 0) + 1;
            const head = LarkenLoader._head(data, g, blocks), kind = LarkenLoader.typeName(name), type = MDOS[kind] || 'B';
            const line = (word(head, 17) + 1) & 0xFFFF;
            return {
                name, fullName: name, ext: '', type, typeName: kind || (name === 'AUTOSTART' ? 'CODE' : 'File'),
                length: word(head, 22), startAddr: type === 'P' ? Math.min(line, 0x8000) : type === 'B' ? word(head, 12) : 0,
                basicLength: type === 'P' ? word(head, 20) : undefined, firstSec: n > 1 ? `${name}/${n}` : name, attributes: 0,
                cylinders: blocks.map(b => g.sides === 2 ? b : b >> 1), blocks, place,
                lkdos: head.slice(),                // for a copy to another LKDOS disk
            };
        });
    }

    static _at(g, block) { return (g.step === 2 ? block : block >> 1) * BLOCK; }

    /** The header of a file's first block; zeros for a file without one */
    static _head(data, g, blocks) {
        const at = blocks.length ? LarkenLoader._at(g, blocks[0]) : data.length;
        return at + HEADER <= data.length && data[at] === FILE ? data.subarray(at, at + HEADER) : new Uint8Array(HEADER);
    }

    static _find(data, key) { return LarkenLoader.explorerFiles(data).find(f => f.firstSec === key); }

    /** A file's bytes; fewer when the dump stops before the file does */
    static readFile(data, key) {
        const f = LarkenLoader._find(data, key), g = LarkenLoader.geometry(data);
        if (!f) return null;
        const out = new Uint8Array(f.length);
        let n = 0;
        for (const block of f.blocks) {
            const at = LarkenLoader._at(g, block) + HEADER, part = data.subarray(at, at + Math.min(DATA, f.length - n));
            out.set(part, n);
            n += part.length;
        }
        return out.subarray(0, n);
    }

    static _freeBlocks(data) {
        const { sides } = LarkenLoader.geometry(data), free = [];
        for (let n = 1; data[MAP + n] !== FILE; n++) if (data[MAP + n] === n && !(sides === 1 && n & 1)) free.push(n);
        return free;
    }

    static freeBytes(data) { return LarkenLoader._freeBlocks(data).length * BLOCK; }

    /**
     * { name, type (MDOS letter), data, startAddr, basicLength }, or with `lkdos`,
     * the header of a file off another LKDOS disk: that one stays just as it was.
     */
    static addFile(data, file) {
        const g = LarkenLoader.geometry(data), body = file.data, basic = file.type === 'P';
        const taken = new Set(LarkenLoader._entries(data).map(f => f.name));
        const name = file.lkdos ? file.name : LarkenLoader._newName(file.name, basic ? 'BASIC' : 'CODE', taken);
        if (taken.has(name)) throw new Error(`"${name}" is on the disk already`);
        if (!body.length) throw new Error('LKDOS has no files of no length');
        if (body.length > 0xFFFF) throw new Error('Too long for an LKDOS file (65535 bytes)');
        const need = Math.ceil(body.length / DATA), blocks = LarkenLoader._freeBlocks(data).slice(0, need);
        if (blocks.length < need) throw new Error(`Disk full (need ${need} blocks of 5K, ${blocks.length} free)`);
        const place = LarkenLoader._unusedPlace(data);
        if (!place) throw new Error('Catalogue full (100 files)');

        const out = new Uint8Array(Math.max(data.length, LarkenLoader._at(g, blocks[need - 1]) + BLOCK));     // a dump may stop short
        out.set(data);
        const start = file.lkdos ? word(file.lkdos, 12) : basic ? PROG : file.startAddr || 0;
        const line = !basic ? 0 : file.startAddr < 0x8000 ? file.startAddr - 1 : NO_LINE;
        const rest = file.lkdos ? file.lkdos.subarray(17, 22) : [...bytes2(line), 0, ...bytes2(basic ? file.basicLength ?? body.length : 0)];
        blocks.forEach((block, i) => {
            const part = body.subarray(i * DATA, (i + 1) * DATA), at = LarkenLoader._at(g, block);
            out.fill(0, at, at + BLOCK);
            out.set([FILE, block, ...LarkenLoader._field(name, 10), ...bytes2(start + i * DATA), ...bytes2(part.length), 0,
                ...rest, ...bytes2(body.length)], at);
            out.set(part, at + HEADER);
            out[MAP + block] = USED;
        });
        out.fill(0, place, place + PLACE);
        out.set([FILE, ...LarkenLoader._field(name, NAME_LENGTH), BLOCKS, ...blocks, BLOCKS_END], place);
        return out;
    }

    /** As after ERASE: the blocks are free (their contents stay), the place in the catalogue unused */
    static deleteFile(data, key) {
        const out = new Uint8Array(data), f = LarkenLoader._find(data, key);
        if (!f) return out;
        for (const block of f.blocks) out[MAP + block] = block;
        out.fill(0, f.place, f.place + PLACE);
        out.set([FILE, UNUSED], f.place);
        out.set([BLOCKS, BLOCKS_END], f.place + 10);
        return out;
    }

    static renameFile(data, key, newName) {
        const out = new Uint8Array(data), f = LarkenLoader._find(data, key);
        let name = LarkenLoader._clean(newName);
        // the extension is the file's type: a name without one keeps it
        if (f && !name.includes('.') && f.name.includes('.') && name !== f.name) name += f.name.slice(f.name.indexOf('.'));
        if (!f || name === f.name) return out;
        if (!name || name.length > NAME_LENGTH) throw new Error('A name is 1 to 9 characters, with its extension');
        if (LarkenLoader._entries(data).some(x => x.name === name)) throw new Error(`"${name}" is on the disk already`);
        out.set(LarkenLoader._field(name, NAME_LENGTH), f.place + 1);
        LarkenLoader._patch(out, f, 2, () => LarkenLoader._field(name, 10));
        return out;
    }

    /** CODE's address, or BASIC's LINE; an array has neither */
    static setStart(data, key, value) {
        const out = new Uint8Array(data), f = LarkenLoader._find(data, key);
        if (f && f.type === 'P') LarkenLoader._patch(out, f, 17, () => bytes2(value < 0x8000 ? value - 1 : NO_LINE));
        if (f && f.type === 'B') LarkenLoader._patch(out, f, 12, (i) => bytes2(value + i * DATA));
        return out;
    }

    /** Change places in the catalogue */
    static swapFiles(data, keyA, keyB) {
        const out = new Uint8Array(data), a = LarkenLoader._find(data, keyA), b = LarkenLoader._find(data, keyB);
        if (!a || !b) return out;
        out.set(data.subarray(a.place, a.place + PLACE), b.place);
        out.set(data.subarray(b.place, b.place + PLACE), a.place);
        return out;
    }

    /** The first line CAT prints; a longer text (it may fill several lines) goes on after it */
    static setLabel(data, label) {
        const out = new Uint8Array(data), clean = LarkenLoader._clean(label).slice(0, LABEL_LENGTH);
        const long = data.subarray(NAME, NAME + LABEL_LENGTH + 1).every(c => c);
        out.fill(0, NAME, NAME + LABEL_LENGTH);
        out.set(long ? LarkenLoader._field(clean, LABEL_LENGTH) : [...clean].map(c => c.charCodeAt(0)), NAME);
        return out;
    }

    static _clean(name) { return String(name || '').replace(/[^ -~]/g, '').trim(); }

    static _field(name, n) { return Array.from({ length: n }, (_, i) => i < name.length ? name.charCodeAt(i) : 0x20); }

    /** The name as it is, if its extension says `kind`; else one is put on: B1 or C1, or the first number that is free */
    static _newName(wanted, kind, taken) {
        const clean = LarkenLoader._clean(wanted);
        if (clean.length <= NAME_LENGTH && LarkenLoader.typeName(clean) === kind) return clean;
        const base = clean.split('.')[0].slice(0, NAME_LENGTH - 3).trimEnd() || 'file';
        for (let n = 1; n < 9; n++) if (!taken.has(`${base}.${kind[0]}${n}`)) return `${base}.${kind[0]}${n}`;
        return `${base}.${kind[0]}9`;
    }

    static _unusedPlace(data) {
        const from = LarkenLoader._mapEnd(data);
        for (let at = from; at + PLACE <= NAME && data[at] === FILE; at += PLACE) if (data[at + 1] === UNUSED) return at;
        return 0;
    }

    /** Change the header of each of a file's blocks, where there is one */
    static _patch(d, f, offset, bytes) {
        const g = LarkenLoader.geometry(d);
        f.blocks.forEach((block, i) => {
            const at = LarkenLoader._at(g, block);
            if (d[at] === FILE && d[at + 1] === block) d.set(bytes(i), at + offset);
        });
    }
}
