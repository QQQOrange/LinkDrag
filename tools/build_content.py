#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Build extension/content.js (and the lightweight subframe bridge) from source.

The content script is a large, hand-maintained browser program.  Keeping the
canonical source next to the extension artifact makes the build deterministic:
this script only stamps the manifest version into the generated files.

Two artifacts are derived from the same source:

* extension/content.js      — the full bundle, injected into top-level frames.
* extension/frame_bridge.js — everything up to the end of the §8 subframe
  bridge block.  Subframes only ever execute that prefix (the block ends with
  `return;`), so shipping the full 1 MB bundle to every ad/analytics iframe
  wasted tens of milliseconds of parse time per frame.  The bridge keeps the
  exact same code path for preview iframes while shrinking the per-frame script
  from ~1.1 MB to ~140 KB.

Usage:
    python tools/build_content.py
    python tools/build_content.py --check

`--check` exits non-zero when either generated file is out of date.  It is
useful in CI and before packaging a release.
"""
from __future__ import annotations

import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
SOURCE = ROOT / "src" / "extension.content.js"
MANIFEST = ROOT / "extension" / "manifest.json"
OUT = ROOT / "extension" / "content.js"
BRIDGE_OUT = ROOT / "extension" / "frame_bridge.js"
VERSION_TOKEN = "__LPS_VERSION__"

# Start of the §9 section: everything before it is the shared prefix plus the
# `if (!TOP) { ... return; }` block.  Subframes returned at the end of §8, so
# the generated bridge can end right after that block.
BRIDGE_END_MARKER = (
    "\n  /* ==================================================================================\n"
    "   *  §9 宿主状态"
)


def _manifest_version() -> str:
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8-sig"))
    version = str(manifest.get("version", "")).strip()
    if not version:
        raise SystemExit("[build] manifest.json has no version")
    return version


def _source_text() -> str:
    source = SOURCE.read_text(encoding="utf-8")
    if VERSION_TOKEN not in source:
        raise SystemExit(f"[build] {VERSION_TOKEN} missing from {SOURCE}")
    return source


def build() -> str:
    version = _manifest_version()
    output = _source_text().replace(VERSION_TOKEN, version)
    if VERSION_TOKEN in output:
        raise SystemExit("[build] unresolved version token in output")
    return output


def build_bridge() -> str:
    """Return the standalone subframe bridge derived from the canonical source."""
    full = build()
    marker_at = full.find(BRIDGE_END_MARKER)
    if marker_at < 0:
        raise SystemExit("[build] §9 marker missing; cannot derive frame_bridge.js")
    prefix = full[:marker_at].rstrip() + "\n"
    guard = "  'use strict';\n"
    if guard not in prefix:
        raise SystemExit("[build] strict-mode preamble missing from content source")
    # Top frames load both frame_bridge.js and content.js (manifest cannot scope
    # a content script to subframes only).  Leave before touching the shared
    # __LPS_EXTENSION_V21_LOADED__ flag, otherwise content.js would bail out.
    top_skip = (
        "  'use strict';\n"
        "  // Top frames run the full content bundle; this file is for subframes.\n"
        "  if (window.self === window.top) return;\n"
    )
    prefix = prefix.replace(guard, top_skip, 1)
    # The source nests two IIFEs around the shared core (preamble + core), so
    # the derived bridge needs the same two closing statements at its end.
    output = prefix + "})();\n})();\n"
    if VERSION_TOKEN in output:
        raise SystemExit("[build] unresolved version token in frame bridge")
    return output


def _write_or_check(path: pathlib.Path, text: str, check: bool) -> bool:
    if check:
        current = path.read_text(encoding="utf-8") if path.exists() else ""
        if current != text:
            print(f"[build] {path} is out of date; run python tools/build_content.py", file=sys.stderr)
            return False
        print(f"[build] {path} is up to date ({len(text):,} chars)")
        return True
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8", newline="\n")
    print(f"[build] wrote {path} ({len(text):,} chars)")
    return True


def main() -> int:
    check = "--check" in sys.argv[1:]
    artifacts = [(OUT, build()), (BRIDGE_OUT, build_bridge())]
    ok = True
    for path, text in artifacts:
        if not _write_or_check(path, text, check):
            ok = False
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
