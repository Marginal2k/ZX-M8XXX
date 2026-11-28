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
        files.push({ name, type: dir[e + 5], length: Math.max(length - 64, 0) });
    }
    return { medium, files };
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
// the one BASIC program, else the one program to EXEC (more than one of
// either: the first BASIC one, then the first program).
export function launchCommand(dev, files, launch = '') {
    const byName = (n) => files.find(f => f.name.toLowerCase() === n.toLowerCase());
    const cmd = (f) => (f.type === 1 ? `EXEC ${dev}${f.name}` : `LRUN ${dev}${f.name}`);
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
