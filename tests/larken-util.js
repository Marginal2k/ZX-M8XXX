// Typing at LKDOS and reading its screen, for the larken-* suites

export function screenText(sp) {
    const m = sp.memory, rom = m.rom[0];
    let out = '';
    for (let row = 0; row < 24; row++) {
        for (let col = 0; col < 32; col++) {
            let ch = ' ';
            for (let c = 33; c < 128; c++) {
                let match = true;
                for (let y = 0; y < 8 && match; y++) {
                    const a = 0x4000 | ((row & 0x18) << 8) | (y << 8) | ((row & 7) << 5) | col;
                    if (m.peek(a) !== rom[0x3D00 + (c - 32) * 8 + y]) match = false;
                }
                if (match) { ch = String.fromCharCode(c); break; }
            }
            out += ch;
        }
        out += '\n';
    }
    return out;
}

/** `zx`: the app's zxDebug, `sp`: its spectrum */
export function lkdosKeys(zx, sp) {
    const press = async (keys) => {
        for (const k of keys) sp.ula.keyDown(k); await zx.runFrames(4);
        for (const k of keys) sp.ula.keyUp(k); await zx.runFrames(6);
    };
    const SYM = { '"': 'p', ',': 'n', ':': 'z', '.': 'm' };
    const type = async (text) => {
        for (const ch of text) {
            if (SYM[ch]) await press(['SYM', SYM[ch]]);
            else if (/[A-Z]/.test(ch)) await press(['CAPS', ch.toLowerCase()]);
            else await press([ch === ' ' ? 'Space' : ch]);
        }
    };
    const extended = async (keys) => { await press(['CAPS', 'SYM']); await press(keys); };
    const enter = async (frames) => { await press(['Enter']); await zx.runFrames(frames); };
    const boot = async () => { sp.reset(); await zx.runFrames(300); await press(['Enter']); };
    const dos = async () => { await type('t'); await extended(['l']); await type('100:'); };     // RANDOMIZE USR 100:
    const cat = async () => { await dos(); await extended(['SYM', '9']); await type('"",'); await enter(400); };
    const load = async (name, isCode, frames = 400) => {
        await dos(); await type('j"' + name + '"');              // J is LOAD
        if (isCode) await extended(['i']);
        await enter(frames);
    };
    const shown = () => screenText(sp).trim().replace(/\s+/g, ' ').slice(0, 160);
    return { press, type, extended, enter, boot, dos, cat, load, shown };
}
