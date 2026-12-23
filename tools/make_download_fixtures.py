#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Create small, valid media fixtures for the download-engine tests.

The download engine has to merge fragmented MP4 (Bilibili/YouTube DASH, HLS
fMP4) and demux MPEG-TS (HLS), which is hard to verify against a 1 GB movie.
This script downloads a couple of seconds of real public streams and stores
them under ``test/fixtures``:

  bili_video.mp4 / bili_audio.mp4 ......... Bilibili DASH fMP4 (init + head)
  ts_seg1.ts / ts_seg2.ts ................. real MPEG-TS (H.264 + AAC)
  apple_fmp4_video.mp4 / apple_fmp4_audio.mp4 ... short HLS fMP4 rendition

The fixtures are fetched from public demo URLs.  They are only used by tests;
nothing is bundled into the extension.
"""
from __future__ import annotations

import json
import pathlib
import struct
import subprocess
import sys
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parents[1]
OUT = ROOT / "test" / "fixtures"
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
APPLE_TS = "https://devstreaming-cdn.apple.com/videos/streaming/examples/bipbop_4x3"
BILI_VIEW = "https://api.bilibili.com/x/web-interface/view?bvid=BV1GJ411x7h7"
BILI_PLAY = ("https://api.bilibili.com/x/player/playurl?bvid=BV1GJ411x7h7&cid={cid}"
             "&fnval=4048&fnver=0&fourk=1&platform=pc&high_quality=1")


def curl(url: str, byte_range: str = "") -> bytes:
    command = [
        "curl.exe", "-sS", "-L", "--max-time", "120",
        "-H", f"User-Agent: {UA}",
        "-H", "Accept: */*",
        "-H", "Referer: " + ("https://www.bilibili.com/" if "bilibili" in url or "bilivideo" in url
                              else "https://devstreaming-cdn.apple.com/"),
    ]
    if byte_range:
        command += ["-r", byte_range]
    command.append(url)
    result = subprocess.run(command, capture_output=True)
    if result.returncode != 0 or not result.stdout:
        raise RuntimeError(result.stderr.decode("utf-8", "replace")[:200])
    return result.stdout


def text(url: str) -> str:
    return curl(url).decode("utf-8", "replace")


def url_join(base: str, part: str) -> str:
    from urllib.parse import urljoin
    return urljoin(base, part) if part else ""


def media_segments(playlist: str, base: str) -> tuple[str, list[tuple[str, str]]]:
    """Return (init_url, [(url, byte_range), ...]) honouring EXT-X-BYTERANGE."""
    init = ""
    segments: list[tuple[str, str]] = []
    pending_range = ""
    last_url = ""
    for raw in playlist.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("#EXT-X-MAP:"):
            blob = line.split('URI="', 1)[1]
            init = url_join(base, blob.split('"', 1)[0])
            continue
        if line.startswith("#EXT-X-BYTERANGE:"):
            pending_range = line.split(":", 1)[1].strip()
            continue
        if line.startswith("#"):
            continue
        url = url_join(base, line) if line != last_url else last_url
        last_url = url
        segments.append((url, pending_range))
        pending_range = ""
    return init, segments


def boxes(data: bytes):
    pos = 0
    while pos + 8 <= len(data):
        size = struct.unpack(">I", data[pos:pos + 4])[0]
        typ = data[pos + 4:pos + 8].decode("latin1")
        header = 8
        if size == 1:
            size = struct.unpack(">Q", data[pos + 8:pos + 16])[0]
            header = 16
        if size < header:
            return
        yield typ, pos, size
        pos += size


def trim_fmp4(data: bytes, keep_fragments: int) -> bytes:
    fragments = 0
    end = 0
    previous = ""
    for typ, pos, size in boxes(data):
        end = pos + size
        if typ == "mdat" and previous == "moof":
            fragments += 1
            if fragments >= keep_fragments:
                break
        previous = typ
    return data[:end]


def write(name: str, data: bytes) -> None:
    path = OUT / name
    path.write_bytes(data)
    print(f"[fixture] {name}: {len(data):,} bytes")


def make_bilibili() -> None:
    view = json.loads(text(BILI_VIEW))
    cid = view["data"]["cid"]
    play = json.loads(text(BILI_PLAY.format(cid=cid)))
    dash = play["data"]["dash"]
    video = next(item for item in dash["video"]
                 if item["id"] == 16 and str(item.get("codecs", "")).startswith("avc"))
    audio = sorted(dash["audio"], key=lambda item: item.get("bandwidth", 0))[0]
    write("bili_video.mp4", trim_fmp4(curl(video["baseUrl"]), 3))
    write("bili_audio.mp4", trim_fmp4(curl(audio["baseUrl"]), 3))


def make_ts() -> None:
    playlist = text(f"{APPLE_TS}/gear1/prog_index.m3u8")
    init, segments = media_segments(playlist, f"{APPLE_TS}/gear1/")
    if init:
        write("ts_init.mp4", curl(init))
    for index, (segment, byte_range) in enumerate(segments[:2], start=1):
        write(f"ts_seg{index}.ts", curl(segment, byte_range))


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    failures = []
    for name, step in (("mpeg-ts", make_ts), ("bilibili", make_bilibili)):
        try:
            step()
        except Exception as error:  # network failures should not hide other steps
            failures.append(f"{name}: {error}")
            print(f"[fixture] {name} failed: {error}", file=sys.stderr)
    if failures:
        print("[fixture] incomplete fixture set", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
