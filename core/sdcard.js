/**
 * ZX-M8XXX - SD card on an SPI bus
 * @license GPL-3.0
 *
 * The card behind a DivMMC (core/divmmc.js) and a Z-Controller
 * (core/zcontroller.js). Both may be wired to one card: each has a select line
 * of its own on it.
 * It holds a whole image in memory: the Z80 polls the data port and gets a byte
 * on every IN, so there is no moment to wait for an asynchronous File read.
 *
 * What a card answers follows the SD Physical Layer Simplified Specification,
 * chapter 7 (SPI mode). Two details come from pico-speccy's DivMMC.cpp
 * (GPL-3.0, github.com/drewpo28/pico-speccy), which found them against real
 * software: between the blocks of a CMD18 there is nothing but $FF, and after a
 * written block the card says "accepted" once and then goes idle ($FF) -- a
 * driver waiting for the end of BUSY hangs on anything that never stops.
 *
 * Up to 1GB the card is an SDSC one (byte addresses, CSD version 1), above
 * that an SDHC one (sector addresses, CSD version 2).
 */

export const SECTOR = 512;
const SDSC_LIMIT = 0x40000000;          // 1GB: what a version 1 CSD can state with 512-byte blocks

const R1_IDLE = 0x01, R1_ILLEGAL = 0x04, R1_PARAM = 0x40;
const TOKEN_BLOCK = 0xFE, TOKEN_MULTI = 0xFC, TOKEN_STOP = 0xFD;

export class SdCard {
    constructor() {
        this.image = null;
        this.name = '';
        this.offset = 0;                // of sector 0 in the image (an .hdf has a header)
        this.sectors = 0;
        this.sdhc = false;
        this.modified = false;
        this.onAccess = null;           // function(write) - for an activity light
        this.selected = false;
        this._lines = 0;                // who holds it selected, a bit each
        this.powerOn();
    }

    /** Is there a card at all? */
    get present() { return this.image !== null; }

    powerOn() {
        this.idle = true;
        this._app = false;              // CMD55 came before
        this._drop();
    }

    // Forget the command in progress. The idle state stays, and so does a CMD55:
    // esxDOS lets go of chip select between it and the ACMD41
    _drop() {
        this._cmd = [];                 // command frame being received
        this._out = [];                 // bytes on their way to the host
        this._pos = 0;
        this._readAt = -1;              // CMD18: the next sector
        this._write = 0;                // 0 none, 1 CMD24, 2 CMD25
        this._writeAt = 0;
        this._block = null;             // block being received (data + CRC)
        this._fill = 0;
    }

    /**
     * Put an image in. The bytes are used as they are and written to in place.
     * An .hdf (RS-IDE) header is skipped. Throws when it is no card image.
     */
    insert(bytes, name = '') {
        let offset = 0;
        if (bytes.length > 0x16 && bytes[6] === 0x1A &&
            String.fromCharCode(...bytes.subarray(0, 6)) === 'RS-IDE') {
            if (bytes[8] & 1) throw new Error('this .hdf keeps half of every sector (8-bit IDE); it cannot be an SD card');
            offset = bytes[9] | (bytes[10] << 8);
        }
        const sectors = Math.floor((bytes.length - offset) / SECTOR);
        if (sectors < 1) throw new Error('not a card image: shorter than one sector');
        this.image = bytes;
        this.name = name;
        this.offset = offset;
        this.sectors = sectors;
        this.sdhc = sectors * SECTOR > SDSC_LIMIT;
        this.modified = false;
        this.powerOn();
    }

    eject() {
        this.image = null;
        this.name = '';
        this.sectors = 0;
        this.modified = false;
        this.powerOn();
    }

    /** Chip select from one host. Either edge ends whatever was going on. */
    select(on, host = 1) {
        if (on === ((this._lines & host) !== 0)) return;
        this._lines ^= host;
        this.selected = this._lines !== 0;
        this._drop();
    }

