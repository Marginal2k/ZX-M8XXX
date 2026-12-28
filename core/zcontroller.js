/**
 * ZX-M8XXX - Z-Controller, its SD card only
 * @license GPL-3.0
 *
 *   $77 write  bit 1: the first card, active low; bit 3: the second, active
 *              high; bit 0: power (nothing reads it). So $01 is the first card,
 *              $0B the second, $03 none
 *   $77 read   bit 0 = 0: a card is in; bit 1 = 0: it may be written to
 *   $57        SPI data; $FF from an empty slot
 *
 * Low byte only, and whether TR-DOS is paged in or not. An IN from $57 gives
 * the byte that came in during the exchange BEFORE it and starts the next one;
 * an OUT is an exchange too. So the first byte read after an OUT is one late,
 * which drivers allow for. After zc.cpp of the TS-Labs Unreal Speccy.
 *
 * The original board has one card; the second is TS-Conf's (zports.v:
 * spi_cs_n <= {~din[4:2], din[1]}; bits 2 and 4 are its FT812 and ESP32). The
 * setting can also wire the one card of the original board to either slot, as
 * the MB03+ and the eLeMeNt ZX do (their register $2C).
 */

const PORT_DATA = 0x57, PORT_CONFIG = 0x77;
const HOST = 2;                                 // its select line on a card
export const ZC_BOTH = 3;

export class ZController {
    constructor(cards) {
        this.cards = cards;
        this.slot = 0;                          // 0 not fitted, 1 or 2 that slot alone, 3 both
        this.reset();
    }

    setSlot(n) {
        this.slot = n >= 1 && n <= ZC_BOTH ? n : 0;
        this.reset();
    }

    reset() {
        this._select(0);
        this._in = 0xFF;                        // came in during the last exchange
    }

    // mask: bit 0 the first slot, bit 1 the second
    _select(mask) {
        this._sel = mask;
        this.cards.forEach((c, i) => c.select((mask & (1 << i)) !== 0, HOST));
    }

    _read() {
        return (this._sel & 1 ? this.cards[0].read() : 0xFF) & (this._sel & 2 ? this.cards[1].read() : 0xFF);
    }

    // null / false when the port is not ours
    portIn(lowByte) {
        if (!this.slot) return null;
        if (lowByte === PORT_CONFIG) {
            return 0xFC | (this.cards.some((c, i) => (this.slot & (1 << i)) && c.present) ? 0 : 1);
        }
        if (lowByte !== PORT_DATA) return null;
        const val = this._in;
        this._in = this._read();
        return val;
    }

    portOut(lowByte, val) {
        if (!this.slot) return false;
        if (lowByte === PORT_CONFIG) {
            const first = (val & 2) === 0;
            this._select(this.slot === ZC_BOTH ? (first ? 1 : 0) | (val & 8 ? 2 : 0) : first ? this.slot : 0);
            return true;
        }
        if (lowByte !== PORT_DATA) return false;
        this._in = this._read();
        this.cards.forEach((c, i) => { if (this._sel & (1 << i)) c.write(val); });
        return true;
    }
}
