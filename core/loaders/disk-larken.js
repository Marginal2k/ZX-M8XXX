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
 *     without variables (2), whole length (2)), then up to 5090 bytes.
 * The type is not stored; LKDOS goes by the name's extension.
 */

const BLOCK = 5120, SIDES = 20, TRACKS = 21, MAP = 24, NAME = 4500;
const USED = 245, FILE = 255, UNUSED = 254, BLOCKS = 253, BLOCKS_END = 249, END = 250;

const word = (d, at) => d[at] | (d[at + 1] << 8);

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
        const ext = name.slice(name.lastIndexOf('.') + 1).toUpperCase();
        if (!name.includes('.')) return '';
        return ext[0] === 'B' ? 'BASIC' : ext[0] === 'C' ? 'CODE' : ext.startsWith('A$') ? 'ChrArr' : ext[0] === 'A' ? 'NumArr' : '';
    }

    static _entries(data) {
        const files = [];
        let at = LarkenLoader._mapEnd(data);
        while (at < BLOCK && data[at] !== END) {
            if (data[at++] !== FILE || data[at] === UNUSED) continue;
            let name = '';
            while (at < BLOCK && data[at] !== BLOCKS && data[at] < 128) name += String.fromCharCode(data[at++]);
            if (data[at] !== BLOCKS) continue;
            const blocks = [];
            for (at++; at < BLOCK && data[at] < BLOCKS_END; at++) if (data[at] < USED) blocks.push(data[at]);
            files.push({ name: name.trimEnd(), blocks });
        }
        return files;
    }
}
