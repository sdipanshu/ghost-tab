"""Build the Chrome Web Store package: dist/ghost-tab-<version>.zip

Only the files the extension needs go in (no docs, tests or README). Paths use forward
slashes, which the store expects (Windows' own zip tools can write backslashes).
"""
import json
import pathlib
import zipfile

ROOT = pathlib.Path(__file__).parent
FILES = [
    "manifest.json", "background.js", "policies.js", "guard.js", "watch.js",
    "popup.html", "popup.js", "receipt.html", "receipt.js", "ui.css",
]
FILES += [f"icons/icon{size}.png" for size in (16, 32, 48, 128)]

manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
assert len(manifest["description"]) <= 132, "store summary is over 132 characters"
out = ROOT / "dist" / f"ghost-tab-{manifest['version']}.zip"
out.parent.mkdir(exist_ok=True)

with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for name in FILES:
        z.write(ROOT / name, name)

with zipfile.ZipFile(out) as z:
    bad = z.testzip()
    assert bad is None, f"corrupt entry: {bad}"
    print(f"{out.relative_to(ROOT)}: {len(z.namelist())} files, {out.stat().st_size:,} bytes")
