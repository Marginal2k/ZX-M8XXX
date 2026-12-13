// ql-media.js — what is on a QL medium, and how to start it.
//
// A QLAY microdrive image (.mdv) is the tape's sectors one after another,
// 686 bytes each, as QLRun's machine.js reads them: the sector header at 12
// ($FF, the sector number, the medium's name), the block header at 40 (file
// number, block number) and 512 bytes of data at 52. File 0 is the directory:
// 64 bytes a file, the length (with the 64-byte header) first, the type at 5
// and the name (a word of length, 36 bytes) at 14. Floppy (.img) and hard
// disk (.win) directories come from QLRun's disk.js.

import * as disk from './disk.js';

const SECTOR = 686, SECTOR_HEADER = 12, BLOCK_HEADER = 40, DATA = 52;

const rd32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const rd16 = (b, o) => (b[o] << 8) | b[o + 1];

export function isQlayMdv(bytes) {
    return bytes.length > 0 && bytes.length % SECTOR === 0 && bytes.length <= 300 * SECTOR && bytes[SECTOR_HEADER] === 0xFF;
}

// The medium's name and its files ({name, type, length}), or null
export function mdvDirectory(bytes) {
    if (!isQlayMdv(bytes)) return null;
    const blocks = new Map();
    let medium = '';
    for (let o = 0; o + SECTOR <= bytes.length; o += SECTOR) {
        if (bytes[o + SECTOR_HEADER] !== 0xFF) continue;
        if (!medium) medium = String.fromCharCode(...bytes.subarray(o + SECTOR_HEADER + 2, o + SECTOR_HEADER + 12)).trimEnd();
        const file = bytes[o + BLOCK_HEADER], block = bytes[o + BLOCK_HEADER + 1];
        if (file >= 0xF8) continue;                       // the map, free and bad sectors
        const key = file * 256 + block;
        if (!blocks.has(key)) blocks.set(key, o + DATA);
    }
    // the directory, block by block
    if (!blocks.has(0)) return { medium, files: [] };
    const dirLen = rd32(bytes, blocks.get(0));
    const dir = new Uint8Array(Math.min(dirLen, 255 * 512));
    for (let i = 0; i * 512 < dir.length; i++) {
        const at = blocks.get(i);
        if (at === undefined) break;
        dir.set(bytes.subarray(at, at + Math.min(512, dir.length - i * 512)), i * 512);
    }
    const files = [];
    for (let e = 64; e + 64 <= dir.length; e += 64) {
        const length = rd32(dir, e);
        if (length === 0) continue;
        const n = Math.min(rd16(dir, e + 14), 36);
        const name = String.fromCharCode(...dir.subarray(e + 16, e + 16 + n));
        if (!name) continue;
        files.push({ name, type: dir[e + 5], length: Math.max(length - 64, 0), dataspace: rd32(dir, e + 6), number: e / 64 });
    }
    return { medium, files, entries: files };
}

// A loose QL file as emulators keep one on a PC: "]!QDOS File Header", a
// zero byte, the header's length in words, then QDOS header bytes 4-13
// (access, type, dataspace, extra) and maybe more; the file after it.
// { data, info } (info null: no such header, a plain file)
const QDOS_MAGIC = ']!QDOS File Header';
export function qdosFile(bytes) {
    let ok = bytes.length >= 30;
    for (let i = 0; ok && i < 18; i++) ok = bytes[i] === QDOS_MAGIC.charCodeAt(i);
    if (!ok) return { data: bytes, info: null };
    const len = Math.max(bytes[19] * 2, 30);
    return { data: bytes.subarray(len), info: new Uint8Array(bytes.subarray(20, 30)) };
}
export const hasQdosHeader = (bytes) => qdosFile(bytes).info !== null;

// A hard disk (QLWA, for WIN1_) holding loose files: [{name, data}], each
// with its QDOS header if it has one ("dir/name" is saved as dir_name).
// The image, or null when they do not fit (16 MB at most)
export function winOfFiles(files) {
    const total = files.reduce((n, f) => n + f.data.length + 64 + 2048, 0);
    const sectors = Math.min(Math.max(2048, Math.ceil(total * 1.25 / 512) + 256), disk.maxReportedSectors);
    const d = disk.create();
    disk.insertBlankHardDisk(d.win, sectors, 'files.win');
    for (const f of files) {
        const { data, info } = qdosFile(f.data);
        const name = f.name.replace(/[\\/]/g, '_').slice(-36);
        if (!disk.addFile(d.win, name, data, info)) return null;
    }
    return disk.save(d.win).bytes;
}

