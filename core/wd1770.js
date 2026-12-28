/**
 * ZX-M8XXX - WD1770 / WD1772 floppy controller, timed by the disk's rotation
 * @license GPL-3.0-or-later
 *
 * For interfaces that leave INTRQ and DRQ unconnected and only poll the chip
 * (JLO SAFE here, core/oliger.js), and, as Wd1797 below, for the Aerco FD-68. Their ROMs lean on what the chip does in
 * TIME: SAFE reads a track with one multi-sector command, waits until the
 * sector register moves past the last sector while BUSY is still set, and only
 * then stops the chip. A controller that finishes a command at once drops BUSY
 * there, and the ROM calls it an error. The +D, Opus, Didaktik and Kempston
 * Disc keep their own models (disk-mgt.js, fdd3000.js).
 *
 * After the WD177x-00 datasheet:
 *   - a byte passes every 1/6250 of a revolution, taken or not; one not taken
 *     in time is replaced by the next and sets Lost Data (bit 2);
 *   - spin-up is 6 revolutions if the motor was off and h (bit 3) is 0; the
 *     motor stops 10 revolutions after the last command;
 *   - a missing sector is Record Not Found after 5 revolutions, BUSY until then;
 *   - revolutions are counted by index pulses, so with no disk in the drive a
 *     command that counts them never ends (Force Interrupt ends it);
 *   - Force Interrupt during a command clears BUSY and leaves the other bits;
 *     with none running, the status becomes a Type I one.
 *
 *   - a write asks for its first byte 2 bytes after the ID field and gives up
 *     with Lost Data if none has come by the data field; a later byte that is
 *     late goes to the disk as a zero, with Lost Data;
 *   - Write Track runs from one index pulse to the next; an $F7 is one byte
 *     asked for and two CRC bytes written.
 *
 * What a write leaves is up to the disk: the chip hands it a sector's bytes, or
 * the sectors a formatted track holds, whatever their number, order and size.
 */

import { byteTStates, indexActive, REVOLUTION_MS } from './loaders/disk-rotation.js';
import { TRACK_BYTES_MFM, WT_CRC, parseTrackStream } from './loaders/mfm-track.js';

const BUSY = 0x01, DRQ = 0x02, INDEX = 0x02, LOST = 0x04, TRACK0 = 0x04,
    RNF = 0x10, SPUN_UP = 0x20, PROTECTED = 0x40, MOTOR = 0x80;

const SPIN_UP_REVS = 6, RNF_REVS = 5, MOTOR_OFF_REVS = 10;
const SETTLE_MS = 30;                       // the E flag, and V before it verifies
const STEP_MS = { 1770: [6, 12, 20, 30], 1772: [6, 12, 2, 3] };

// Within a sector's share of the track: its ID field, where a write asks for its
// first byte and where it must have it, and the first data byte
const ID_AT = 16, WRITE_DRQ_AT = 24, WRITE_GATE_AT = 44, DATA_AT = 60;

