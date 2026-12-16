#!/usr/bin/env python3
"""Persistent stdin/stdout edge-tts worker to eliminate Python cold-start latency."""
import asyncio
import json
import sys
import edge_tts


async def synthesize(text: str, voice: str, rate: str, out_path: str) -> None:
    communicate = edge_tts.Communicate(text=text, voice=voice, rate=rate)
    await communicate.save(out_path)


async def main() -> None:
    loop = asyncio.get_running_loop()
    while True:
        line = await loop.run_in_executor(None, sys.stdin.readline)
        if not line:
            break
        raw = line.strip()
        if not raw:
            continue
        try:
            req = json.loads(raw)
            await synthesize(
                str(req.get("text", "")),
                str(req.get("voice", "en-IN-PrabhatNeural")),
                str(req.get("rate", "+12%")),
                str(req.get("out", "/tmp/wednesday-tts.mp3")),
            )
            sys.stdout.write("OK\n")
            sys.stdout.flush()
        except Exception:
            sys.stdout.write("ERR\n")
            sys.stdout.flush()


if __name__ == "__main__":
    asyncio.run(main())
