# Sinclair QL

`ql.html` is the Sinclair QL, a machine of its own on its own page. For now
it is a player: the screen, the keyboard, the sound, the media; no debugger
and no Utils yet.

## The machine

`core/ql/` is [QLRun](https://github.com/josef-jelinek/QLRun) by Josef
Jelinek (MIT), vendored as it is (commit 4eaf08c): the 68008 (`cpu.js`),
the ZX8301 / ZX8302 and the IPC with the keyboard, the beeper and the
microdrives (`machine.js`), QSound and QSound2 (`ay.js`, `fm.js`), the
FLP1_ / WIN1_ host drivers (`disk.js`, `fdd.js`, `hdd.js`), the mice
(`qimsi.js`, `pe.js`) and the host keyboard map (`keyboard.js`). Ours:

- `ql.js` — the machine as one object: RGBA framebuffer (512 x 256), the
  sound as two channels at the host's rate, PC keys by `KeyboardEvent.code`,
  F1 pressed at the start screen (once QDOS is up and its box is on the
  screen), text typed in (`type()`; it waits while a microdrive turns, as
  keys pressed then are lost on the machine too), mouse, QSound.
- `ql-media.js` — a QLAY cartridge's directory, a floppy's or hard disk's
  (QLRun's `disk.js`, `listRoot()`), what to type to start one, and a hard
  disk made of loose files (`winOfFiles()`, with `disk.js`'s `addFile()`;
  a file's `]!QDOS File Header` gives its type and dataspace).
- `ui/ql-app.js` — the page and the player: screen 4:3 (each QL pixel 2 x 3
  on a 1024 x 768 canvas), the loop (fast while a microdrive turns), media
  (`.mdv`, `.img`, `.win`, a `.zip` of them or of loose QL files; several
  make a set to swap with ◀ ▶), settings kept in `localStorage` (`zxm8-ql-*`).
- `ui/ql-player.js` — the embeddable player's QL (docs/player.md).

## Keys

The QL's keys as on a PC keyboard (QLRun's map: F1-F5, Alt, Ctrl, the
cursor keys; Backspace is CTRL+←). F8 saves a screenshot as PNG, 1024 x 768
as on the screen (the 📷 button too); Shift+F8 the QL's own 512 x 256. Not
F3 as on the Spectrum page: F3 is a QL key.

## Memory and QSound

QLRun's QSound card sits at $C0000-$C3FFF, so with it the ROM's RAM test
stops at $C0000: 640K, whatever the RAM is set to. The page leaves QSound
off at 896K; the player picks 896K (and no QSound) for a program bigger than
640K holds, as the 2026 OutSoftware ports are: code + dataspace past 500K
(Prince of Persia, The Secret of Monkey Island), code a BASIC loader RESPRs
room for and LBYTES in, or a loader that checks RAMTOP for 896K
(Wolfenstein 3D: `PEEK_L(163868)<999424`).

## ROMs

In `roms/` (not in the repository):

| File | What |
| --- | --- |
| `ql-js.rom` | JS, 48K: the default (needed) |
| `ql-jsu.rom` | JSU, the US one |
| `ql-minerva.rom` | Minerva 1.98 (GPL-2.0) |
| `ql-tk2.rom` | Toolkit II, 16K, in the cartridge slot |
| `ql-qsound.rom` | QSound's ROM, 8K (QLRun's `Qsound_V1.94.rom`, CERN-OHL-S-2.0) |

QLRun's `roms/` has all of them (`js.rom`, `jsu.rom`, `minerva.rom`,
`tk2.rom`, `Qsound_V1.94.rom`) with their notices.

## Address

`ql.html?url=…&launch=…` opens a medium; `rom=js|jsu|minerva`,
`ram=128|640|896`, `tk2=0|1`, `mouse=off|qimsi|pe`, `qsound=0|1`, `zoom=1|2|3`.

## Tests

`python run-tests.py ql` (`tests/ql-test.html`): the player's pick, what to
start, typing, a floppy's directory; with `roms/ql-js.rom` the boot to
BASIC, FORMAT / SAVE / LRUN on a cartridge and a floppy.
