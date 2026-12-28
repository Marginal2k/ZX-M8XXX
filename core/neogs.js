/**
 * ZX-M8XXX - NeoGS
 * @license GPL-3.0-or-later
 *
 * NeoGS (NedoPC) is the General Sound made anew: a Z80 at 10, 12, 20 or
 * 24 MHz, 2 or 4MB of RAM, 512KB of flash, eight channels, and a DMA that
 * lets the Spectrum read and write the card's RAM through $0000-$3FFF.
 *
 * The behaviour was learnt from NedoPC's own FPGA sources (Verilog, as
 * mirrored at github.com/tslabs/neogs, which carry no licence file) and
 * checked against the accounts of unreal-ng and pico-speccy (both GPL-3.0
 * with no "or later"). This is a fresh implementation: no code or text of
 * theirs is here.
 *
 * It has the interface of core/gs.js, so that Spectrum can hold either.
 *
 * Card memory: four 16KB windows, each with its page register. With NOROM = 0
 * windows 0, 2 and 3 show the flash and window 1 the RAM; with NOROM = 1 all
 * four show RAM. A read from $6000-$7FFF loads a channel's DAC (A9-A8 pick
 * one of four, A10-A8 one of eight).
 *
 * Card ports (A7-A6 = 0, A5-A0 decoded):
 *   $00 MPAG   $10 MPAGEX  $20-$23 page of each window
 *   $01 in command, out LED   $02 in data    $03 out data   $04 in status
 *   $05 clears the command bit   $06-$09, $16-$19 volumes 1-4, 5-8
 *   $0A data bit = NOT page bit 0 of window 2   $0B command bit = volume 4 bit 5
 *   $0C interrupt enable   $0D interrupt requests   $0E timer rate
 *   $0F GSCFG0: 0 NOROM, 1 RAMRO, 2 8CHANS, 3 EXPAG, 5-4 clock, 6 PAN4CH, 7 INV7B
 *   $11-$15 the SD card and the MP3 chip   $1B-$1F DMA
 *
 * Not emulated: the SD slot (it reads as empty), the MP3 decoder and the two
 * DMA modules that serve them, and programming the flash.
 *
 * ZX DMA (module 1), while bit 7 of its $1F is set: a Spectrum read from
 * $0000-$3FFF with ROM paged there returns a byte of the card's RAM, a write
 * stores one, and the address moves on by one each time. A read gets the byte
 * fetched by the read BEFORE it, so the first one is to be thrown away.
 */

import { Z80 } from './z80.js';

export const NEOGS_ROM_SIZE = 524288;
export const NEOGS_RAM_SIZES = { 2048: 2097152, 4096: 4194304 };

const PAGE = 16384;
// By GSCFG0 bits 5-4: the Z80's clock, and one of its cycles in fifths of a
// crystal period (24, 12, 20 and 10 MHz)
const CLOCKS = [24000000, 12000000, 20000000, 10000000];
const FIFTHS = [5, 10, 6, 12];
// The timer: 24 MHz / 5 / 128 = 37500 Hz, whatever the Z80's clock
const TICK = 640 * 5;
const RATE_SHIFT = [0, 1, 2, 3, 4, 6, 8, 10];
const VECTORS = [0xFF, 0xF7, 0xEF];     // timer, SD DMA, MP3 DMA

const NOROM = 0x01, RAMRO = 0x02, CH8 = 0x04, EXPAG = 0x08, PAN4 = 0x40, INV7B = 0x80;
const DMA_ZX = 1;

// The card's clocks from the end of a Spectrum access until its byte is moved,
// and those its Z80 loses to it. Counted from the FPGA sources (synchronisers,
// bus request, two clocks for the byte), not measured on a board.
const DMA_READ_CLOCKS = 8, DMA_WRITE_CLOCKS = 5, DMA_STALL_CLOCKS = 6;
// The DMA sequencer passes 21 address bits: the lower 2MB even on a 4MB card
const DMA_MASK = 0x1FFFFF;
// How long $0000-$3FFF stays watched after the Spectrum used the card's ports:
// a program may start reading without polling the card first
const WATCH_FRAMES = 3;

