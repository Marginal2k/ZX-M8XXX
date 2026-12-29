/**
 * ZX-M8XXX - Larken disk system (LKDOS)
 * @license GPL-3.0-or-later
 *
 * Larken Electronics' disk interface for the Timex Sinclair 2068, after its
 * schematics, manuals and the commented ROM listing in Sinc-Link 1993-94:
 *
 *   - the LKDOS cartridge: 8KB ROM at $0000-$1FFF and 8KB RAM at $2000-$3FFF,
 *     over whatever the machine has there. It pages IN at the fetch of an
 *     instruction from $0060-$006F, that instruction included, and at power-up;
 *     OUT when a program reads or writes those addresses as data. $0066 is among
 *     them, so the NMI button goes to LKDOS;
 *   - the disk board: A7 = A6 = 0 and A5-A3 pick a device, A0 is not decoded.
 *     $08-$0F out: a latch, bit 0 side, bits 1-4 drives 0-3, bit 5 /DDEN.
 *     $10-$17: a WD1770, A2-A1 its register (16 status / command, 18 track,
 *     20 sector, 22 data). $18-$1F in: a Kempston joystick, left to the
 *     emulator's own. INTRQ and DRQ are not connected, LKDOS polls;
 *   - the RAM disk, a board of its own: up to eight 32KB chips at $8000-$FFFF of
 *     the DOCK bank, one at a time. Ports 0-7 out: bits 0-2 the chip, bit 6 lets
 *     writes through. Batteries keep the contents.
 *
 * The ROM is not ours to ship. L3 is the version for this board; L3F differs in
 * the WD1772's step rates and works too. O3 is the same cartridge for owners of
 * John Oliger's disk board: with it the ports are that board's (core/oliger.js).
 * A3 and R3 are for the Aerco and the Ramex, and are refused.
 */

import { Wd1770 } from './wd1770.js';
import { oligerDiskBoard } from './oliger.js';
import { arrayToBase64 } from './utils.js';

export const LARKEN_ROM_SIZE = 8192;
export const LARKEN_ROM_FILE = 'larken-l3.rom';

const has = (rom, bytes) => {
    for (let i = 0; i <= rom.length - bytes.length; i++) if (bytes.every((b, k) => rom[i + k] === b)) return true;
    return false;
};

/** Larken's own disk board */
const larkenDiskBoard = {
    isFdcPort: (low) => (low & 0xF8) === 0x10,
    portIn: (fdc, low) => fdc.read((low >> 1) & 3),
    /** True when the port is the board's */
    portOut(fdc, low, val) {
        if ((low & 0xF8) === 0x08) {
            fdc.select((val >> 1) & 0x0F, val & 1, !(val & 0x20));
            return true;
        }
        if ((low & 0xF8) !== 0x10) return false;
        fdc.write((low >> 1) & 3, val);
        return true;
    }
};

/** The disk board an LKDOS is written for, by the OUT (n),A it has; null: neither */
function boardOf(rom) {
    const out = (port) => has(rom, [0xD3, port]);
    if (out(0x08) && out(0x10)) return larkenDiskBoard;
    return out(0xB7) && out(0x8F) ? oligerDiskBoard : null;
}

/**
 * The ROM as the Z80 sees it. The cartridge crosses the EPROM's A8 and A9, and
 * the dumps in circulation were read straight off the chip, so in those the
 * second and third page of every 1K are swapped. LKDOS's file name SCREEN.CM
 * is in page 2 of the right order, in page 1 of the chip's.
 */
export function prepareLarkenRom(data) {
    const rom = new Uint8Array(data);
    if (rom.length !== LARKEN_ROM_SIZE) throw new Error(`LKDOS ROM must be 8KB, got ${rom.length} bytes`);
    const name = String.fromCharCode(...rom.subarray(0, 0x400)).indexOf('SCREEN.CM') >> 8;
    if (name !== 1 && name !== 2) throw new Error('not an LKDOS ROM');
    if (!boardOf(rom)) throw new Error('this LKDOS is for another disk board (Aerco or Ramex); L3, L3F or O3 is needed');
    return name === 2 ? rom : rom.map((_, a) => rom[(a & ~0x300) | ((a & 0x100) << 1) | ((a & 0x200) >> 1)]);
}

