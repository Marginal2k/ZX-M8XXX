/**
 * ZX-M8XXX - DivMMC
 * @license GPL-3.0
 *
 * 8KB of ROM (esxDOS) and 512KB of RAM in 8KB banks over $0000-$3FFF, and an SD
 * card (core/sdcard.js). The memory side is the DivIDE's programming model:
 *
 *   $E3 write  bit 7 CONMEM: ROM at $0000, the bank at $2000, always writable
 *              bit 6 MAPRAM: bank 3 takes the ROM's place, read-only; can be
 *                    set but not cleared
 *              bits 5-0: the bank at $2000
 *   $E7 write  card select, active low: bit 0 the first card, bit 1 the second
 *   $EB        SPI data
 *
 * The interface pages itself in when the Z80 FETCHES from $0000, $0008, $0038,
 * $0066, $04C6 or $0562 -- after that byte, which still comes from the machine's
 * ROM -- and from $3D00-$3DFF, that byte included. It pages itself out after a
 * fetch from $1FF8-$1FFF. Entry points checked against pico-speccy's DivMMC.h
 * (GPL-3.0, github.com/drewpo28/pico-speccy).
 *
 * Without a ROM, or with it left out (`autoMap` false: the board's jumper), the
 * entry points do nothing and the machine starts as it always does: an SD card
 * controller for programs with a driver of their own. $E3 still pages, and
 * MAPRAM turns the entry points on, bank 3 being the ROM then (DivIDE's rule).
 *
 * cpu.execute() runs an instruction whole, so "after the opcode byte" is done
 * by paging in before the instruction and answering that one address with the
 * byte that was there (`_opAddr`/`_opByte`).
 */

import { SdCard } from './sdcard.js';

export const DIVMMC_ROM_SIZE = 0x2000;
export const DIVMMC_BANKS = 64;
const BANK = 0x2000;

const PORT_CONTROL = 0xE3, PORT_SELECT = 0xE7, PORT_DATA = 0xEB;

export class DivMmc {
    /** `cards`: the two SD slots, shared with a Z-Controller. */
    constructor(cards = [new SdCard(), new SdCard()]) {
        this.rom = null;
        this.autoMap = true;            // the Spectrum's: esxDOS is to run
        this.ram = new Uint8Array(DIVMMC_BANKS * BANK);
        this.cards = cards;
        this.reset();
    }

    loadRom(bytes) {
        if (bytes.length !== DIVMMC_ROM_SIZE) {
            throw new Error(`the DivMMC ROM is 8192 bytes long (esxDOS: ESXMMC.BIN), not ${bytes.length}`);
        }
        this.rom = new Uint8Array(bytes);
    }

    hasRom() { return this.rom !== null; }

    // The RAM keeps its contents, as over the reset button. MAPRAM goes too,
    // which on the board takes the power switch: this Reset stands for both.
    reset() {
        this.control = 0;
        this.conmem = false;
        this.mapram = false;
        this.automap = false;
        this.active = false;
        this._leaving = false;          // the instruction running is an exit point
        this._opAddr = -1;
        this._opByte = 0;
        this._seenPc = -1;
        this._seenCount = -1;
        this.nmiPending = false;
        this._select(0xFF);
    }

    /** Out of the memory map: a snapshot is about to replace the program. */
    pageOut() {
        this.control &= 0x7F;
        this.conmem = this.automap = this._leaving = false;
        this._opAddr = -1;
        this._update();
    }

    get card() { return this.cards[0]; }

    _select(val) {
        this._sel = ~val & 3;
        this.cards.forEach((c, i) => c.select((this._sel & (1 << i)) !== 0));
    }

    _update() { this.active = this.conmem || this.automap; }