const DC_STEP = 1 / 1200;               // output capacitors: about 5 Hz at 37.5 kHz

const CPU_FIELDS = ['a', 'f', 'b', 'c', 'd', 'e', 'h', 'l', 'a_', 'f_', 'b_', 'c_', 'd_', 'e_', 'h_', 'l_',
    'ix', 'iy', 'sp', 'pc', 'i', 'r', 'r7', 'im', 'iff1', 'iff2', 'halted', 'eiPending', 'memptr', 'q', 'lastQ'];
const FIELDS = ['cmd', 'dataIn', 'dataOut', 'status', 'cfg', 'intEna', 'intReq', 'rate', 'sctrl', 'led',
    'dmaMod', 'dmaLatch', '_acc', '_ticks', '_nmiPending'];

export class NeoGS {
    constructor(ramKB = 2048) {
        this.isNeo = true;
        this.rom = null;
        this.specClock = 3500000;
        this.hostMul = 1;               // the Spectrum's turbo
        this.pg = new Uint8Array(4);
        this.vol = new Uint8Array(8);
        this.ch = new Uint8Array(8);
        this.dmaRegs = new Uint8Array(12);      // HAD, MAD, LAD, CST of ZX, SD, MP3
        this._arr = [null, null, null, null];   // what each window shows
        this._off = [0, 0, 0, 0];
        this._wr = [false, false, false, false];
        this._none = new Uint8Array(PAGE).fill(0xFF);
        const self = this;
        this.cpu = new Z80({
            read(addr) { return self._read(addr); },
            write(addr, val) { self._write(addr, val); }
        });
        this.cpu.portRead = (port) => this._in(port & 0xFF);
        this.cpu.portWrite = (port, val) => this._out(port & 0xFF, val);
        this.cpu.intVector = () => this._acknowledge();
        this.setRamSize(ramKB);
        this.reset();
    }

    setRamSize(kb) {
        this.ramKB = NEOGS_RAM_SIZES[kb] ? kb : 2048;
        this.ram = new Uint8Array(NEOGS_RAM_SIZES[this.ramKB]);
        this._map();
    }

    loadRom(data) {
        if (data.length !== NEOGS_ROM_SIZE) throw new Error(`NeoGS ROM must be 512KB, got ${data.length} bytes`);
        this.rom = new Uint8Array(data);
        this._map();
    }

    hasRom() { return !!this.rom; }

    /** The card's own reset ($33): the mailbox, volumes, samples, DMA addresses and pages 2-3 stay */
    resetCard() {
        this.cpu.reset();
        this.cpu.eiPending = false;
        this.cfg = 0x30;                // flash, 10 MHz
        this.pg[0] = 0; this.pg[1] = 3;
        this.intEna = 1; this.intReq = 0;
        this.rate = 0;
        this.sctrl = 0x0B;
        this.led = false;
        this.dmaMod = 0;
        this.dmaRegs[3] = this.dmaRegs[7] = this.dmaRegs[11] = 0;
        this._pending = 0;
        this._nmiPending = false;
        this._map();
    }

    /** Power-on */
    reset() {
        this.pg.fill(0);
        this.vol.fill(0);
        this.ch.fill(0x80);
        this.dmaRegs.fill(0);
        this.dmaLatch = 0xFF;
        this._acc = 0; this._ticks = 0;
        this._dcL = this._dcR = 0;
        this.cmd = 0; this.dataIn = 0; this.dataOut = 0;
        this.status = 0x7E;
        this.t = 0;                     // in Spectrum T-states of this frame
        this._ended = false;
        this._watch = 0;
        this._base = -1; this._last = 0; // the Spectrum's place inside its instruction
        this._doneT = 0;
        this.changes = [];
        this.level = [0, 0];
        this.startLevel = [0, 0];
        this.resetCard();
    }

    /**
     * The Spectrum's reset. The board takes it through jumper J1, here fitted:
     * without it a DMA left running hides the ROM, and the Spectrum never
     * starts. The firmware is back in 0.17 s; it has no RAM test to sit through.
     */
    hostReset() {
        this.t = 0; this._ended = false; this.changes = [];
        this._base = -1; this._last = 0; this._doneT = 0; this._watch = 0;
        this.resetCard();
    }

