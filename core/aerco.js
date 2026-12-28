/**
 * ZX-M8XXX - Aerco FD-68, a floppy interface for the Timex Sinclair 2068
 * @license GPL-3.0-or-later
 *
 * After Aerco's own schematics and manual (archive.org, "aerco") and the disk
 * driver of its RP/M:
 *
 *   - Ports: A5 = 0 and A12-A10 pick the part, no other line is looked at.
 *     $ECDF out: the latch; $F0DF / $F1DF / $F2DF / $F3DF: a WD1797's status or
 *     command, track, sector and data.
 *   - The latch: bits 0-3 drives A-D; 4 the data separator; 5 the motor, READY
 *     too; 6 density (0 = MFM); 7 what the first 8KB of the DOCK bank are:
 *     0 the EPROM, 1 RAM. Reset clears it. Reading the port sets every bit.
 *   - 64KB of RAM are the whole DOCK bank, so a cartridge is not seen.
 *   - DRQ pulls /NMI. The schematics leave that line out; RP/M's driver has only
 *     INI / INC B / RETN at $0066 to take the bytes with. INTRQ is not used.
 *
 * No dump of Aerco's EPROM (its disk BASIC) has been found. In its place there
 * is a small loader of our own, core/aerco-boot.js: enough to start RP/M.
 */

import { Wd1797 } from './wd1770.js';
import { aercoBootRom } from './aerco-boot.js';

export const AERCO_ROM_SIZE = 8192;
export const AERCO_ROM_FILE = 'aerco-fd68.rom';

const CHUNK = 8192;
const PART_LATCH = 3, PART_FDC = 4;

export class Aerco {
    constructor() {
        this.ram = new Uint8Array(8 * CHUNK);
        this.fdc = new Wd1797({ drives: 4 });
        this._ramChunks = Array.from({ length: 8 }, (_, i) =>
            ({ data: this.ram.subarray(i * CHUNK, (i + 1) * CHUNK), writable: true }));
        /** The DOCK bank as Memory.timexDock has it; its first chunk follows the latch */
        this.dock = this._ramChunks.slice();
        this.unloadRom();
        this.reset();
    }

    loadRom(data) {
        if (data.length !== AERCO_ROM_SIZE) {
            throw new Error(`Aerco FD-68 EPROM must be 8KB, got ${data.length} bytes`);
        }
        this._setRom(Uint8Array.from(data), true);
    }

    /** Back to our own loader */
    unloadRom() { this._setRom(aercoBootRom(), false); }

    _setRom(data, own) {
        this._romChunk = { data, writable: false };
        this.hasOwnRom = own;               // Aerco's EPROM, not our loader
        this._setLatch(this.latch || 0);
    }

    reset() {
        this.fdc.reset();
        this._setLatch(0);
    }

    _setLatch(val) {
        this.latch = val;
        this.dock[0] = val & 0x80 ? this._ramChunks[0] : this._romChunk;
        this.fdc.select(val & 0x0F, this.fdc.side, !(val & 0x40));
        this.fdc.setMotor(!!(val & 0x20));
    }

    static _part(port) { return port & 0x20 ? -1 : (port >> 10) & 7; }

    /** Null: not a port of this board */
    portIn(port) {
        const part = Aerco._part(port);
        if (part === PART_FDC) return this.fdc.read(port >> 8);
        if (part !== PART_LATCH) return null;
        this._setLatch(0xFF);
        return 0xFF;
    }

    /** True when the port is the board's */
    portOut(port, val) {
        const part = Aerco._part(port);
        if (part === PART_FDC) this.fdc.write(port >> 8, val);
        else if (part === PART_LATCH) this._setLatch(val);
        else return false;
        return true;
    }
}