    /**
     * Before every instruction. `count` is the CPU's instruction counter: the
     * debugger may ask twice about an instruction that has not run yet, and
     * the second time must change nothing. `readByte` reads the memory as the
     * Z80 sees it now.
     */
    beforeFetch(pc, count, readByte) {
        if (pc === this._seenPc && count === this._seenCount) return;
        this._seenPc = pc;
        this._seenCount = count;
        this._opAddr = -1;
        if (this._leaving) {
            this._leaving = false;
            this.automap = false;
            this._update();
        }
        if (pc >= 0x4000 || (!this.automap && !this.autoMap && !this.mapram)) return;
        if (this.automap) {
            this._leaving = pc >= 0x1FF8 && pc <= 0x1FFF;
        } else if (pc >= 0x3D00 && pc <= 0x3DFF) {
            this.automap = true;
            this._update();
        } else if (pc === 0x0000 || pc === 0x0008 || pc === 0x0038 || pc === 0x0066 ||
                   pc === 0x04C6 || pc === 0x0562) {
            this._opByte = readByte(pc);
            this._opAddr = pc;
            this.automap = true;
            this._update();
        }
    }

    // ---- memory, while `active` ----

    readMemory(addr) {
        if (addr === this._opAddr) return this._opByte;
        if (addr < BANK) {
            if (this.conmem || !this.mapram) return this.rom ? this.rom[addr] : 0xFF;
            return this.ram[3 * BANK + addr];
        }
        return this.ram[(this.control & 0x3F) * BANK + (addr & 0x1FFF)];
    }

    writeMemory(addr, val) {
        if (addr < BANK) return;
        const bank = this.control & 0x3F;
        if (this.mapram && !this.conmem && bank === 3) return;
        this.ram[bank * BANK + (addr & 0x1FFF)] = val;
    }

    // ---- ports: null / false when the port is not ours ----

    portIn(lowByte) {
        if (lowByte === PORT_DATA) {
            return (this._sel & 1 ? this.cards[0].read() : 0xFF) & (this._sel & 2 ? this.cards[1].read() : 0xFF);
        }
        // write-only, and nothing else may answer in their place
        return lowByte === PORT_CONTROL || lowByte === PORT_SELECT ? 0xFF : null;
    }

    portOut(lowByte, val) {
        switch (lowByte) {
            case PORT_CONTROL:
                this.control = val;
                this.conmem = (val & 0x80) !== 0;
                if (val & 0x40) this.mapram = true;
                this._update();
                return true;
            case PORT_SELECT: this._select(val); return true;
            case PORT_DATA:
                this.cards.forEach((c, i) => { if (this._sel & (1 << i)) c.write(val); });
                return true;
        }
        return false;
    }

    // ---- snapshots: the paging and the banks in use; never the card ----

    getState() {
        const banks = [];
        for (let i = 0; i < DIVMMC_BANKS; i++) {
            const b = this.ram.subarray(i * BANK, (i + 1) * BANK);
            if (b.some(v => v !== 0)) banks.push(i);
        }
        const out = new Uint8Array(3 + banks.length * (BANK + 1));
        out[0] = this.control;
        out[1] = (this.mapram ? 1 : 0) | (this.automap ? 2 : 0) | (this._leaving ? 4 : 0);
        out[2] = banks.length;
        banks.forEach((n, i) => {
            const at = 3 + i * (BANK + 1);
            out[at] = n;
            out.set(this.ram.subarray(n * BANK, (n + 1) * BANK), at + 1);
        });
        return out;
    }

    setState(s) {
        if (s.length < 3 || s.length < 3 + s[2] * (BANK + 1)) return;
        this.reset();
        this.ram.fill(0);
        this.control = s[0];
        this.conmem = (s[0] & 0x80) !== 0;
        this.mapram = (s[1] & 1) !== 0;
        this.automap = (s[1] & 2) !== 0 && (this.autoMap || this.mapram);
        this._leaving = (s[1] & 4) !== 0;
        for (let i = 0; i < s[2]; i++) {
            const at = 3 + i * (BANK + 1);
            this.ram.set(s.subarray(at + 1, at + 1 + BANK), (s[at] & 0x3F) * BANK);
        }
        this._update();
    }
}
