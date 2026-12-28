# The embeddable player

`player.html` is ZX-M8XXX without the rest of the app: one program, no
debugger, no settings. It is for sites that let people play their software
online, such as zxart.ee. The page passes in a file and the release's hardware
list, and the player does the rest:
- fits the machine and peripherals;
- fetches the ROMs;
- picks the file to run from an archive;
- starts the program.

It keeps nothing in localStorage. It does not read the full app's settings
and leaves none of its own.

## In an iframe

```html
<iframe src="/zxm8/player.html?url=/files/game.zip&hw=pentagon128,ts,kempston&launch=GAME.TRD"
        allow="fullscreen; autoplay" style="width:704px;height:592px;border:0"></iframe>
```

| Parameter  | Meaning |
|------------|---------|
| `url`      | The file: a TAP, TZX, SNA, Z80, SZX, TRD, SCL, UDI, DSK, MGT, OPD, D80, MDR, KDI or DCK, or a ZIP holding one. It must be served from the same origin, or with CORS. |
| `name`     | The file's name, when the URL does not end in it (the format is told partly by extension). |
| `launch`   | The file in the archive to run (zxart's `launchFilePath`): the whole path, or just the name, in any case. |
| `hw`       | zxart hardware codes, separated by commas (see below). |
| `machine`  | A machine to use instead: `48k` `128k` `+2` `+2a` `+3` `pentagon` `pentagon1024` `scorpion` `scorpiontb` `scorpiongmx` `tc2048` `tc2068` `tk90x` `tk95` `dgama` `hc2000`, or `samcoupe` or `ql` (see below). |
| `arrows`   | `1`/`0`: the cursor keys work the joystick, and Right Ctrl fires. The default is on when `hw` names a joystick. |
| `flash`    | `0`: tapes load in real time. The default is instant loading where the ROM traps allow it. |
| `sound`    | `0`: start muted. |
| `controls` | `0`: no button bar. |
| `touch`    | `1`/`0`: show the on-screen joystick. The default is on with a touch screen. |
| `joy`      | Its type: `kempston`, `kempston8b`, `sinclair1`, `sinclair2`, `cursor`. The default follows `hw`. |
| `turbo`    | `1`, `2` or `4`: the Z80 at 3.5, 7 or 14 MHz, over what `hw` says. |
| `roms`     | The URL of the ROM directory. The default is `roms/`. |
| `boot5`, `boot4` | The boot added to a TR-DOS disk that has none (see below). |

The host page can send the player commands with `postMessage`. The player
takes them only from its parent window:
- `{zxm8: 'restart'}`
- `{zxm8: 'fullscreen', on: true}`
- `{zxm8: 'sound', on: false}`
- `{zxm8: 'screenshot', type: 'image/png'}`: the player answers with
  `{zxm8: 'screenshot', blob}` With `type: 'scr'` the blob is the
  6912 bytes of the screen shown (bank 5 or 7), a .scr file.

As it works, the player posts `{zxm8: 'status', text, kind}` to the host.
`kind` is `info`, `error` or `ready`.

## Serving it

`python build-player.py OUT` copies the player and only what it needs into
one folder: `player.html`, the modules it imports, its stylesheets,
`lib/pako.min.js`, `data/boot/` and the ROMs the code names (from `roms/`,
which is not in the repository, under the names the code asks for). The
folder is served as it is, e.g. as `/libs/zxm8/` on zxart.ee, where its
engine opens `player.html` in a frame.

## As a module

```js
import { create } from './ui/player.js';
const p = await create(document.getElementById('box'), {
    url, fileName, launchFilePath, hardware: ['zx128', 'ay'], machine,
    arrowsAsJoystick, flashLoad, sound, controls, romBase, boot5, boot4,
    onStatus: (text, kind) => {},
});
p.restart(); p.setFullscreen(true); p.setSound(false);
p.diskSet(); p.setDisk(1);           // a release on several disks
const png = await p.screenshot(); p.destroy();
```

`lib/pako.min.js` must be loaded first (ZIP). One player per page: the
Spectrum core listens to the keyboard on `document`.

## zxart hardware codes

`core/zxart-hardware.js` turns the codes into a machine and the peripherals
to fit.

- **Machine.** If the release lists several machines, the player takes the
  first available in this order:
  - zx128, +2, Pentagon 128, Pentagon 512/1024 (as the 1024), Scorpion,
    Scorpion 1024 (as the TURBO+ with its ProfROM);
  - then +2B (as the +2A) and +3;
  - then zx48 and zx16;
  - then TC2068, TC2048, TK-90X and Didaktik 80 (as the Gama).

  A machine with a ROM of its own comes after the 48K: a 48K game that also
  lists one is still best off on a Spectrum. With no machine listed, the
  player uses the 128K.
  `gmx` (an expansion on zxart.ee) takes the Scorpion GMX whatever else is
  listed; `smuc` takes the TURBO+ (when no other machine or a plain Scorpion
  is listed) with the CMOS clock on. SMUC's hard disk is not emulated.
- **What the file demands.**
  - A TRD, SCL or UDI, or the codes `trdos` / `betadisk`, mean TR-DOS 5.
    The disk goes to the machine the release names (zx48 to a 48K, zx128 to
    a 128K), with a Beta 128 fitted where the machine has none built in.
    With no machine named, it goes to a Pentagon.
  - If only `trdos4x` is listed, the release is for TR-DOS 4.x: a Beta 48 on
    a 48K, or on the TK-90X if `tk9x` is listed. It needs `roms/beta48.rom`.
    A TKMEM is fitted only when the release lists it (`tkmem128` or
    `tkmem512`; zxart.ee has `tkmem128`). A 128K machine in the list does
    not bring one.
  - If both `trdos` and `trdos4x` are listed, the player uses TR-DOS 5: a
    128K game is simpler on a 128K than on a 48K with a TKMEM.
  - A DSK goes to the +3, to the FDD 3000 with `tos`, or to the Kempston
    Disc with `kdi` / `kdi128`. `cpmp3` (Locomotive CP/M+) is the +3 too, and
    `hccpm` is the HC-2000.
  - A DCK goes to the TC2068.
  - An MGT goes to the +D, also with `disciple` or `gdos`: the +D runs the
    DISCiPLE's software too, on a 48K or a 128K.
  - OPD goes to the Opus; D80/D40 or `mdos` to the Didaktik 80. The
    `didaktik80` machine is a Didaktik Gama with that drive and MDOS; MDR or
    `microdrive` to Interface 1.
  - KDI, or `kdi`, is the Kempston Disc with the stock board (K-DOS 2.1).
    `kdi128` is the 128A6 board with its K-DOS, on a 128K.
- **Sound.**
  - `ay` on a 48K-class machine fits an AY.
  - `ts` is TurboSound, and `tsfm` is TurboSound FM.
  - `gs` is General Sound (`roms/gs105b.rom`). So is `covoxgs`: the program
    itself switches the GS into its Covox mode.
  - `ngs` is the NeoGS (`roms/neogs111.rom`, 512KB). Without that file the
    General Sound takes its place, which has no ZX DMA.
  - `saa` is the SAA1099.
  - `dmausc` is the DMA Ultra Sound Card (WitchCraft): four DACs fed by an
    8237 DMA from memory, on ports #xx77.
  - `covoxfb` and `covoxdd` are a Covox on port FB or DD.
  - `soundrive` is the Soundrive; `specdrum` and `cheetah` are the SpecDrum.
  - `midi` sends the 128's MIDI out (AY port A) to the built-in synth. While
    the emulation stands still or the sound is off, all notes are switched
    off, so a held note does not drone on.
- **Input and video.**
  - `kempston`, `cursor`, `int2_1` and `int2_2` pick the joystick.
  - `kempston8b` turns on the extended buttons.
  - `kempstonmouse` fits the mouse, with its wheel (the top four bits of the
    buttons port). A click on the screen captures it, and Esc lets it go.
  - `ulaplus` and `radastan` turn on ULAplus, and with it the ZX-UNO's
    Radastan 128x96 mode. A `zxuno` release runs on a 128K with both.
  - `turbo` runs the Z80 at 7 MHz (x2): a release that wants a turbo almost
    always means that. Not on the Scorpion TURBO+ and GMX, whose programs
    switch their own turbo.
  - `flashcolor` turns on FLASH-COLOUR:
    attribute bit 7 no longer blinks; such a cell has a black paper and an
    ink mixed from its ink and paper (as zxart.ee shows Flash pictures).
  - `tmxhires` and `tmxhicol` (Timex video modes) need a Timex: the one the
    release lists, or else the TC2048.

The player logs the codes it cannot emulate (`sid`, `divmmc`, and others) to
the console and ignores them.

## Starting the program

The player starts the program the way the app does with auto load on:
- A tape is loaded with LOAD "" (on the +3, the disk drives are emptied
  first).
- A +3 disk boots through the Loader, and an FDD 3000 disk through its own
  boot.
- A snapshot or a cartridge just runs.
- Didaktik, Microdrive, Kempston Disc and HC disks are inserted, and the
  machine is started at BASIC.

Disks of TR-DOS, the +D and the Opus follow one rule:
1. If the disk has its own autostart, it runs.
2. If not, and `data/boot/` has a boot of ours for that system, it is added
   to the disk, and it runs, with its own menu inside the emulator.
3. If neither, one BASIC program on the disk is run. If there are several,
   the player shows them over the screen, picked with the arrows and Enter
   or with a click.

| System | Its autostart | Our boot | How the player runs a program |
|--------|---------------|----------|-------------------------------|
| TR-DOS 5.x | `boot` | `trdos5.trd` / `trdos5.hobeta` (Dimon's boot, which runs a lone program straight away) | RUN "name" |
| TR-DOS 4.x | `boot` | `trdos4.trd` / `trdos4.hobeta` (Dimon's boot adapted for TR-DOS 4.11 and 4.12) | RUN "name" |
| +D (MGT) | `auto…` | `plusd-auto.tap`: a TAP holding one BASIC program, written to the disk as `auto` (none yet) | RUN (G+DOS boots), then LOAD d1"name" |
| Opus | `run` | `opus-run.tap`: the same, written as `run` (none yet) | LOAD *"m";1;"name" |

`boot5` / `boot4` in the query string point to another TR-DOS boot.

The +D's ROM is only a bootstrap: RUN loads G+DOS from the disk, from the
file whose name begins `+SYS` (found by its name, wherever it is in the
directory). A disk without one is given G+DOS 2a from `data/boot/plusd.sys`
(its directory entry, then its data, 510 bytes a sector; taken from a
working disk).

A program saved without a LINE to start at would only load. The player gives
the copy on the disk LINE 0 before loading it, so it runs as it loads. Typing
RUN after it does not work in 128 BASIC: the screen editor's cursor sits on a
program line, and the word lands in it.

How the player types: it waits until BASIC sits scanning the keyboard with
the interface paged out, plus at least 2 seconds after a command (the disk
spins up with the interface ROM paged out). On a 128K it takes 128 BASIC
from the menu and types words letter by letter. It presses a cursor key
first to clear the report that 128 BASIC shows after a command, then waits
for the redraw.

### CP/M on the Timex FDD 3000

A CP/M disk (`tos` code, a DSK whose boot sector is `ED 56`) runs behind
Monitor Emulator, the Spectrum's CP/M terminal, booted first from another
drive. The player puts the release's Monitor Emulator disk (a TOS disk with
MONITOR on it, in the same archive) into drive B, else `data/boot/monitor.dsk`
if one is served; the core boots it from A and then puts CP/M back into A.
The Monitor disk is never the file run nor part of a disk set. Without one
the player says so.

### A release on more than one disk

An archive with more than one disk of the kind the file to run is (TR-DOS
TRD/SCL/UDI, DSK, MGT, Opus, Didaktik, Microdrive; on the SAM its disks, on
the QL its cartridges or floppies) is a set: ◀ Disk ▶ show at the left of the
bar, with which disk is in ("1/3 Disk 1 of 3"). The order is the names'
(core/disk-set.js: "(Disk N of M)" / "(Side X)" first, the rest by name). The
set starts from `launch` if it names one of them, else from its first disk.
The buttons swap the disk in the first drive as a hand would, the machine
running on; what a program wrote to a disk is still there when it comes
round again. A disk swapped in gets no boot of ours. `p.diskSet()` gives
`{ names, index }` or null, `p.setDisk(k)` puts the set's k-th disk in.

To try the mouse, `headless/player/mouse.tap` (not in the repository) is a
BASIC loop that prints X, Y and the buttons and plots where the mouse is.

## SAM Coupé

A release whose hardware list has `samcoupe`, or `machine=samcoupe`, or a
`.sad` file, is played by the SAM Coupé's own core (`core/sam/`, run by
`ui/sam-player.js`) instead of a Spectrum. The page that embeds the player
sees no difference: the same options, the same bar (sound, start again,
full screen), the same methods and messages. An `.mgt` with no codes stays a
+D disk, as it may well be one.

- The disk (MGT, SAD, DSK, also in a zip; `launch` picks the file in it)
  goes into drive 1, and boots as a user boots it: a key past the start
  screen, then `BOOT`.
- A tape (TAP, TZX, WAV, also in a zip) is `LOAD ""`ed: the ROM loader's
  blocks load at once (SimCoupe's tape traps), anything else in real time
  at 6 MHz; the tape starts and stops as the ROM's loader wants it.
- A disk with no DOS on it boots SAMDOS 2.2 (`roms/samdos2.sbt`, SimCoupe's)
  while the ROM loads track 4, then the disk is back.
- Needs `roms/samcoupe.rom` (ROM 3.0) next to the Spectrum ROMs.
- `sammouse`: the SAM mouse is always there; a click on the screen captures
  the pointer, Esc lets it go.
- Phones and tablets: the on-screen joystick plays SAM joystick 1 (keys
  6-0, as SimCoupe wires it), joystick 2 (keys 1-5) or a Kempston on port
  31, active low as SimCoupe has it (`kempston` in the hardware list picks it); the ⌨ button opens a SAM
  keyboard (ui/sam-vkbd.js: F0-F9, ESC, TAB, CAPS, EDIT, INV, CNTRL, the
  cursor keys; SHIFT, SYMBOL and CNTRL stick for the next key).

The returned object has `sam` (the machine) in place of `spectrum`, and
`runFrames(n)` for scripts.

## Sinclair QL

A release whose hardware list has `sinclairql` (zxart.ee's code), or
`machine=ql`, or a `.mdv` / `.win` file (or one in a `.zip` named so), is played by the QL's own core
(`core/ql/`, QLRun's, run by `ui/ql-player.js`). Same options, bar and
methods as the Spectrum player. An `.img` with no codes is not taken for a
QL floppy, as it may be anything.

- A cartridge (QLAY `.mdv`) goes into MDV1_, a floppy (QL5A/QL5B `.img`)
  into FLP1_, a hard disk (QLWA `.win`) into WIN1_; also in a zip (`launch`
  picks the file in it, or the file on the medium to start).
- A zip of loose QL files (with their `]!QDOS File Header`, as sQLux and
  QPC keep them, or without) becomes a hard disk in WIN1_.
- F1 is pressed at the start screen. A cartridge with `boot` on it starts by
  itself; else what starts it is typed: `LRUN flp1_boot`, `LRUN mdv1_x_bas`
  (the one BASIC program), `EXEC_W mdv1_x` (the one program; BASIC waits, so the keys are the
  program's), as
  `core/ql/ql-media.js` reads the medium's directory.
- The machine runs fast while a microdrive is read or written (not while a
  program only leaves its motor on, as STARQLIDER does).
- JS ROM; the rest fits the medium's programs (`mediumNeeds`): 640K and
  QSound, or 896K without QSound for a program too big for 640K (QSound's
  card sits at $C0000, where those 256K would be). Too big: a program's code
  and dataspace, or what a BASIC loader (`boot`, `*_bas`) `RESPR`s and
  `LBYTES` into it, past 500K, or a loader that checks RAMTOP
  (`PEEK_L(163868)`) for more than 640K (Wolfenstein 3D does). The
  Pointer Environment's mouse when the medium brings `ptr_gen`, else QIMSI's
  (a click on the screen captures the pointer, Esc lets it go).
- A release on several floppies that also has a zip of its files (a hard
  disk version) plays from the hard disk: nothing to swap.
- Needs `roms/ql-js.rom`; `roms/ql-qsound.rom` for QSound (QLRun's
  `Qsound_V1.94.rom`). `ql.html` also takes `ql-jsu.rom`, `ql-minerva.rom`
  and `ql-tk2.rom` (Toolkit II).
- Phones and tablets: the on-screen joystick is the QL's own (the cursor
  keys and Space).

The returned object has `ql` (the machine, `core/ql/ql.js`) and `app`.

## Phones and tablets

The bar has a 🎮 button for the on-screen joystick, with a list of types next
to it, and a ⌨ button for the on-screen ZX keyboard (the app's, from
`ui/virtual-keyboard.js`). On a touch screen the joystick shows by itself.

- The stick is on the left. It has eight directions and a dead zone in the
  middle, and follows the thumb.
- The buttons are on the right. Each control follows its own finger, so
  moving and firing at the same time works.
- For Kempston, Sinclair 1/2 and Cursor there is one FIRE button, and also
  SPACE, ENTER, 1 and 0, the keys games most often ask for.
- Kempston 8-bit (zxpress.ru, Info Guide #13) has four buttons: B is the
  usual fire (bit 4), then C (bit 5), A (bit 6) and START (bit 7). The player
  uses it only when the release lists `kempston8b`, though it can also be
  picked from the list.

Browsers start sound only after a click or a key. Until then the player
shows "Click for sound".
