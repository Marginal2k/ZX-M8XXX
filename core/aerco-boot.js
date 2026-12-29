/**
 * ZX-M8XXX - our own loader in the place of the Aerco FD-68's EPROM
 * @license GPL-3.0-or-later
 *
 * Aerco's 8KB EPROM has not been found, and its RP/M hardly needs it: the disk's
 * boot code calls two routines and reads one table there, and then RP/M drives
 * the controller itself. What those are is worked out from that boot code. A
 * disk that is not RP/M, or no disk, ends in BASIC.
 *
 * aercoBootRom() is AERCO_BOOT_SOURCE assembled; tests/aerco-test.html compares.
 */

export const AERCO_BOOT_SOURCE = `
; RP/M loader for the Aerco FD-68, in the place of the board's EPROM.
; The TS2068 ROM starts it as an LROS cartridge. It copies itself to DOCK
; chunk 1, as Aerco's does, since the disk's boot code calls into that copy:
;   $3410  the first 128 bytes of the boot sector, run there
;   $3539  where the boot code of an Aerco BASIC disk jumps: we have no such DOS
;   $355C  read from track B, sector C to the track's end at HL
;   $35A5  delay, BC
;   $3FE2  4 x 2 bytes, a drive each: bits 0-1 the step rate, 2-3 the tracks
;          (35, 40, 76, 80), 4-6 as in the latch, 7 double-sided; then 0
;   $3FEB  the side $355C reads
LATCH   equ $ECDF
FDC     equ $F0          ; high bytes of the WD1797's ports, low is $DF
FTRACK  equ $F1
FSECTOR equ $F2
FDATA   equ $F3
COPY    equ $2000
BUFFER  equ $2800
LAST    equ $3FEC        ; ours: sectors a track, 10 (512 bytes) or 5 (1024)
TRIES   equ $3FED

        org $0000
        db 0, 1          ; LROS
        dw start
        db $FC           ; chunks 0 and 1 are ours
start:  di
        ld a, 3
        out ($F4), a
        xor a
        out ($FF), a
        ld hl, $0000
        ld de, COPY
        ld bc, $2000
        ldir
        jp boot + COPY

boot:   ld sp, $3400
        ld a, $A1        ; RAM below, motor on, drive A
        ld bc, LATCH
        out (c), a
        ld hl, $0000     ; no cartridge there any more
        ld de, $0001
        ld bc, $1FFF
        ld (hl), l
        ldir
; RP/M reads keys with the machine's ROM, which has not set its variables up
        ld hl, $5C00     ; KSTATE: no key down
        ld a, $FF
        ld (hl), a
        ld l, $04
        ld (hl), a
        ld a, $08
        ld ($5C3B), a    ; FLAGS: L mode; in K the keys would be keywords
        xor a
        ld ($5C41), a    ; MODE
        ld ($5C6A), a    ; FLAGS2: no CAPS LOCK
        ld hl, nmi + COPY
        ld de, $0066
        ld bc, 5
        ldir
; a disk turning in the drive gives index pulses
        ld bc, FDC * 256 + $DF
        ld a, $D0
        out (c), a
        ld hl, 0         ; about half a second at most
index1: in a, (c)
        and 2
        jr z, index2     ; between pulses
        dec hl
        ld a, h
        or l
        jr nz, index1
        jp basic + COPY
index2: ld hl, 0
index3: in a, (c)
        and 2
        jr nz, disk
        dec hl
        ld a, h
        or l
        jr nz, index3
        jp basic + COPY
disk:   ld a, $08        ; Restore
        out (c), a
        call busy + COPY
        ld hl, BUFFER
        ld bc, $0001
        call sector + COPY
        jp nz, basic + COPY
        ld a, h          ; how long was it?
        cp (BUFFER + $400) / 256
        ld a, 10
        jr nz, size
        ld a, 5
size:   ld (LAST), a
        ld hl, (BUFFER)  ; JR $+16, as every Aerco disk begins
        ld de, $0E18
        and a
        sbc hl, de
        jp nz, basic + COPY
        ld hl, BUFFER
        ld de, $3410
        ld bc, 128
        ldir
        jp $3410

; to BASIC: the machine starts again and finds no cartridge
basic:  ld bc, LATCH
        ld a, $80
        out (c), a
        ld hl, leave + COPY
        ld de, $8000
        ld bc, 6
        ldir
        jp $8000
leave:  xor a
        out ($F4), a
        jp $0000

; DRQ: the 1797 has a byte. HL where to, BC the data port. Goes to $0066 of the RAM
nmi:    ini
        inc b
        retn

busy:   ld a, FDC
        in a, ($DF)
        and 1            ; an NMI after this changes the flags, but only to NZ
        jr nz, busy
        ret

settle: dec hl
        ld a, h
        or l
        jr nz, settle
        ret

; one sector: B track, C number, HL where to. NZ: error
sector: push bc
        push de
        ld d, b
        ld e, c
        ld bc, FTRACK * 256 + $DF
        in a, (c)
        cp d
        jr z, there
        ld b, FDATA
        out (c), d
        ld b, FDC
        ld a, $18        ; Seek
        out (c), a
        call busy + COPY
        push hl
        ld hl, 6000      ; the head settles, 30 ms or more
        call settle + COPY
        pop hl
there:  ld b, FSECTOR
        out (c), e
        ld b, FDC
        ld a, ($3FEB)
        and 1
        add a, a
        or $88           ; Read Sector of this side
        out (c), a
        ld b, FDATA
        call busy + COPY
        ld b, FDC
        in a, (c)
        and $9C
        pop de
        pop bc
        ret

track:  ld a, 5
        ld (TRIES), a
again:  push hl
        call sector + COPY
        jr z, good
        pop hl
        ld a, (TRIES)
        dec a
        ld (TRIES), a
        jr nz, again
        jp basic + COPY
good:   pop de           ; HL is past the sector now
        inc c
        ld a, (LAST)
        cp c
        jr nc, track
        ret

delay:  dec bc
        ld a, b
        or c
        jr nz, delay
        ret

        org $1539
        jp basic + COPY
        org $155C
        jp track + COPY
        org $15A5
        jp delay + COPY
        org $1FE2
        db $A4, 0, $A4, 0, $A4, 0, $A4, 0
        db 0, 0
`;