/** CRC-16-CCITT of an ID field, over the three A1 marks and the FE too */
function idCrc(bytes) {
    let crc = 0xFFFF;
    for (const b of [0xA1, 0xA1, 0xA1, 0xFE, ...bytes]) {
        crc ^= b << 8;
        for (let i = 0; i < 8; i++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xFFFF;
    }
    return crc;
}

/**
 * A disk is anything with `tracks`, `sides`, `sectorsPerTrack`, `firstSector`,
 * `bytesPerSector`, `skew` and `readSector(track, side, sector)` (null: no such
 * sector). To be written it also has `writeSector(track, side, sector, bytes)`
 * and `formatTrack(track, side, sectors)`, the sectors as parseTrackStream()
 * gives them; without those, or with `writeProtected`, it is protected.
 * See RawDisk in core/loaders/disk-raw512.js.
 */
export class Wd1770 {
    constructor({ drives = 4, chip = 1770 } = {}) {
        this.drives = Array.from({ length: drives }, () => ({ disk: null, name: null, head: 0 }));
        this.stepMs = STEP_MS[chip];
        this._now = () => 0;
        this._rev = () => 698880;
        this.reset();
    }

    /** T-states that only grow, and the length of a revolution in them */
    setRotationClock(now, revolution) { this._now = now; this._rev = revolution; }

    reset() {
        this.track = 0; this.sector = 1; this.data = 0;
        this.selected = 0;              // a mask: a board may select several at once
        this.side = 0;
        this.density = true;            // MFM; there is no FM disk to read
        this.motor = false;
        this._bits = 0;                 // status bits latched by the command
        this._type1 = true;             // which meaning the status has
        this._spunUp = false;
        this._in = 1;                   // the last step's direction
        this._due = Infinity; this._then = null;
        this._idleSince = this._now();
    }

    insertDisk(i, disk, name = null) { this.drives[i].disk = disk; this.drives[i].name = name; }
    ejectDisk(i) { this.insertDisk(i, null); }

    select(mask, side, density = true) {
        this._run();
        this.selected = mask; this.side = side; this.density = density;
    }

    get busy() { return (this._bits & BUSY) !== 0; }

    // ---- registers: 0 status / command, 1 track, 2 sector, 3 data ----

    read(reg) {
        this._run();
        switch (reg & 3) {
            case 0: return this._status();
            case 1: return this.track;
            case 2: return this.sector;
        }
        if (!this._type1) this._bits &= ~DRQ;
        return this.data;
    }

    write(reg, val) {
        this._run();
        switch (reg & 3) {
            case 0: this._command(val); break;
            case 1: if (!this.busy) this.track = val; break;
            case 2: if (!this.busy) this.sector = val; break;
            case 3:
                this.data = val;
                if (!this._type1) this._bits &= ~DRQ;
                break;
        }
    }

    static _protected(disk) { return !!disk.writeProtected || !disk.writeSector; }

    _status() {
        let s = this._bits | (this.motor ? MOTOR : 0);
        if (this._type1) {
            const drives = this._selectedDrives();
            if (this._spunUp) s |= SPUN_UP;
            if (drives.some(d => d.head === 0)) s |= TRACK0;
            if (drives.some(d => d.disk)) {
                if (drives.some(d => d.disk && Wd1770._protected(d.disk))) s |= PROTECTED;
                if (this.motor && indexActive(this._now(), this._rev())) s |= INDEX;
            }
        }
        return s;
    }

    _selectedDrives() { return this.drives.filter((d, i) => this.selected & (1 << i)); }

    /** The drive a transfer reads: the lowest selected one with a disk */
    _source() { return this._selectedDrives().find(d => d.disk) || null; }

    // ---- time ----

    _ms(n) { return this._rev() * n / REVOLUTION_MS; }

    _at(t, fn) { this._due = t; this._then = fn; }

    /** Do everything that has come due since the last access */
    _run() {
        const now = this._now();
        while (this._due <= now) {
            const t = this._due, fn = this._then;
            this._due = Infinity; this._then = null;
            fn(t);
        }
        this._idle(now);
    }

    /** The 1770 stops the motor by itself */
    _idle(now) {
        if (this.motor && !this.busy && now - this._idleSince >= MOTOR_OFF_REVS * this._rev()) {
            this.motor = false; this._spunUp = false;
        }
    }

    /** After `n` index pulses; an empty drive gives none */
    _afterRevs(t, n, fn) {
        this._at(t + this._rev(), (t2) => {
            const left = this._source() ? n - 1 : n;
            if (left > 0) this._afterRevs(t2, left, fn); else fn(t2);
        });
    }

    _finish(t, bits = 0) {
        this._bits = (this._bits | bits) & ~BUSY;
        this._idleSince = t;
    }

    // ---- commands ----

    _command(cmd) {
        const now = this._now();
        if ((cmd & 0xF0) === 0xD0) {
            this._due = Infinity; this._then = null;
            if (this.busy) this._bits &= ~BUSY;
            else { this._type1 = true; this._bits = 0; }
            this._idleSince = now;
            return;
        }
        if (this.busy) return;
        this._bits = BUSY;
        this._type1 = !(cmd & 0x80);
        const spinUp = !this.motor && !(cmd & 0x08);
        this.motor = true;
        const go = (t) => {
            this._spunUp = true;
            if (this._type1) this._typeI(cmd, t);
            else if (cmd & 0x04) this._at(t + this._ms(SETTLE_MS), (t2) => this._transfer(cmd, t2));
            else this._transfer(cmd, t);
        };
        if (spinUp) { this._spunUp = false; this._afterRevs(now, SPIN_UP_REVS, go); }
        else go(now);
    }

    _typeI(cmd, t) {
        const step = this._ms(this.stepMs[cmd & 3]);
        const move = (dir) => {
            this._in = dir;
            for (const d of this._selectedDrives()) d.head = Math.max(0, Math.min(255, d.head + dir));
        };
        const kind = cmd >> 5;
        if (kind === 0) {
            const restore = !(cmd & 0x10);
            if (restore) { this.track = 0xFF; this.data = 0; }
            const next = (t1) => {
                const home = this._selectedDrives().some(d => d.head === 0);
                if (restore && home) this.track = 0;
                if (this.track === this.data) { this._verify(cmd, t1); return; }
                const dir = this.data > this.track ? 1 : -1;
                this.track = (this.track + dir) & 0xFF;
                if (dir > 0 || !home) move(dir);
                this._at(t1 + step, next);
            };
            next(t);
            return;
        }
        const dir = kind === 1 ? this._in : kind === 2 ? 1 : -1;
        if (cmd & 0x10) this.track = (this.track + dir) & 0xFF;
        move(dir);
        this._at(t + step, (t1) => this._verify(cmd, t1));
    }

    _verify(cmd, t) {
        if (!(cmd & 0x04)) { this._finish(t); return; }
        this._at(t + this._ms(SETTLE_MS), (t1) => {
            const id = this._nextId(t1);
            if (id && id.track === this.track) this._at(id.end, (t2) => this._finish(t2));
            else this._afterRevs(t1, RNF_REVS, (t2) => this._finish(t2, RNF));
        });
    }

    _transfer(cmd, t) {
        const source = this._source();
        const writes = (cmd & 0xE0) === 0xA0 || (cmd & 0xF0) === 0xF0;
        if (writes && source && Wd1770._protected(source.disk)) { this._finish(t, PROTECTED); return; }
        switch (cmd & 0xF0) {
            case 0x80: case 0x90: this._readSector(!!(cmd & 0x10), t); return;
            case 0xC0: this._readAddress(t); return;
            case 0xE0: this._readTrack(t); return;
            case 0xF0: this._writeTrack(t); return;
            default: this._writeSector(!!(cmd & 0x10), t);
        }
    }

    // ---- the track under the head ----

    /** What the head can read: { drive, disk }, or null */
    _track() {
        const drive = this._source();
        return drive && this.density && drive.head < drive.disk.tracks && this.side < drive.disk.sides
            ? { drive, disk: drive.disk } : null;
    }

    /** The sector number at each place round the track */
    _sectorAt(disk, head, slot) {
        const n = disk.sectorsPerTrack;
        return (((slot - disk.skew * head) % n) + n) % n + disk.firstSector;
    }

    /** When byte `offset` of place `slot` next passes the head, after `t` */
    _whenAt(disk, slot, offset, t) {
        const rev = this._rev();
        const at = (slot * TRACK_BYTES_MFM / disk.sectorsPerTrack + offset) * byteTStates(rev);
        return Math.ceil((t - at) / rev) * rev + at;
    }

    /** When byte `offset` of a sector passes, its whole ID field having passed after `t` too */
    _afterId(disk, slot, offset, t) {
        return this._whenAt(disk, slot, ID_AT, t) + (offset - ID_AT) * byteTStates(this._rev());
    }

    /** The next ID field to come round */
    _nextId(t) {
        const under = this._track();
        if (!under) return null;
        const { disk, drive } = under;
        let best = null;
        for (let slot = 0; slot < disk.sectorsPerTrack; slot++) {
            const sector = this._sectorAt(disk, drive.head, slot);
            if (!disk.readSector(drive.head, this.side, sector)) continue;
            const start = this._whenAt(disk, slot, ID_AT, t);
            if (!best || start < best.start) best = { start, sector };
        }
        if (!best) return null;
        return { ...best, track: drive.head, side: this.side, end: best.start + 6 * byteTStates(this._rev()),
            size: Math.log2(disk.bytesPerSector / 128) };
    }

    /**
     * Hand `bytes` over as they pass; `done` comes `tail` bytes after the last.
     * A sector's tail is its CRC: a ROM that has just taken the last byte has
     * that long to read the sector register before it moves on.
     */
    _stream(bytes, start, tail, done) {
        const byteT = byteTStates(this._rev());
        const next = (i) => this._at(start + (i < bytes.length ? i + 1 : i + tail) * byteT, (t) => {
            if (i === bytes.length) { done(t); return; }
            if (this._bits & DRQ) this._bits |= LOST;
            this.data = bytes[i];
            this._bits |= DRQ;
            next(i + 1);
        });
        next(0);
    }

    /** The sector the registers name: { disk, head, slot, bytes }; null: not on this track */
    _wanted() {
        const under = this._track();
        if (!under) return null;
        const { disk, drive: { head } } = under;
        const bytes = this.track === head && disk.readSector(head, this.side, this.sector);
        if (!bytes) return null;
        let slot = 0;
        while (this._sectorAt(disk, head, slot) !== this.sector) slot++;
        return { disk, head, slot, bytes };
    }

    _notFound(t) { this._afterRevs(t, RNF_REVS, (t1) => this._finish(t1, RNF)); }

    _readSector(multi, t) {
        const found = this._wanted();
        if (!found) { this._notFound(t); return; }
        const { disk, slot, bytes } = found;
        this._stream(bytes, this._afterId(disk, slot, DATA_AT, t), 2, (t1) => {
            if (!multi) { this._finish(t1); return; }
            this.sector = (this.sector + 1) & 0xFF;
            this._readSector(true, t1);
        });
    }

    /** The byte the head writes now: the data register, or a zero if none came */
    _takeByte() {
        if (!(this._bits & DRQ)) return this.data;
        this._bits |= LOST;
        return 0;
    }

    _writeSector(multi, t) {
        const found = this._wanted();
        if (!found) { this._notFound(t); return; }
        const { disk, head, slot, bytes: { length } } = found;
        const { side, sector } = this;
        const byteT = byteTStates(this._rev());
        const askAt = this._afterId(disk, slot, WRITE_DRQ_AT, t);
        const dataAt = askAt + (DATA_AT - WRITE_DRQ_AT) * byteT;
        const bytes = new Uint8Array(length);
        const next = (i) => this._at(dataAt + i * byteT, (t1) => {
            bytes[i] = this._takeByte();
            if (i + 1 < length) { this._bits |= DRQ; next(i + 1); return; }
            // the byte itself and its CRC still have to pass
            this._at(t1 + 3 * byteT, (t2) => {
                disk.writeSector(head, side, sector, bytes);
                if (!multi) { this._finish(t2); return; }
                this.sector = (this.sector + 1) & 0xFF;
                this._writeSector(true, t2);
            });
        });
        this._at(askAt, () => {
            this._bits |= DRQ;
            this._at(askAt + (WRITE_GATE_AT - WRITE_DRQ_AT) * byteT, (t1) => {
                if (this._bits & DRQ) this._finish(t1, LOST); else next(0);
            });
        });
    }

    _writeTrack(t) {
        const begin = (t1) => {
            const source = this._source();
            if (!source) { this._afterRevs(t1, 1, begin); return; }
            if (this._bits & DRQ) { this._finish(t1, LOST); return; }
            const { disk, head } = source, { side } = this;
            const byteT = byteTStates(this._rev()), stream = [];
            const next = (at) => {
                if (at >= TRACK_BYTES_MFM) {
                    this._at(t1 + TRACK_BYTES_MFM * byteT, (t2) => {
                        disk.formatTrack(head, side, parseTrackStream(Uint8Array.from(stream)).sectors);
                        this._bits &= ~DRQ;
                        this._finish(t2);
                    });
                    return;
                }
                this._at(t1 + at * byteT, () => {
                    const b = this._takeByte();
                    stream.push(b);
                    this._bits |= DRQ;
                    next(at + (b === WT_CRC ? 2 : 1));
                });
            };
            next(0);
        };
        // The first byte is wanted by the index. The chip takes a moment to ask: with
        // DRQ on /NMI (Aerco) the program is still in the routine that sent the command
        const rev = this._rev(), byteT = byteTStates(rev);
        this._at(t + byteT, (t1) => {
            this._bits |= DRQ;
            this._at(Math.ceil((t1 + 3 * byteT) / rev) * rev, begin);
        });
    }

    _readAddress(t) {
        const id = this._nextId(t);
        if (!id) { this._notFound(t); return; }
        const field = [id.track, id.side, id.sector, id.size];
        const crc = idCrc(field);
        this._stream([...field, crc >> 8, crc & 0xFF], id.start, 0, (t1) => {
            this.sector = id.track;             // the chip leaves the track there
            this._finish(t1);
        });
    }

    /** A revolution from the index: gaps, marks, IDs and data (its CRC left as gap) */
    _readTrack(t) {
        const raw = new Uint8Array(TRACK_BYTES_MFM).fill(0x4E);
        const under = this._track();
        if (under) {
            const { disk, drive } = under;
            const size = Math.log2(disk.bytesPerSector / 128);
            for (let slot = 0; slot < disk.sectorsPerTrack; slot++) {
                const sector = this._sectorAt(disk, drive.head, slot);
                const bytes = disk.readSector(drive.head, this.side, sector);
                if (!bytes) continue;
                const base = Math.floor(slot * TRACK_BYTES_MFM / disk.sectorsPerTrack);
                const id = [drive.head, this.side, sector, size], crc = idCrc(id);
                raw.set([0xA1, 0xA1, 0xA1, 0xFE, ...id, crc >> 8, crc & 0xFF], base + ID_AT - 4);
                raw.set([0xA1, 0xA1, 0xA1, 0xFB], base + DATA_AT - 4);
                raw.set(bytes, base + DATA_AT);
            }
        }
        if (!this._source()) { this._afterRevs(t, 1, (t1) => this._readTrack(t1)); return; }
        const rev = this._rev();
        this._stream(raw, Math.floor(t / rev) * rev + rev, 0, (t1) => this._finish(t1));
    }
}

/**
 * WD1797, as the Aerco FD-68 has it (core/aerco.js). What differs from the 1770:
 *   - no motor of its own: the board turns it, and that line is READY too. Status
 *     bit 7 is Not Ready, and a Type II or III command then ends at once;
 *   - bit 1 of a Type II or III command is the side (the SSO pin);
 *   - bit 3 of a Type II command says how the ID's length code is read. Everything
 *     here sets it (the IBM lengths), so it is not looked at;
 *   - h of a Type I command loads the head and says nothing of a spin-up.
 */
export class Wd1797 extends Wd1770 {
    reset() { super.reset(); this._drq = false; }

    /** The board's motor line, READY on the chip */
    setMotor(on) { this._run(); this.motor = on; }

    _idle() {}

    _status() { return super._status() ^ MOTOR; }

    _command(cmd) {
        if (this.busy || (cmd & 0xF0) === 0xD0) { super._command(cmd); return; }
        const now = this._now();
        this._bits = BUSY;
        this._type1 = !(cmd & 0x80);
        if (this._type1) {
            this._spunUp = !!(cmd & 0x0C);          // head loaded
            this._typeI(cmd, now);
            return;
        }
        if (!this.motor) { this._finish(now); return; }
        this.side = (cmd >> 1) & 1;
        if (cmd & 0x04) this._at(now + this._ms(SETTLE_MS), (t) => this._transfer(cmd, t));
        else this._transfer(cmd, now);
    }

    /** For a board with DRQ on the CPU's /NMI, after every instruction: has DRQ just risen? */
    drqRose() {
        if (this._due <= this._now()) this._run();
        const drq = !this._type1 && (this._bits & DRQ) !== 0;
        const rose = drq && !this._drq;
        this._drq = drq;
        return rose;
    }
}
