#!/usr/bin/env python3
"""Generate extension/settings-schema.js from src/extension.content.js.

The options page and the in-page panel must expose the same settings, so the
schema is generated from the single source of truth (the content script) and
shipped as a tiny standalone file.
"""
import pathlib
import re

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


def main():
    src = SRC.read_bytes().decode("utf-8").replace("\r\n", "\n")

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

    OUT.write_text(
        "/* Generated from src/extension.content.js — do not edit by hand.\n"
        " * Shared by the in-page panel and the options page so both expose the same\n"
        " * settings.  Regenerate with tools/build_settings_schema.py. */\n"
        "(() => {\n"
        "  'use strict';\n"
        + "\n".join(decls) + "\n"
        "  window.__LPS_SETTINGS_SCHEMA__ = " + schema + ";\n"
        "  window.__LPS_SETTINGS_DEFAULTS__ = " + defaults + ";\n"
        "})();\n",
        encoding="utf-8",
    )
    print("[settings] wrote %s (%d bytes)" % (OUT, OUT.stat().st_size))


if __name__ == "__main__":
    main()
