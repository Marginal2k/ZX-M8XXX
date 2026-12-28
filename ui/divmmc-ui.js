/**
 * ZX-M8XXX - the DivMMC, Z-Controller and SD card rows in Settings, and cards from files
 * @license GPL-3.0
 */
import { storageSet, downloadFile } from '../core/utils.js';
import { ZipLoader } from '../core/loaders/zip.js';
import { buildFatImage } from '../core/fat-image.js';
import { DIVMMC_ROM_SIZE } from '../core/divmmc.js';

const IMAGE_EXT = /\.(mmc|img|hdf|ima|bin|vhd|raw)$/i;
const MIN_IMAGE = 1024 * 1024;          // a smaller .img or .bin is a file to put on a card
const isImage = (f) => IMAGE_EXT.test(f.name) && f.data.length >= MIN_IMAGE;
const leafOf = (name) => name.replace(/\\/g, '/').split('/').filter(Boolean).pop() || name;

/**
 * What a handful of files means: { image } when a card image is among them,
 * else { files } for a new card, and `rom`, the DivMMC ROM, when an esxDOS
 * archive brought one. The esxDOS archive goes to the root of the card, the
 * other archives to a folder each, single files to the root.
 */
export async function readCardFiles(list) {
    const files = [];
    let rom = null;
    for (const f of list) {
        if (isImage(f)) return { image: f, rom };
        if (!/\.zip$/i.test(f.name) || !ZipLoader.isZip(f.data)) {
            files.push(f);
            continue;
        }
        const inside = await ZipLoader.extract(f.data);
        const image = inside.find(isImage);
        if (image) return { image: { name: leafOf(image.name), data: image.data }, rom };
        const sys = inside.find(e => /(^|[\\/])sys[\\/]esxdos\.sys$/i.test(e.name));
        // esxDOS may sit in a folder of its own inside the archive
        const top = sys ? sys.name.slice(0, -'SYS/ESXDOS.SYS'.length) : '';
        for (const e of inside) {
            if (!sys) files.push({ name: f.name.replace(/\.zip$/i, '') + '/' + e.name, data: e.data });
            else if (e.name.startsWith(top)) files.push({ name: e.name.slice(top.length), data: e.data });
        }
        const bin = sys && inside.find(e => /(^|[\\/])esxmmc\.bin$/i.test(e.name));
        if (bin && bin.data.length === DIVMMC_ROM_SIZE) rom = bin.data;
    }
    return { files, rom };
}

/** The card's size in MB for these files: at least 32, with room to save. */
export function cardSizeFor(files) {
    const mb = files.reduce((n, f) => n + f.data.length + 4096, 0) / 1048576;
    let size = 32;
    while (size < mb * 1.5 + 8 && size < 1024) size *= 2;
    return size;
}