    /** The host clocks a byte in (IN from the data port). */
    read() {
        if (!this.selected || !this.image) return 0xFF;
        if (this._pos >= this._out.length) {
            if (this._readAt < 0) return 0xFF;
            this._queueSector(this._readAt++);
        }
        return this._out[this._pos++];
    }

    /** The host clocks a byte out (OUT to the data port). */
    write(val) {
        if (!this.selected || !this.image) return;
        if (this._write) { this._writeData(val); return; }
        if (!this._cmd.length && (val & 0xC0) !== 0x40) return;     // $FF fill between commands
        this._cmd.push(val);
        if (this._cmd.length === 6) {
            const c = this._cmd;
            this._cmd = [];
            this._command(c[0] & 0x3F, ((c[1] << 24) | (c[2] << 16) | (c[3] << 8) | c[4]) >>> 0);
        }
    }

    // ---- replies ----

    // One $FF comes before a reply: the card is never ready in the same byte
    _reply(...bytes) { this._out = [0xFF, ...bytes]; this._pos = 0; }

    _queueSector(n) {
        if (n >= this.sectors) {
            this._out = [0xFF, 0x08];                               // error token: out of range
            this._readAt = -1;
        } else {
            const at = this.offset + n * SECTOR;
            this._out = new Uint8Array(1 + 1 + SECTOR + 2).fill(0xFF);
            this._out[1] = TOKEN_BLOCK;
            this._out.set(this.image.subarray(at, at + SECTOR), 2);  // the CRC reads $FFFF
        }
        this._pos = 0;
        if (this.onAccess) this.onAccess(false);
    }

    _register(bytes) { this._reply(this._r1(), 0xFF, TOKEN_BLOCK, ...bytes, 0xFF, 0xFF); }

    _r1() { return this.idle ? R1_IDLE : 0; }

    // The sector a command means; -1 when the card has none there
    _sector(arg) {
        if (!this.sdhc && arg % SECTOR) return -1;
        const n = this.sdhc ? arg : arg / SECTOR;
        return n < this.sectors ? n : -1;
    }

    _command(cmd, arg) {
        const app = this._app;
        this._app = false;
        this._readAt = -1;
        if (app && this._appCommand(cmd)) return;
        switch (cmd) {
            case 0:                                                 // GO_IDLE_STATE
                this.idle = true;
                this._reply(R1_IDLE);
                break;
            case 1:                                                 // SEND_OP_COND (MMC way)
                this.idle = false;
                this._reply(0);
                break;
            case 8:                                                 // SEND_IF_COND: voltage + pattern back
                this._reply(this._r1(), 0, 0, (arg >> 8) & 0x0F, arg & 0xFF);
                break;
            case 9: this._register(this.csd()); break;              // SEND_CSD
            case 10: this._register(this.cid()); break;             // SEND_CID
            case 12:                                                // STOP_TRANSMISSION
            case 16: case 59:                                       // SET_BLOCKLEN, CRC_ON_OFF
                this._reply(this._r1());
                break;
            case 13: this._reply(this._r1(), 0); break;             // SEND_STATUS
            case 17: case 18: {                                     // READ_SINGLE / MULTIPLE_BLOCK
                const n = this._sector(arg);
                if (n < 0) { this._reply(R1_PARAM); break; }
                this._queueSector(n);
                const data = this._out;
                this._out = new Uint8Array(data.length + 2);
                this._out[0] = 0xFF;                                // then R1 = 0
                this._out.set(data, 2);
                if (cmd === 18) this._readAt = n + 1;
                break;
            }
            case 24: case 25: {                                     // WRITE_BLOCK / MULTIPLE_BLOCK
                const n = this._sector(arg);
                if (n < 0) { this._reply(R1_PARAM); break; }
                this._reply(0);
                this._write = cmd - 23;
                this._writeAt = n;
                break;
            }
            case 55: this._app = true; this._reply(this._r1()); break;   // APP_CMD
            case 58:                                                // READ_OCR: ready, CCS, 2.7-3.6V
                this._reply(this._r1(), (this.idle ? 0 : 0x80) | (this.sdhc ? 0x40 : 0), 0xFF, 0x80, 0);
                break;
            default: this._reply(this._r1() | R1_ILLEGAL);
        }
    }