    get clock() { return CLOCKS[(this.cfg >> 4) & 3]; }

    // ---- memory ----
    _map() {
        const norom = (this.cfg & NOROM) !== 0, mask = this.ram.length - 1;
        for (let w = 0; w < 4; w++) {
            const page = this.pg[w];
            if (norom || w === 1) {
                this._arr[w] = this.ram;
                this._off[w] = (page * PAGE) & mask;
                // RAMRO guards pages 0, 1, 128 and 129, in any window
                this._wr[w] = !(norom && (this.cfg & RAMRO) && (page & 0x7E) === 0);
            } else {
                this._arr[w] = this.rom || this._none;
                this._off[w] = this.rom ? (page & 31) * PAGE : 0;
                this._wr[w] = false;
            }
        }
    }

    _read(addr) {
        const w = addr >> 14;
        const v = this._arr[w][this._off[w] + (addr & 0x3FFF)];
        if ((addr & 0xE000) === 0x6000) this.ch[(addr >> 8) & ((this.cfg & CH8) ? 7 : 3)] = v;
        return v;
    }

    _write(addr, val) {
        const w = addr >> 14;
        if (this._wr[w]) this.ram[this._off[w] + (addr & 0x3FFF)] = val;
    }

    // ---- the card's ports ----
    _in(port) {
        switch (port) {
            case 0x01: return this.cmd;
            case 0x02: this.status &= 0x7F; return this.dataIn;
            case 0x04: return this.status;
            case 0x05: case 0x0A: case 0x0B: this._flags(port); return 0xFF;
            case 0x0D: return this.intReq;
            case 0x0F: return this.cfg;
            case 0x11: return this.sctrl;
            // no card in the slot, both serial ports ready
            case 0x12: return 0x0F;
            case 0x1B: return this.dmaMod;
            case 0x1C: case 0x1D: case 0x1E: case 0x1F: {
                if (!this.dmaMod) return 0xFF;
                const v = this.dmaRegs[(this.dmaMod - 1) * 4 + (port & 3)];
                return port === 0x1F ? (v | 0x7F) : v;
            }
        }
        return 0xFF;
    }

    _out(port, val) {
        switch (port) {
            case 0x00:
                if (this.cfg & EXPAG) this.pg[2] = (val << 1) | (val >> 7);
                else { this.pg[2] = val << 1; this.pg[3] = (val << 1) | 1; }
                this._map();
                break;
            case 0x10:
                if (this.cfg & EXPAG) { this.pg[3] = (val << 1) | (val >> 7); this._map(); }
                break;
            case 0x20: case 0x21: case 0x22: case 0x23:
                this.pg[port & 3] = val; this._map();
                break;
            case 0x01: this.led = !(val & 1); break;
            case 0x03: this.dataOut = val; this.status |= 0x80; break;
            case 0x05: case 0x0A: case 0x0B: this._flags(port); break;
            case 0x06: case 0x07: case 0x08: case 0x09: this.vol[port - 0x06] = val & 0x3F; break;
            case 0x16: case 0x17: case 0x18: case 0x19: this.vol[port - 0x12] = val & 0x3F; break;
            case 0x0C: if (val & 0x80) this.intEna |= val & 7; else this.intEna &= ~val & 7; break;
            case 0x0D: if (val & 0x80) this.intReq |= val & 7; else this.intReq &= ~val & 7; break;
            case 0x0E: {
                // The rate picks a bit of a counter whose fall is the request:
                // moving from a set bit to a clear one falls too
                const was = this._rateBit();
                this.rate = val & 7;
                if (was && !this._rateBit()) this.intReq |= 1;
                break;
            }
            case 0x0F: this.cfg = val; this._map(); break;
            case 0x11: if (val & 0x80) this.sctrl |= val & 0x3F; else this.sctrl &= ~val & 0x3F; break;
            case 0x1B: this.dmaMod = val & 3; break;
            case 0x1C: case 0x1D: case 0x1E: case 0x1F:
                if (!this.dmaMod) break;
                this.dmaRegs[(this.dmaMod - 1) * 4 + (port & 3)] =
                    port === 0x1C ? val & 0x3F : port === 0x1F ? val & 0x80 : val;
                if (port === 0x1F && this.dmaMod === DMA_ZX && !(val & 0x80)) this._pending = 0;
                break;
            case 0x80:                  // the FPGA loads again: a cold start
                this.resetCard();
                break;
        }
    }

