/**
 * ZX-M8XXX - Oliger 2068 disk interface (JLO SAFE)
 * @license GPL-3.0-or-later
 *
 * John Oliger's boards for the Timex Sinclair 2068, after the SAFE 2.65 source
 * and the user manual:
 *
 *   - Board B: 8KB ROM (SAFE) at $0000-$1FFF and 8KB RAM at $2000-$3FFF, over
 *     whatever the machine has there (HOME, DOCK or EXROM). It pages IN at the
 *     fetch of an instruction from $0008-$000F or $0068-$006F, that instruction
 *     included, and at reset; OUT when a program reads or writes those
 *     addresses as data (SAFE: LD A,($0008)). The NMI button goes through the
 *     machine's $0066, and SAFE has it from $0068.
 *   - Board A: a WD1770 polled by the ROM (INTRQ and DRQ are not used), the low
 *     byte of the port fully decoded: $8F status / command, $9F track,
 *     $AF sector, $BF data. $B7 out: bits 0-3 drives 0-3 (SAFE's MOVE selects
 *     two at once), bit 6 density (0 = double), bit 7 side.
 *
 * The ROM is the author's and not ours to ship: roms/jlo-safe265.rom is SAFESRC.BIN
 * out of his safe265.zip.
 */

import { Wd1770 } from './wd1770.js';

export const OLIGER_ROM_SIZE = 8192;
export const OLIGER_ROM_FILE = 'jlo-safe265.rom';
/** Places a track's sector 1 is behind the previous track's, as SAFE formats */
export const OLIGER_SKEW = 2;

const FDC_PORTS = [0x8F, 0x9F, 0xAF, 0xBF];     // in the order of the WD1770's registers
const SELECT_PORT = 0xB7;

/** Board A by itself: LKDOS O3 drives it from Larken's cartridge (core/larken.js) */
export const oligerDiskBoard = {
    isFdcPort: (low) => FDC_PORTS.includes(low),
    portIn: (fdc, low) => fdc.read(FDC_PORTS.indexOf(low)),
    /** True when the port is the board's */
    portOut(fdc, low, val) {
        if (low === SELECT_PORT) {
            fdc.select(val & 0x0F, val >> 7, !(val & 0x40));
            return true;
        }
        if (!FDC_PORTS.includes(low)) return false;
        fdc.write(FDC_PORTS.indexOf(low), val);
        return true;
    }
};

export class Oliger {
    constructor() {
        this.rom = null;
        this.ram = new Uint8Array(8192);
        this.active = false;
        this.nmiPending = false;                // the button, until SAFE is out of the way
        this.fdc = new Wd1770({ drives: 4 });
        /** Is the CPU reading data now (not fetching, not a debugger looking)? */
        this.isDataRead = () => false;
    }

    loadRom(data) {
        if (data.length !== OLIGER_ROM_SIZE) {
            throw new Error(`JLO SAFE ROM must be 8KB, got ${data.length} bytes`);
        }
        this.rom = new Uint8Array(data);
    }

    hasRom() { return !!this.rom; }

    /** The RAM keeps its contents: SAFE clears it itself */
    reset(active = false) {
        this.active = active;
        this.nmiPending = false;
        this.fdc.reset();
    }

    /** $0008-$000F and $0068-$006F */
    static isSwitch(addr) { return (addr & 0xFFF8) === 0x0008 || (addr & 0xFFF8) === 0x0068; }

    /** Before every instruction */
    beforeFetch(pc) {
        if (!this.active && Oliger.isSwitch(pc)) this.active = true;
    }

    readMemory(addr) {
        const val = addr < 0x2000 ? this.rom[addr] : this.ram[addr - 0x2000];
        if (Oliger.isSwitch(addr) && this.isDataRead()) this.active = false;
        return val;
    }

    writeMemory(addr, val) {
        if (addr >= 0x2000) this.ram[addr - 0x2000] = val;
        else if (Oliger.isSwitch(addr)) this.active = false;
    }

    isFdcPort(low) { return oligerDiskBoard.isFdcPort(low); }

    portIn(low) { return oligerDiskBoard.portIn(this.fdc, low); }

    /** True when the port is the interface's */
    portOut(low, val) { return oligerDiskBoard.portOut(this.fdc, low, val); }
}