export function initDivmmcUI({ getSpectrum, romData, showMessage, onDiskSystemsChanged }) {
    const $ = (id) => document.getElementById(id);
    const sel = $('selDivmmc'), status = $('divmmcStatus'), romName = $('divmmcRomName');
    if (!sel) return null;
    let romFile = '';

    function update() {
        const sp = getSpectrum();
        if (!sp) return;
        sel.value = !sp.divmmcEnabled ? 'off' : sp.divmmcSdOnly ? 'sd' : 'esxdos';
        romName.textContent = romName.title = romFile || (romData['esxmmc.bin'] ? 'esxmmc.bin' : '');
        $('btnNmiDivmmc').disabled = !sp._divmmcRom;
        sp.sdCards.forEach((card, i) => {
            const n = i + 1;
            $('btnSdEject' + n).disabled = $('btnSdSave' + n).disabled = !card.present;
            $('sdCardName' + n).textContent = card.present
                ? `${card.name} (${Math.round(card.sectors / 2048)} MB${card.modified ? ', changed' : ''})` : 'no card';
        });
        $('selZcontroller').value = String(sp.zcontroller.slot);
        $('zcontrollerStatus').textContent = sp.zcontroller.slot && sp.uscOn
            ? 'port $77 is the DMA USC\'s: switch that off' : '';
        const noRom = !romData['esxmmc.bin'] && !sp.divmmc.hasRom();
        let say = '';
        if (sp.divmmcEnabled && !sp._divmmcOn) {
            say = sp.hcIf1 || sp.divmmcSdOnly ? 'not available on this machine' : 'no esxDOS on this machine: only "SD cards only"';
        } else if (sp._divmmcRom) {
            say = 'the other disk interfaces are off meanwhile';
        } else if (sp._divmmcOn) {
            say = (sp.divmmcSdOnly ? '' : 'no esxmmc.bin, so SD cards only; ') + '+D, IF1, FDD 3000, Kempston Disc, Beta 48 are off meanwhile';
        } else if (noRom) {
            say = 'esxDOS needs esxmmc.bin: insert its archive on the Drive tab, or Load ROM';
        }
        status.textContent = status.title = say;
        const zc = sp.zcontroller.slot;
        const readers = [
            sp._divmmcOn && `DivMMC (${sp._divmmcRom ? 'esxDOS' : 'SD cards only'}): both cards`,
            zc && `Z-Controller: ${zc === 3 ? 'both cards' : 'card ' + zc}`,
        ].filter(Boolean);
        $('sdCardReaders').textContent = readers.length ? 'Read by ' + readers.join('; ')
            : 'Nothing reads the cards: switch on DivMMC or Z-Controller on the Machines tab';
    }

    function setRom(bytes, name) {
        getSpectrum().divmmc.loadRom(bytes);                    // throws on a wrong size
        romData['esxmmc.bin'] = new Uint8Array(bytes).buffer;
        romFile = name;
    }

    // Fit it or take it off, and start the machine over: esxDOS boots at $0000
    async function apply() {
        const sp = getSpectrum();
        if (sp.divmmcEnabled && !romData['esxmmc.bin']) {
            try {
                const res = await fetch('roms/esxmmc.bin');
                if (res.ok) romData['esxmmc.bin'] = await res.arrayBuffer();
            } catch (e) { /* not served */ }
        }
        if (sp.divmmcEnabled && !sp.divmmc.hasRom() && romData['esxmmc.bin']) {
            try { sp.divmmc.loadRom(new Uint8Array(romData['esxmmc.bin'])); }
            catch (e) { showMessage(e.message, 'error'); }
        }
        sp.updateBetaDiskPagingFlag();
        if (onDiskSystemsChanged) onDiskSystemsChanged();
        update();
        sp.reset();
    }

    function setMode(mode) {
        const sp = getSpectrum();
        sp.divmmcEnabled = mode !== 'off';
        storageSet('zxm8_divmmc', sp.divmmcEnabled);
        if (mode === 'off') return;
        sp.divmmcSdOnly = mode === 'sd';
        storageSet('zxm8_divmmcSdOnly', sp.divmmcSdOnly);
    }

    const mayReplace = (slot) => {
        const card = getSpectrum().sdCards[slot];
        return !card.modified || confirm(`"${card.name}" was written to and not saved. Lose the changes?`);
    };

    /** Files picked or dropped: an image, or files to make a card of. */
    async function insert(fileList, slot = 0) {
        const list = await Promise.all([...fileList].map(async f =>
            ({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) })));
        if (!list.length || !mayReplace(slot)) return;
        try {
            const got = await readCardFiles(list);
            const sp = getSpectrum(), card = sp.sdCards[slot];
            if (got.image) {
                card.insert(got.image.data, got.image.name);
            } else {
                const name = list.length === 1 ? list[0].name.replace(/\.[^.]*$/, '') + '.img' : 'card.img';
                card.insert(buildFatImage(got.files, cardSizeFor(got.files)), name);
            }
            if (got.rom) setRom(got.rom, 'esxmmc.bin');
            // A card is for something: the DivMMC, unless a Z-Controller is there
            // to read it and no esxDOS came along
            if (!sp.divmmcEnabled && (got.rom || (!sp.zcontroller.slot && (romData['esxmmc.bin'] || sp.divmmc.hasRom())))) {
                setMode('esxdos');
            }
            // esxDOS looks for its card at the start; other programs when they like
            const boots = sp.divmmcEnabled && !sp.divmmcSdOnly && (got.rom || sp._divmmcWantsRom() || !!romData['esxmmc.bin']);
            if (boots) await apply();
            else update();
            showMessage(`SD card ${slot + 1}: ${card.name}, ${Math.round(card.sectors / 2048)} MB` +
                (boots ? ' (machine reset)' : sp._divmmcOn || sp.zcontroller.slot ? ''
                    : '. Switch on DivMMC or Z-Controller (Settings \u2192 Machines) to read it'));
        } catch (e) {
            update();
            showMessage('SD card: ' + e.message, 'error');
        }
    }

    sel.addEventListener('change', async () => {
        setMode(sel.value);
        await apply();
        const sp = getSpectrum();
        if (sp.divmmcEnabled && !sp._divmmcOn) showMessage('DivMMC: ' + status.textContent, 'error');
        else showMessage(!sp._divmmcOn ? 'DivMMC off (machine reset)'
            : `DivMMC on, ${sp._divmmcRom ? 'esxDOS' : 'SD cards only'} (machine reset)`);
    });
    $('btnLoadDivmmcRom').addEventListener('click', () => $('romDivmmcInput').click());
    $('romDivmmcInput').addEventListener('change', async (e) => {
        const file = e.target.files[0];
        e.target.value = '';
        if (!file) return;
        try {
            setRom(new Uint8Array(await file.arrayBuffer()), file.name);
            await apply();
            showMessage('DivMMC ROM loaded: ' + file.name + ' (machine reset)');
        } catch (err) { showMessage(err.message, 'error'); }
    });
    $('btnNmiDivmmc').addEventListener('click', () => getSpectrum().triggerDivmmcNmi());
    $('selZcontroller').addEventListener('change', (e) => {
        const n = parseInt(e.target.value, 10);
        getSpectrum().zcontroller.setSlot(n);
        storageSet('zxm8_zcontroller', n);
        update();
        showMessage(n ? 'Z-Controller: ' + e.target.selectedOptions[0].text : 'Z-Controller off');
    });
    [0, 1].forEach((slot) => {
        const n = slot + 1, input = $('sdCardInput' + n);
        $('btnSdInsert' + n).addEventListener('click', () => input.click());
        input.addEventListener('change', async () => {
            const files = [...input.files];
            input.value = '';
            await insert(files, slot);
        });
        $('btnSdEject' + n).addEventListener('click', () => {
            if (!mayReplace(slot)) return;
            getSpectrum().sdCards[slot].eject();
            update();
            showMessage(`SD card ${n} ejected`);
        });
        $('btnSdSave' + n).addEventListener('click', () => {
            const card = getSpectrum().sdCards[slot];
            downloadFile(card.name || 'card.img', card.image);
            card.modified = false;
            update();
        });
    });
    // Written to by the machine: nothing tells the row, so it asks while shown
    setInterval(() => { if (status.offsetParent || $('sdCardReaders').offsetParent) update(); }, 1000);

    update();
    return { update, insert };
}