    _flags(port) {
        if (port === 0x05) this.status &= 0xFE;
        else if (port === 0x0A) this.status = (this.status & 0x7F) | ((this.pg[2] & 1) ? 0 : 0x80);
        else this.status = (this.status & 0xFE) | ((this.vol[3] >> 5) & 1);
    }

    // ---- timer, interrupts, sound ----
    _rateBit() {
        const count = this._ticks * 128 + Math.floor(this._acc * 128 / TICK);
        return (count >> (6 + RATE_SHIFT[this.rate])) & 1;
    }

    // What the Z80 finds on the bus at the acknowledge; it clears that request
    _acknowledge() {
        const req = this.intReq & this.intEna;
        const n = (req & 1) ? 0 : (req & 2) ? 1 : 2;
        this.intReq &= ~(1 << n);
        return VECTORS[n];
    }

    // 37500 times a second: the timer, and a new pair of samples for the DAC
    _tick() {
        this._ticks = (this._ticks + 1) & 0x3FF;
        if ((this._ticks & ((1 << RATE_SHIFT[this.rate]) - 1)) === 0) this.intReq |= 1;

        const flip = (this.cfg & INV7B) ? 0x80 : 0, ch = this.ch, vol = this.vol;
        const s = (c, v) => ((ch[c] ^ flip) - 0x80) * vol[v];
        let l, r;
        if (this.cfg & CH8) {
            l = s(0, 0) + s(1, 1) + s(4, 4) + s(5, 5);
            r = s(2, 2) + s(3, 3) + s(6, 6) + s(7, 7);
        } else if (this.cfg & PAN4) {
            l = s(0, 0) + s(1, 1) + s(2, 4) + s(3, 5);
            r = s(0, 2) + s(1, 3) + s(2, 6) + s(3, 7);
        } else {
            l = 2 * (s(0, 0) + s(1, 1));
            r = 2 * (s(2, 2) + s(3, 3));
        }
        l /= 4 * 128 * 63; r /= 4 * 128 * 63;
        // The output is AC-coupled: a channel left standing at a level fades
        this._dcL += (l - this._dcL) * DC_STEP;
        this._dcR += (r - this._dcR) * DC_STEP;
        l -= this._dcL; r -= this._dcR;
        if (Math.abs(l - this.level[0]) > 1e-4 || Math.abs(r - this.level[1]) > 1e-4) {
            this.level = [l, r];
            this.changes.push({ t: this.t, l, r });
        }
    }

    // `cycles` of the Z80's clock have gone by
    _advance(cycles) {
        const c = (this.cfg >> 4) & 3;
        this.t += cycles * this.specClock / CLOCKS[c];
        this._acc += cycles * FIFTHS[c];
        while (this._acc >= TICK) { this._acc -= TICK; this._tick(); }
    }

    /** Run the card until Spectrum frame T-state `specT` */
    syncTo(specT) {
        if (!this.rom) { this.t = Math.max(this.t, specT); return; }
        const cpu = this.cpu;
        while (this.t < specT) {
            const before = cpu.tStates;
            if (this._nmiPending && !cpu.eiPending) {
                this._nmiPending = false;
                cpu.tStates += cpu.nmi();
            } else if ((this.intReq & this.intEna) && cpu.iff1 && !cpu.eiPending) {
                const vector = VECTORS[(this.intReq & this.intEna & 1) ? 0 : (this.intReq & this.intEna & 2) ? 1 : 2];
                const im0 = cpu.im === 0;
                cpu.tStates += cpu.interrupt();
                if (im0) cpu.pc = cpu.memptr = vector & 0x38;   // the byte is an RST
            } else if (cpu.halted) {
                if (cpu.eiPending) { cpu.eiPending = false; cpu.iff1 = cpu.iff2 = true; }
                // Nothing happens before the next tick: go there in one step
                const c = (this.cfg >> 4) & 3;
                const toTick = (TICK - this._acc) / FIFTHS[c];
                const toEnd = (specT - this.t) * CLOCKS[c] / this.specClock;
                const n = Math.max(1, Math.ceil(Math.min(toTick, toEnd) / 4));
                cpu.tStates += 4 * n;
                cpu.r = (cpu.r + n) & 0x7F;
            } else {
                cpu.execute();
            }
            this._advance(cpu.tStates - before);
            if (cpu.tStates > 0x40000000) cpu.tStates = 0;
        }
    }

