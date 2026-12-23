#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Generate extension/settings-schema.js from src/extension.content.js.

The options page and the in-page panel must expose the same settings, so the
schema is generated from the single source of truth (the content script) and
shipped as a tiny standalone file.

Usage:
    python tools/build_settings_schema.py
    python tools/build_settings_schema.py --check

`--check` exits non-zero when the generated file is out of date.
"""
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = ROOT / "src" / "extension.content.js"
OUT = ROOT / "extension" / "settings-schema.js"


def bracket_slice(text, start):
    depth = 0
    for index in range(start, len(text)):
        if text[index] in "[{":
            depth += 1
        elif text[index] in "]}":
            depth -= 1
            if depth == 0:
                return text[start:index + 1]
    raise SystemExit("unbalanced literal at %d" % start)


def render(src):
    pos = src.index("    ['触发方式'],\n")
    start = src.rindex("[\n", 0, pos)
    schema = bracket_slice(src, start)

    dpos = src.index("  const DEFAULTS = {\n")
    dstart = src.index("{", dpos)
    defaults = bracket_slice(src, dstart)

    # Inline the constants the schema references so the generated file stands alone.
    names = sorted(set(re.findall(r"\b([A-Z][A-Z0-9_]{2,})\b", schema)))
    decls = []
    for name in names:
        match = re.search(r"^  const " + name + r" = ", src, re.M)
        if not match:
            continue
        value = bracket_slice(src, match.end())
        decls.append("  const " + name + " = " + value + ";")

    return (
        "/* Generated from src/extension.content.js — do not edit by hand.\n"
        " * Shared by the in-page panel and the options page so both expose the same\n"
        " * settings.  Regenerate with tools/build_settings_schema.py. */\n"
        "(() => {\n"
        "  'use strict';\n"
        + "\n".join(decls) + "\n"
        "  window.__LPS_SETTINGS_SCHEMA__ = " + schema + ";\n"
        "  window.__LPS_SETTINGS_DEFAULTS__ = " + defaults + ";\n"
        "})();\n"
    )


def main():
    check = "--check" in sys.argv[1:]
    src = SRC.read_bytes().decode("utf-8").replace("\r\n", "\n")
    text = render(src)
    if check:
        current = OUT.read_text(encoding="utf-8") if OUT.exists() else ""
        if current != text:
            print("[settings] %s is out of date; run python tools/build_settings_schema.py" % OUT, file=sys.stderr)
            return 1
        print("[settings] %s is up to date (%d bytes)" % (OUT, len(text.encode("utf-8"))))
        return 0
    OUT.write_text(text, encoding="utf-8", newline="\n")
    print("[settings] wrote %s (%d bytes)" % (OUT, OUT.stat().st_size))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