const CHIP = 0x8000, CHIPS = 8;

/** The 256KB RAM disk. LKDOS calls it drive 4 and formats it with FORMAT "8", */
export class LarkenRamDisk {
    constructor() {
        this.data = new Uint8Array(CHIPS * CHIP).fill(0xFF);    // chip by chip, as port 7 numbers them
        /** The DOCK bank's 8KB chunks, as a cartridge's (Memory.timexDock) */
        this.dock = new Array(8).fill(null);
        for (let i = 4; i < 8; i++) this.dock[i] = { data: null, writable: false };
        this.onChange = null;               // after LKDOS has had a chip open for writing
        this.select(0);
    }

    select(val) {
        const wasOpen = this.dock[4].writable;
        for (let i = 0; i < 4; i++) {
            const at = (val & 7) * CHIP + i * 0x2000;
            this.dock[4 + i].data = this.data.subarray(at, at + 0x2000);
            this.dock[4 + i].writable = !!(val & 0x40);
        }
        if (wasOpen && this.onChange) this.onChange();
    }

    /** The contents as text to keep: base64 of each chip, nothing for one never used */
    toText() {
        return Array.from({ length: CHIPS }, (_, n) => {
            const chip = this.data.subarray(n * CHIP, (n + 1) * CHIP);
            return chip.every(b => b === 0xFF) ? '' : arrayToBase64(chip);
        }).join();
    }

    fromText(text) {
        text.split(',').slice(0, CHIPS).forEach((s, n) => {
            const bytes = atob(s);
            for (let i = 0; i < Math.min(bytes.length, CHIP); i++) this.data[n * CHIP + i] = bytes.charCodeAt(i);
        });
    }
}

export class Larken {
    constructor() {
        this.rom = null;
        this.board = larkenDiskBoard;
        this.ram = new Uint8Array(8192);
        this.active = false;
        this.nmiPending = false;                // the button, until LKDOS is out of the way
        this.fdc = new Wd1770({ drives: 4 });
        this.ramDisk = new LarkenRamDisk();
        /** Is the CPU reading data now (not fetching, not a debugger looking)? */
        this.isDataRead = () => false;
    }

    loadRom(data) {
        this.rom = prepareLarkenRom(data);
        this.board = boardOf(this.rom);
    }

    /** LKDOS O3: the disk board is John Oliger's */
    get onOligerBoard() { return this.board === oligerDiskBoard; }

    hasRom() { return !!this.rom; }

    /** The cartridge's RAM keeps its contents: LKDOS clears it itself */
    reset(active = false) {
        this.active = active;
        this.nmiPending = false;
        this.fdc.reset();
        this.ramDisk.select(0);
    }

    static isSwitch(addr) { return (addr & 0xFFF0) === 0x0060; }

    /** Before every instruction */
    beforeFetch(pc) {
        if (!this.active && Larken.isSwitch(pc)) this.active = true;
    }

    readMemory(addr) {
        const val = addr < 0x2000 ? this.rom[addr] : this.ram[addr - 0x2000];
        if (Larken.isSwitch(addr) && this.isDataRead()) this.active = false;
        return val;
    }

    writeMemory(addr, val) {
        if (addr >= 0x2000) this.ram[addr - 0x2000] = val;
        else if (Larken.isSwitch(addr)) this.active = false;
    }

    isFdcPort(low) { return this.board.isFdcPort(low); }

    portIn(low) { return this.board.portIn(this.fdc, low); }

    /** True when the port is the interface's */
    portOut(low, val) {
        if (low < 0x08) { this.ramDisk.select(val); return true; }   // a board of its own, with either disk board
        return this.board.portOut(this.fdc, low, val);
    }
}
