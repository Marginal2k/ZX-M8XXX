// player-disk-set.js — ◀ Disk ▶ in a player's bar, for a release on more
// than one disk (ui/disk-set-ui.js keeps the Spectrum's set, ui/sam-app.js
// the SAM's). Hidden until there is a set; the label says which disk is in.
//
//   const c = diskSetControls(bar);
//   c.prev / c.next   the buttons (the caller wires them)
//   c.show(active, label, title)

export function diskSetControls(bar) {
    const box = document.createElement('span');
    box.className = 'zxm8-diskset';
    box.style.display = 'none';
    const button = (text, title) => {
        const b = document.createElement('button');
        b.textContent = text; b.title = title;
        b.addEventListener('click', (e) => e.preventDefault());
        return b;
    };
    const prev = button('◀', 'Previous disk');
    const next = button('▶', 'Next disk');
    const label = document.createElement('span');
    label.className = 'zxm8-diskset-label';
    box.append(prev, label, next);
    bar.append(box);
    return {
        box, prev, next, label,
        show(active, text = '', title = '') {
            box.style.display = active ? 'inline-flex' : 'none';
            label.textContent = text;
            label.title = title;
        },
    };
}