    _appCommand(cmd) {
        switch (cmd) {
            case 41: this.idle = false; this._reply(0); return true;          // SD_SEND_OP_COND
            case 23: this._reply(0); return true;                             // SET_WR_BLK_ERASE_COUNT
            case 51:                                                          // SEND_SCR: SD 2.0, 1 and 4 bit
                this._register([0x02, 0x35, 0x80, 0, 0, 0, 0, 0]);
                return true;
        }
        return false;
    }

    _writeData(val) {
        if (!this._block) {
            if (val === (this._write === 1 ? TOKEN_BLOCK : TOKEN_MULTI)) {
                this._block = new Uint8Array(SECTOR + 2);
                this._fill = 0;
            } else if (this._write === 2 && val === TOKEN_STOP) {
                this._write = 0;
            }
            return;                                                 // $FF gap before the token
        }
        this._block[this._fill++] = val;
        if (this._fill < SECTOR + 2) return;
        const n = this._writeAt++;
        const ok = n < this.sectors;
        if (ok) {
            this.image.set(this._block.subarray(0, SECTOR), this.offset + n * SECTOR);
            this.modified = true;
            if (this.onAccess) this.onAccess(true);
        }
        this._block = null;
        this._out = [ok ? 0x05 : 0x0D, 0x00];                       // accepted / write error, busy
        this._pos = 0;
        if (this._write === 1) this._write = 0;
    }

    // ---- registers ----

    csd() {
        const c = new Uint8Array(16);
        c[1] = 0x0E;                                                // access time
        c[3] = 0x32;                                                // 25 MHz
        c[4] = 0x5B;                                                // command classes, with
        c[5] = 0x59;                                                // READ_BL_LEN = 9 (512)
        if (this.sdhc) {
            const size = Math.max(0, Math.floor(this.sectors / 1024) - 1);      // in 512KB
            c[0] = 0x40;
            c[7] = (size >> 16) & 0x3F;
            c[8] = (size >> 8) & 0xFF;
            c[9] = size & 0xFF;
            c[10] = 0x7F; c[11] = 0x80; c[12] = 0x0A; c[13] = 0x40;
        } else {
            // capacity = (C_SIZE + 1) << (C_SIZE_MULT + 2) blocks: the finest
            // step that reaches, or the card would seem shorter than it is
            let mult = 0;
            while (mult < 7 && this.sectors >> (mult + 2) > 4096) mult++;
            const size = Math.min(4095, Math.max(0, (this.sectors >> (mult + 2)) - 1));
            c[6] = 0x80 | (size >> 10);                             // READ_BL_PARTIAL
            c[7] = (size >> 2) & 0xFF;
            c[8] = ((size & 3) << 6) | 0x2D;
            c[9] = 0xB4 | (mult >> 1);
            c[10] = ((mult & 1) << 7) | 0x7F;
            c[11] = 0xFF; c[12] = 0x16; c[13] = 0x40;
        }
        c[15] = crc7(c);
        return c;
    }

    cid() {
        const c = new Uint8Array(16);
        c.set([0x4D, 0x5A, 0x58]);                                  // manufacturer, "ZX"
        for (let i = 0; i < 5; i++) c[3 + i] = 'M8XXX'.charCodeAt(i);
        c[8] = 0x10;                                                // revision 1.0
        c[12] = 1;                                                  // serial number
        c[13] = 0x01; c[14] = 0xAC;                                 // December 2026
        c[15] = crc7(c);
        return c;
    }
}

// CRC7 over a register's first 15 bytes, in the form its last byte has
function crc7(bytes) {
    let crc = 0;
    for (let i = 0; i < 15; i++) {
        for (let b = 7; b >= 0; b--) {
            const bit = ((bytes[i] >> b) ^ (crc >> 6)) & 1;
            crc = ((crc << 1) & 0x7F) ^ (bit ? 0x09 : 0);
        }
    }
    return (crc << 1) | 1;
}