// What a medium's programs ask of the machine, from its directory and its
// BASIC loaders (boot, *_bas; read(name) gives a file's bytes):
// big: too much for 640K, so 896K, and QSound off (its card sits at $C0000,
// where those 256K are). A program EXEC takes its code and dataspace in one
// piece; a loader that RESPRs room and LBYTES code into it (Wolfenstein's
// wolf_bin) needs that room; a loader that checks RAMTOP (PEEK_L(163868),
// SV_RAMT) against a number past 640K's says so itself.
// pe: it brings the Pointer Environment (ptr_gen), so the mouse is PE's, not
// QIMSI's (a program that can take either, as Lemmings, takes PE then)
export const BIG_PROGRAM = 500 * 1024;
const RAMTOP_640K = 0x20000 + 640 * 1024;
export function mediumNeeds(files, read = null) {
    const byName = new Map(files.map(f => [f.name.toLowerCase(), f]));
    const execNeed = (f) => (f ? f.length + (f.type === 1 ? (f.dataspace || 0) : 0) : 0);
    let need = Math.max(0, ...files.filter(f => f.type === 1).map(execNeed));
    let ramtop = 0;
    const loaders = read ? files.filter(f => f.type === 0 && f.length > 0 && f.length < 32768 &&
        (/^boot/i.test(f.name) || /_bas$|\.bas$/i.test(f.name))) : [];
    for (const l of loaders) {
        const bytes = read(l.name);
        if (!bytes) continue;
        const text = String.fromCharCode(...bytes);
        if (!/^\s*\d+\s+[A-Za-z]/m.test(text)) continue;          // not BASIC text
        let room = 0;
        for (const m of text.matchAll(/RESPR\s*\(\s*(\d+)\s*\)/gi)) room += +m[1];
        // a file named after a device (flp1_, win1_, mdv1_, "..."), its size
        const fileAfter = (re) => [...text.matchAll(re)].map(m => byName.get(m[1].toLowerCase())).filter(Boolean);
        for (const f of fileAfter(/LBYTES\s+"?[a-z]{3}\d_([\w.]+)/gi)) room += f.length;
        for (const f of fileAfter(/EXEC(?:_W)?\s+"?[a-z]{3}\d_([\w.]+)/gi)) room = Math.max(room, execNeed(f));
        need = Math.max(need, room);
        for (const line of text.split(/\r?\n/)) {
            if (!/PEEK_L\s*\(\s*163868\s*\)/i.test(line)) continue;
            for (const m of line.matchAll(/\b(\d{6,7})\b/g)) if (+m[1] > RAMTOP_640K && +m[1] <= 0x100000) ramtop = Math.max(ramtop, +m[1]);
        }
    }
    return { need, ramtop, big: need > BIG_PROGRAM || ramtop > RAMTOP_640K, pe: files.some(f => /^ptr_gen$/i.test(f.name)) };
}

// A file's bytes off a QLAY cartridge (without its 64-byte header), or null
export function mdvFile(bytes, name) {
    const dir = mdvDirectory(bytes);
    if (!dir) return null;
    const blocks = new Map();
    for (let o = 0; o + SECTOR <= bytes.length; o += SECTOR) {
        if (bytes[o + SECTOR_HEADER] !== 0xFF) continue;
        const key = bytes[o + BLOCK_HEADER] * 256 + bytes[o + BLOCK_HEADER + 1];
        if (!blocks.has(key)) blocks.set(key, o + DATA);
    }
    const index = dir.entries.findIndex(f => f.name.toLowerCase() === name.toLowerCase());
    if (index < 0) return null;
    const f = dir.entries[index], file = f.number;
    const all = new Uint8Array(f.length + 64);
    for (let i = 0; i * 512 < all.length; i++) {
        const at = blocks.get(file * 256 + i);
        if (at === undefined) return null;
        all.set(bytes.subarray(at, at + Math.min(512, all.length - i * 512)), i * 512);
    }
    return all.subarray(64);
}

// A medium's directory and a reader for its files: { files, read(name) }
export function mediumContents(kind, bytes) {
    if (kind === 'mdv') {
        const dir = mdvDirectory(bytes);
        return dir ? { files: dir.files, read: (n) => mdvFile(bytes, n) } : null;
    }
    const d = disk.create();
    const state = d[kind];
    if (disk.insert(state, bytes, 'x') !== null) return null;
    return { files: disk.listRoot(state), read: (n) => disk.readFile(state, n) };
}

// The files at the root of a floppy or hard disk image (QL5A/QL5B, QLWA)
export function diskDirectory(kind, bytes) {
    const d = disk.create();
    const state = d[kind];
    if (disk.insert(state, bytes, 'x') !== null) return null;
    return { medium: '', files: disk.listRoot(state) };
}

// What to type to start a medium's program, or '' when it starts by itself
// (mdv1_boot, which the JS ROM runs on its own). dev: 'mdv1_' / 'flp1_' /
// 'win1_'. A file the release names (launch) comes first; else boot, else
// the one BASIC program, else the one program to EXEC_W (more than one of
// either: the first BASIC one, then the first program).
export function launchCommand(dev, files, launch = '') {
    const byName = (n) => files.find(f => f.name.toLowerCase() === n.toLowerCase());
    // EXEC_W, not EXEC: BASIC waits for the program, so the keys are the
    // program's and BASIC's cursor does not blink over it
    const cmd = (f) => (f.type === 1 ? `EXEC_W ${dev}${f.name}` : `LRUN ${dev}${f.name}`);
    if (launch) {
        const f = byName(launch.replace(/^.*[\\/]/, '').replace(/^(mdv|flp|win)\d_/i, ''));
        if (f) return cmd(f);
    }
    const boot = byName('boot');
    if (boot) return dev === 'mdv1_' ? '' : `LRUN ${dev}boot`;
    const progs = files.filter(f => f.type !== 255);
    const basic = progs.filter(f => /_bas$|\.bas$/i.test(f.name));
    if (basic.length) return cmd(basic[0]);
    const exec = progs.filter(f => f.type === 1);
    if (exec.length) return cmd(exec[0]);
    // a BASIC program by another name: data that is not obviously data
    const other = progs.filter(f => !/_(scr|dat|pic|txt|doc|cde|bin|obj|rext|_?asm|c|h)$/i.test(f.name));
    if (other.length) return cmd(other[0]);
    return '';
}