    endFrame(frameT) {
        this.syncTo(frameT);
        this._ended = true;
    }

    beginFrame(frameT) {
        if (this._ended) {
            this.t -= frameT; this._doneT -= frameT; this._last -= frameT; this._base = -1;
            this._ended = false;
        }
        if (this._watch > 0) this._watch--;
        this.changes = [];
        this.startLevel = this.level.slice();
    }

    // ---- Spectrum side: ports (the caller syncs first) ----
    isPort(port) { return (port & 0xF7) === 0xB3; }

    /** Port $33: bits 7-5 exactly 100 reset, 010 NMI, 001 LED */
    control(val) {
        this._watch = WATCH_FRAMES;
        switch (val >> 5) {
            case 4: this.resetCard(); break;
            case 2: this._nmiPending = true; break;
            case 1: this.led = !this.led; break;
        }
    }

    portIn(port) {
        this._watch = WATCH_FRAMES;
        if (port & 0x08) return this.status;
        this.status &= 0x7F;
        return this.dataOut;
    }

    portOut(port, val) {
        this._watch = WATCH_FRAMES;
        if (port & 0x08) { this.cmd = val; this.status |= 0x01; }
        else { this.dataIn = val; this.status |= 0x80; }
    }

    // ---- Spectrum side: DMA through $0000-$3FFF ----

    get dmaRunning() { return (this.dmaRegs[3] & 0x80) !== 0; }

    /** Do the Spectrum's accesses to $0000-$3FFF have to come here? */
    watching() { return this._watch > 0 || this.dmaMod === DMA_ZX || this.dmaRunning; }

    get dmaAddress() { return (this.dmaRegs[0] << 16) | (this.dmaRegs[1] << 8) | this.dmaRegs[2]; }
    set dmaAddress(a) {
        this.dmaRegs[0] = (a >> 16) & 0x3F; this.dmaRegs[1] = a >> 8; this.dmaRegs[2] = a;
    }

    // When the access now being made ends. z80.js leaves tStates at the start
    // of the instruction, so the place inside it comes from the bytes fetched.
    _accessEnd(cpu, fetching) {
        const n = cpu._instrByteCount, mul = this.hostMul;
        // /RD goes up in the middle of T3, for an opcode at its start
        const at = cpu.tStates + (fetching ? (n ? 4 * n + 2.5 : 2) : 4 * Math.max(1, n) + 2.5) / mul;
        const next = this._base === cpu.tStates ? this._last + 3 / mul : at;
        this._base = cpu.tStates;
        this._last = Math.max(at, next);
        // /WAIT is sampled in the middle of T2
        this._sample = this._last - (fetching && !n ? 0.5 : 1) / mul;
        return this._last;
    }

    // The byte before this one may still be on its way: the card holds /WAIT,
    // or, when that one goes the other way, gives it up. `end` moves with it.
    _settle(cpu, end, kind) {
        const sample = this._sample;
        if (this._doneT <= sample) { this._pending = 0; return end; }
        if (this._pending && this._pending !== kind) {
            if (this._pending === 2) this.ram[this._undoAt] = this._undoByte;
            else this.dmaLatch = this._undoByte;
            this.dmaAddress = this._undoAddr;
            this._pending = 0;
            return end;
        }
        const wait = Math.ceil((this._doneT - sample) * this.hostMul);
        cpu.tStates += wait;                    // in the Spectrum's CPU clocks
        this._base = cpu.tStates;
        this._last = end + wait / this.hostMul;
        this.syncTo(this._last);
        this._pending = 0;
        return this._last;
    }

