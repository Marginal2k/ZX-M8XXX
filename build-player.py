#!/usr/bin/env python3
"""Copy the player and only what it needs into one folder, for a site to serve.

    python build-player.py [OUT]          (default: dist/player)

What goes in:
  player.html, and every module it imports (followed through the import
  graph, static and dynamic), the files the code fetches by path, the
  licences, the stylesheets it links and their @imports,
  lib/pako.min.js, data/boot/*, and the ROMs from roms/ that the copied code
  names. roms/ is not in the repository: the ROMs are whatever this checkout
  holds, and whoever serves the folder decides whether they may.

The folder is served as it is: the player fetches roms/ and data/boot/ next to
player.html.
"""
import os
import re
import shutil
import sys

ROOT = os.path.dirname(os.path.abspath(__file__))
IMPORT_RE = re.compile(r"""(?:\bimport\s*(?:[\w*{}\s,]+?\s*from\s*)?|\bimport\s*\(\s*|\bexport\s*[\w*{}\s,]+?\s*from\s*)['"](\.{1,2}/[^'"]+)['"]""")
CSS_IMPORT_RE = re.compile(r"""@import\s+(?:url\()?['"]([^'"]+)['"]""")
LINK_RE = re.compile(r"""<(?:link[^>]+href|script[^>]+src)=["']([^"':]+)["']""")


def follow_js(start_files):
    seen, todo = set(), list(start_files)
    while todo:
        rel = todo.pop()
        if rel in seen:
            continue
        seen.add(rel)
        src = open(os.path.join(ROOT, rel), encoding='utf-8').read()
        for spec in IMPORT_RE.findall(src):
            dep = os.path.normpath(os.path.join(os.path.dirname(rel), spec)).replace('\\', '/')
            if os.path.isfile(os.path.join(ROOT, dep)):
                todo.append(dep)
    return seen


def follow_css(start_files):
    seen, todo = set(), list(start_files)
    while todo:
        rel = todo.pop()
        if rel in seen or not os.path.isfile(os.path.join(ROOT, rel)):
            continue
        seen.add(rel)
        src = open(os.path.join(ROOT, rel), encoding='utf-8').read()
        for spec in CSS_IMPORT_RE.findall(src):
            todo.append(os.path.normpath(os.path.join(os.path.dirname(rel), spec)).replace('\\', '/'))
    return seen


def main():
    out = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, 'dist', 'player'))
    if os.path.exists(out):
        shutil.rmtree(out)
    html = open(os.path.join(ROOT, 'player.html'), encoding='utf-8').read()
    linked = LINK_RE.findall(html)
    inline = [os.path.normpath(s).replace('\\', '/') for s in IMPORT_RE.findall(html)]
    js = follow_js(inline + [p for p in linked if p.endswith('.js') and p.startswith(('ui/', 'core/'))])
    # Files the code fetches by path rather than imports: an AudioWorklet
    # module, a JSON table, an HTML fragment. Paths without ./ are the page's
    # (the folder of player.html); new URL('..', import.meta.url) is the module's.
    extra = set()
    for rel in list(js):
        src = open(os.path.join(ROOT, rel), encoding='utf-8').read()
        for spec in re.findall(r"""new URL\(\s*['"](\.{1,2}/[^'"]+)['"]\s*,\s*import\.meta\.url""", src):
            extra.add(os.path.normpath(os.path.join(os.path.dirname(rel), spec)).replace('\\', '/'))
        for spec in re.findall(r"""['"]((?:core|ui|data|html)/[\w./-]+\.(?:js|json|html))['"]""", src):
            extra.add(spec)
    extra = {f for f in extra if os.path.isfile(os.path.join(ROOT, f))}
    js |= follow_js([f for f in extra if f.endswith('.js')])
    css = follow_css([p for p in linked if p.endswith('.css')])
    files = {'player.html'} | js | css | extra | {p for p in linked if p.startswith('lib/')}
    # The licences: the repository's, and those beside the code copied
    files |= {f for f in ('LICENSE', 'README.md') if os.path.isfile(os.path.join(ROOT, f))}
    for d in {os.path.dirname(f) for f in js}:
        for f in os.listdir(os.path.join(ROOT, d)):
            if f.upper().startswith('LICENSE'):
                files.add(f'{d}/{f}')
    boot = os.path.join(ROOT, 'data', 'boot')
    files |= {'data/boot/' + f for f in os.listdir(boot)}

    # The ROMs (and the SAM's SAMDOS .sbt, Pro-DOS's system disk prodos.dsk)
    # the copied code names, with the licences beside them in roms/, copied under
    # the name the code uses: a checkout on Windows may hold 48.ROM where the
    # code asks for 48.rom, and the server's file names are case-sensitive
    code = ''.join(open(os.path.join(ROOT, f), encoding='utf-8').read() for f in js)
    named = set(re.findall(r"""['"]([\w.+-]+\.(?:rom|sbt|dsk))['"]""", code, re.I))
    roms_dir = os.path.join(ROOT, 'roms')
    on_disk = {f.lower(): f for f in os.listdir(roms_dir)} if os.path.isdir(roms_dir) else {}
    roms = {n: on_disk[n.lower()] for n in named if n.lower() in on_disk}
    copies = {rel: rel for rel in files}
    copies.update({'roms/' + n: 'roms/' + f for n, f in roms.items()})
    copies.update({'roms/' + f: 'roms/' + f for f in on_disk.values() if f.upper().startswith('LICENSE')})

    size = 0
    for rel, src in sorted(copies.items()):
        dst = os.path.join(out, rel)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copyfile(os.path.join(ROOT, src), dst)
        size += os.path.getsize(dst)
    files = copies
    print(f'{len(files)} files ({len(js)} modules, {len(roms)} ROMs), {size // 1024} KB -> {out}')
    if not roms:
        print('warning: no ROMs copied (roms/ is empty or missing)')


if __name__ == '__main__':
    main()
