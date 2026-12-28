/**
 * ZX-M8XXX - makes a card image out of files
 * @license GPL-3.0
 *
 * A FAT16 partition behind an MBR, the layout esxDOS and FatWare read. The names
 * are 8.3: a longer one is cut to NAME~1.EXT, as DOS did. Used to make an SD
 * card for the DivMMC from the esxDOS archive or from a handful of games.
 */

const SECTOR = 512;
const PART_START = 63;                  // sectors before the partition
const ROOT_ENTRIES = 512;
const RESERVED = 1;

/** The 11 bytes of a directory name, unlike any in `used` (a Set it adds to). */
export function shortName(name, used = new Set()) {
    const clean = (s) => s.toUpperCase().replace(/[^A-Z0-9!#$%&'()\-@^_`{}~]/g, (c) => (c === ' ' || c === '.') ? '' : '_');
    const dot = name.lastIndexOf('.');
    const base = clean(dot > 0 ? name.slice(0, dot) : name) || '_';
    const ext = clean(dot > 0 ? name.slice(dot + 1) : '').slice(0, 3);
    let out = base.slice(0, 8);
    for (let n = 1; base.length > 8 && n === 1 || used.has(out.padEnd(8) + ext.padEnd(3)); n++) {
        const tail = '~' + n;
        out = base.slice(0, 8 - tail.length) + tail;
    }
    const full = out.padEnd(8) + ext.padEnd(3);
    used.add(full);
    return full;
}

/**
 * files: [{ name: 'SYS/ESXDOS.SYS', data: Uint8Array }], directories by the
 * slashes. sizeMB: 16 to 1024. Throws when they do not fit.
 */
export function buildFatImage(files, sizeMB = 64, label = 'ZXM8XXX') {
    if (!(sizeMB >= 16 && sizeMB <= 1024)) throw new Error('a card is 16 to 1024 MB');
    const total = sizeMB * 2048;
    const part = total - PART_START;
    const rootSectors = ROOT_ENTRIES * 32 / SECTOR;
    // FAT16 stops below 65525 clusters
    let spc = 4;
    while (Math.floor(part / spc) >= 65525) spc *= 2;
    let fatSectors = 1, clusters = 0;
    for (;;) {
        clusters = Math.floor((part - RESERVED - 2 * fatSectors - rootSectors) / spc);
        const need = Math.ceil((clusters + 2) * 2 / SECTOR);
        if (need <= fatSectors) break;
        fatSectors = need;
    }
    const img = new Uint8Array(total * SECTOR);
    const dv = new DataView(img.buffer);
    const p0 = PART_START * SECTOR;
    const fat0 = p0 + RESERVED * SECTOR;
    const root0 = fat0 + 2 * fatSectors * SECTOR;
    const data0 = root0 + rootSectors * SECTOR;
    const clusterBytes = spc * SECTOR;
    const ascii = (at, s) => { for (let i = 0; i < s.length; i++) img[at + i] = s.charCodeAt(i) & 0xFF; };

    // MBR: one FAT16 partition; CHS fields at their "use the LBA" value
    const e = 446;
    img[e + 1] = 0xFE; img[e + 2] = 0xFF; img[e + 3] = 0xFF;
    img[e + 4] = 0x06;
    img[e + 5] = 0xFE; img[e + 6] = 0xFF; img[e + 7] = 0xFF;
    dv.setUint32(e + 8, PART_START, true);
    dv.setUint32(e + 12, part, true);
    dv.setUint16(510, 0xAA55, true);

    // Boot sector
    img.set([0xEB, 0x3C, 0x90], p0);
    ascii(p0 + 3, 'MSDOS5.0');
    dv.setUint16(p0 + 11, SECTOR, true);
    img[p0 + 13] = spc;
    dv.setUint16(p0 + 14, RESERVED, true);
    img[p0 + 16] = 2;
    dv.setUint16(p0 + 17, ROOT_ENTRIES, true);
    if (part < 65536) dv.setUint16(p0 + 19, part, true);
    else dv.setUint32(p0 + 32, part, true);
    img[p0 + 21] = 0xF8;
    dv.setUint16(p0 + 22, fatSectors, true);
    dv.setUint16(p0 + 24, 63, true);
    dv.setUint16(p0 + 26, 255, true);
    dv.setUint32(p0 + 28, PART_START, true);
    img[p0 + 36] = 0x80;
    img[p0 + 38] = 0x29;
    dv.setUint32(p0 + 39, 0x4D385858, true);
    const vol = label.toUpperCase().slice(0, 11).padEnd(11);
    ascii(p0 + 43, vol);
    ascii(p0 + 54, 'FAT16   ');
    dv.setUint16(p0 + 510, 0xAA55, true);

    dv.setUint16(fat0, 0xFFF8, true);
    dv.setUint16(fat0 + 2, 0xFFFF, true);

    let next = 2;
    const allot = (bytes) => {                      // a run of clusters; 0 for an empty file
        const n = Math.ceil(bytes / clusterBytes);
        if (!n) return 0;
        if (next + n > clusters + 2) throw new Error(`the files do not fit on a ${sizeMB} MB card`);
        const first = next;
        for (let i = 0; i < n; i++, next++) dv.setUint16(fat0 + next * 2, i === n - 1 ? 0xFFFF : next + 1, true);
        return first;
    };
    const at = (cluster) => data0 + (cluster - 2) * clusterBytes;
    const DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
    const entry = (pos, name, attr, cluster, size) => {
        ascii(pos, name);
        img[pos + 11] = attr;
        dv.setUint16(pos + 16, DATE, true);
        dv.setUint16(pos + 18, DATE, true);
        dv.setUint16(pos + 24, DATE, true);
        dv.setUint16(pos + 26, cluster, true);
        dv.setUint32(pos + 28, size, true);
    };

    // The tree; names are compared without case, as FAT does
    const tree = { dirs: new Map(), files: [] };
    for (const f of files) {
        const parts = f.name.replace(/\\/g, '/').split('/').filter(s => s && s !== '.' && s !== '..');
        if (!parts.length) continue;
        let d = tree;
        for (const dir of parts.slice(0, -1)) {
            const key = dir.toUpperCase();
            if (!d.dirs.has(key)) d.dirs.set(key, { name: dir, dirs: new Map(), files: [] });
            d = d.dirs.get(key);
        }
        const leaf = parts[parts.length - 1];
        if (/[\\/]$/.test(f.name)) {                // a ZIP names an empty directory so
            const key = leaf.toUpperCase();
            if (!d.dirs.has(key)) d.dirs.set(key, { name: leaf, dirs: new Map(), files: [] });
        } else {
            d.files.push({ name: leaf, data: f.data });
        }
    }
    const fill = (dir, pos, self, parent) => {
        const used = new Set();
        if (self) {
            entry(pos, '.'.padEnd(11), 0x10, self, 0); pos += 32;
            entry(pos, '..'.padEnd(11), 0x10, parent, 0); pos += 32;
        } else {
            entry(pos, vol, 0x08, 0, 0); pos += 32;
        }
        for (const sub of dir.dirs.values()) {
            const c = allot((sub.dirs.size + sub.files.length + 2) * 32);
            entry(pos, shortName(sub.name, used), 0x10, c, 0); pos += 32;
            fill(sub, at(c), c, self);
        }
        for (const f of dir.files) {
            const c = allot(f.data.length);
            if (c) img.set(f.data, at(c));
            entry(pos, shortName(f.name, used), 0x20, c, f.data.length); pos += 32;
        }
    };
    if (tree.dirs.size + tree.files.length + 1 > ROOT_ENTRIES) {
        throw new Error(`more than ${ROOT_ENTRIES - 1} files at the top: put them in folders`);
    }
    fill(tree, root0, 0, 0);
    img.copyWithin(fat0 + fatSectors * SECTOR, fat0, fat0 + fatSectors * SECTOR);   // the second FAT
    return img;
}