const SEGMENTS = [
    [0x0000, '00010500fcf33e03d3f4afd3ff210000110020010020edb0c31b203100343ea101dfeced7921000011010001ff1f75ed' +
        'b021005c3eff772e04773e08323b5caf32415c326a5c21ce20116600010500edb001dff03ed0ed79210000ed78e60228' +
        '082b7cb520f5c3b320210000ed78e60220082b7cb520f5c3b3203e08ed79cdd320210028010100cde220c2b3207cfe2c' +
        '3e0a20023e0532ec3f2a002811180ea7ed52c2b320210028111034018000edb0c3103401dfec3e80ed7921c820110080' +
        '010600edb0c30080afd3f4c30000eda204ed453ef0dbdfe60120f8c92b7cb520fbc9c5d5505901dff1ed78ba281506f3' +
        'ed5106f03e18ed79cdd320e5217017cddc20e106f2ed5906f03aeb3fe60187f688ed7906f3cdd32006f0ed78e69cd1c1' +
        'c93e0532ed3fe5cde220280de13aed3f3d32ed3f20f0c3b320d10c3aec3fb930e0c90b78b120fbc9'],
    [0x1539, 'c3b320'],
    [0x155C, 'c32121'],
    [0x15A5, 'c34221'],
    [0x1FE2, 'a400a400a400a4'],
];

export function aercoBootRom() {
    const rom = new Uint8Array(8192);
    for (const [at, hex] of SEGMENTS) {
        for (let i = 0; i < hex.length; i += 2) rom[at + i / 2] = parseInt(hex.slice(i, i + 2), 16);
    }
    return rom;
}
