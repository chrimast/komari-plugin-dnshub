#!/usr/bin/env python3
"""Build dist/dnshub.zip and its SHA-256 file."""
import hashlib
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "dist" / "dnshub.zip"
FILES = ["LICENSE", "NOTICE", "komari-plugin.json", "script.js", "dnshub/core.js", "dnshub/index.js", "dnshub/url.js"]
FILES += [p.relative_to(ROOT).as_posix() for p in sorted((ROOT / "pages").rglob("*")) if p.is_file()]

OUT.parent.mkdir(exist_ok=True)
with ZipFile(OUT, "w", ZIP_DEFLATED) as z:
    for name in FILES:
        z.write(ROOT / name, name)
digest = hashlib.sha256(OUT.read_bytes()).hexdigest()
(ROOT / "dist" / "dnshub.zip.sha256").write_text(digest + "  dnshub.zip\n")
print(OUT, digest)