    _begin(kind, end, clocks) {
        const addr = this.dmaAddress, at = addr & DMA_MASK & (this.ram.length - 1);
        this._undoAddr = addr; this._undoAt = at;
        this._undoByte = kind === 2 ? this.ram[at] : this.dmaLatch;
        this._pending = kind;
        this._doneT = end + clocks * this.specClock / this.clock;
        this.dmaAddress = addr + 1;
        this._advance(DMA_STALL_CLOCKS);
        return at;
    }

    /** A Spectrum read from $0000-$3FFF: the card's byte, or -1 to read as usual */
    hostRead(cpu, romPaged) {
        let end = this._accessEnd(cpu, cpu.isFetching);
        this.syncTo(end);
        if (!this.dmaRunning) return -1;
        end = this._settle(cpu, end, 1);
        if (!romPaged || !this.dmaRunning) return -1;
        const v = this.dmaLatch;
        const at = this._begin(1, end, DMA_READ_CLOCKS);
        this.dmaLatch = this.ram[at];
        return v;
    }

    /** A Spectrum write to $0000-$3FFF; it reaches the Spectrum's own RAM as well */
    hostWrite(cpu, val) {
        let end = this._accessEnd(cpu, false);
        this.syncTo(end);
        if (!this.dmaRunning) return;
        end = this._settle(cpu, end, 2);
        if (!this.dmaRunning) return;
        const at = this._begin(2, end, DMA_WRITE_CLOCKS);
        this.ram[at] = val;
    }

    // ---- snapshots: a JSON header, then the RAM pages that hold anything ----
    getState() {
        const pages = [];
        for (let i = 0; i < this.ram.length / PAGE; i++) {
            if (this.ram.subarray(i * PAGE, (i + 1) * PAGE).some(v => v !== 0)) pages.push(i);
        }
        const head = { ramKB: this.ramKB, pages, cpu: {} };
        for (const f of CPU_FIELDS) head.cpu[f] = this.cpu[f];
        for (const f of FIELDS) head[f] = this[f];
        for (const f of ['pg', 'vol', 'ch', 'dmaRegs']) head[f] = Array.from(this[f]);
        const json = new TextEncoder().encode(JSON.stringify(head));
        const out = new Uint8Array(4 + json.length + pages.length * PAGE);
        new DataView(out.buffer).setUint32(0, json.length, true);
        out.set(json, 4);
        pages.forEach((n, i) => out.set(this.ram.subarray(n * PAGE, (n + 1) * PAGE), 4 + json.length + i * PAGE));
        return out;
    }

    /** False when the data is not a card's state; nothing has changed then */
    setState(data) {
        let head, at;
        try {
            const len = new DataView(data.buffer, data.byteOffset, data.length).getUint32(0, true);
            at = 4 + len;
            head = JSON.parse(new TextDecoder().decode(data.subarray(4, at)));
            const count = NEOGS_RAM_SIZES[head.ramKB] / PAGE;
            if (!head.cpu || !Array.isArray(head.pages) || data.length < at + head.pages.length * PAGE ||
                !head.pages.every(n => Number.isInteger(n) && n >= 0 && n < count)) return false;
            for (const f of ['pg', 'vol', 'ch', 'dmaRegs']) {
                if (!Array.isArray(head[f]) || head[f].length !== this[f].length) return false;
            }
            for (const f of CPU_FIELDS) if (typeof head.cpu[f] !== typeof this.cpu[f]) return false;
            for (const f of FIELDS) if (typeof head[f] !== typeof this[f]) return false;
        } catch (e) { return false; }
        if (head.ramKB !== this.ramKB) this.setRamSize(head.ramKB);
        this.reset();
        for (const f of CPU_FIELDS) this.cpu[f] = head.cpu[f];
        for (const f of FIELDS) this[f] = head[f];
        for (const f of ['pg', 'vol', 'ch', 'dmaRegs']) this[f].set(head[f]);
        this.ram.fill(0);
        head.pages.forEach((n, i) => this.ram.set(data.subarray(at + i * PAGE, at + (i + 1) * PAGE), n * PAGE));
        this._map();
        return true;
    }
}
