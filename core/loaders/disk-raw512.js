/**
 * ZX-M8XXX - raw .img disks of 10 x 512-byte sectors: whose is it?
 * @license GPL-3.0-or-later
 *
 * An .img is a bare sector dump, and five systems cut their tracks the same
 * way: +D / DISCiPLE, Didaktik, and the Timex Sinclair 2068's Oliger, Larken
 * and Aerco. The size says nothing: 409600 bytes is a 40-track double-sided
 * disk of any of them, or an 80-track single-sided one. What does tell them
 * apart is each system's own catalogue.
 *
 * To add a system: an entry in RAW512_SYSTEMS whose `detect(data)` returns the
 * disk's { tracks, sides, step } when the catalogue is certainly its own, else null.
 */

import { OligerLoader } from './disk-oliger.js';
import { LarkenLoader } from './disk-larken.js';
import { AercoLoader } from './disk-aerco.js';

export const RAW512_TRACK = 10 * 512;
const MAX_TRACKS = 84;                      // as far as an 80-track drive's head goes

export const RAW512_SYSTEMS = [
    { id: 'oliger', name: 'Oliger (JLO SAFE)', detect: (data) => OligerLoader.geometry(data) },
    { id: 'larken', name: 'Larken (LKDOS)', detect: (data) => LarkenLoader.geometry(data) },
    { id: 'aerco', name: 'Aerco FD-68', detect: (data) => AercoLoader.geometry(data) },
];

/** The system whose catalogue is on the disk: { id, name, geometry }, or null */
export function detectRaw512(data) {
    for (const { id, name, detect } of RAW512_SYSTEMS) {
        const geometry = detect(data);
        if (geometry) return { id, name, geometry };
    }
    return null;
}

/**
 * The loader whose disk the Explorer shows and edits as it does an MDOS one
 * (explorerInfo, explorerFiles, addFile...; see disk-didaktik.js), or undefined
 */
export const explorerLoader = (data) => [AercoLoader, LarkenLoader].find(l => l.isExplorerDisk(data));

/** An .img the Explorer opens as a disk: a +D's by its size, or one of the systems here by its catalogue */
export const isDiskImg = (data) => data.length === 819200 || data.length === 409600 || !!OligerLoader.geometry(data) || !!explorerLoader(data);

/**
 * Tracks and sides from the size alone, for a disk with no catalogue to ask:
 * one side up to 42 tracks, else two. Null: not a dump of this kind at all.
 */
export function guessRaw512Geometry(size) {
    const count = Math.ceil(size / RAW512_TRACK);
    if (count < 35 || count > 168) return null;
    const sides = count <= 42 ? 1 : 2;
    return { sides, tracks: Math.ceil(count / sides) };
}

/** A sector dump, track by track, both sides of a track in turn (Wd1770's disk) */
export class RawDisk {
    constructor(data, { tracks, sides, step = sides, firstSector = 1, skew = 0, sectorsPerTrack = 10, bytesPerSector = 512 }) {
        this.data = data;
        this.tracks = tracks;
        this.sides = sides;
        this.step = step;           // 5K tracks in the dump per cylinder; 2 on one side: the other is there, empty
        this.sectorsPerTrack = sectorsPerTrack;
        this.bytesPerSector = bytesPerSector;
        this.firstSector = firstSector;
        this.skew = skew;           // places each track's sector 1 is behind the last one's
        this.writeProtected = false;
        this.modified = false;
        this._missing = new Set();  // sectors a FORMAT left out, by their place in the dump
    }

    _place(track, side, n) { return (track * this.step + side) * this.sectorsPerTrack + n; }

    /** Null where the disk, or a dump cut short, has no such sector */
    readSector(track, side, sector) {
        const n = sector - this.firstSector;
        if (track >= this.tracks || side >= this.sides || n < 0 || n >= this.sectorsPerTrack) return null;
        const place = this._place(track, side, n), at = place * this.bytesPerSector;
        return at + this.bytesPerSector <= this.data.length && !this._missing.has(place)
            ? this.data.subarray(at, at + this.bytesPerSector) : null;
    }

    writeSector(track, side, sector, bytes) {
        const to = this.readSector(track, side, sector);
        if (!to) return;
        to.set(bytes);
        this.modified = true;
    }

    /**
     * A track laid down anew, `sectors` as parseTrackStream() gives them. The
     * dump grows with it, by tracks or by the second side; what it cannot hold
     * (another size or number of sectors) reads as not there. Sectors of
     * another size that fill the track exactly are the whole disk's from then
     * on: a FORMAT does every track (RP/M's 5 x 1024 on a 10 x 512 disk).
     */
    formatTrack(track, side, sectors) {
        if (track >= MAX_TRACKS) return;
        const trackBytes = this.sectorsPerTrack * this.bytesPerSector;
        const size0 = sectors.length ? sectors[0].data.length : 0;
        if (size0 !== this.bytesPerSector && size0 * sectors.length === trackBytes &&
            sectors.every(s => s.data.length === size0)) {
            this.sectorsPerTrack = sectors.length;
            this.bytesPerSector = size0;
            this._missing.clear();
        }
        if (side >= this.step) this._addSecondSide(trackBytes);
        this.sides = Math.max(this.sides, side + 1);
        this.tracks = Math.max(this.tracks, track + 1);
        const size = (track + 1) * this.step * trackBytes;
        if (this.data.length < size) {
            const grown = new Uint8Array(size).fill(0xE5);
            grown.set(this.data);
            this.data = grown;
        }
        for (let n = 0; n < this.sectorsPerTrack; n++) {
            const s = sectors.find(f => f.sector === n + this.firstSector && f.cylinder === track &&
                f.data.length === this.bytesPerSector);
            const place = this._place(track, side, n);
            if (!s) { this._missing.add(place); continue; }
            this._missing.delete(place);
            this.data.set(s.data, place * this.bytesPerSector);
        }
        this.modified = true;
    }

    _addSecondSide(trackBytes) {
        const wide = new Uint8Array(this.tracks * 2 * trackBytes).fill(0xE5);
        const n = this.sectorsPerTrack;
        for (let t = 0; t < this.tracks; t++) {
            wide.set(this.data.subarray(t * trackBytes, (t + 1) * trackBytes), t * 2 * trackBytes);
        }
        this._missing = new Set([...this._missing].map(p => p + Math.floor(p / n) * n));
        this.data = wide;
        this.step = 2;
    }

    /** The dump to save; `sides` 1 leaves out the second side of a disk that has two */
    image(sides = this.sides) {
        if (sides === this.sides) return this.data;
        const trackBytes = this.sectorsPerTrack * this.bytesPerSector;
        const out = new Uint8Array(this.tracks * trackBytes);
        for (let t = 0; t < this.tracks; t++) {
            out.set(this.data.subarray(t * 2 * trackBytes, (t * 2 + 1) * trackBytes), t * trackBytes);
        }
        return out;
    }
}
