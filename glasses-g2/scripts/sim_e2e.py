#!/usr/bin/env python3
"""End-to-end run of the glasses app in Even's G2 simulator against a running hub.

Drives the simulator's automation API (`--automation-port`): swipes and taps through every
screen, checks what each screen says (the app's `?debug=1` console lines), saves a glasses
screenshot of each, and records a voice note by playing a WAV into a virtual microphone
(PulseAudio null sink `fakemic`, its monitor the default source; see README "Simulator").

    python3 scripts/sim_e2e.py --sim http://127.0.0.1:9898 --out test-output \
        [--speech note16.wav] [--expect-conversation "Coffee"]

Exits non-zero on the first failed check. Uses only fictional data.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
import urllib.request
from pathlib import Path


class Sim:
    def __init__(self, base: str, out: Path) -> None:
        self.base = base.rstrip("/")
        self.out = out
        self.last_id = -1
        self.views: list[dict] = []

    def _req(self, method: str, path: str, body: dict | None = None) -> bytes:
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.base + path, data=data, method=method,
                                     headers={"Content-Type": "application/json"} if data else {})
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.read()

    def console(self) -> list[dict]:
        q = f"?since_id={self.last_id}" if self.last_id >= 0 else ""
        entries = json.loads(self._req("GET", "/api/console" + q))["entries"]
        if entries:
            self.last_id = max(e["id"] for e in entries)
        for e in entries:
            msg = e["message"]
            if msg.startswith("ATHENA_VIEW "):
                self.views.append(json.loads(msg[len("ATHENA_VIEW "):]))
            elif e["level"] in ("error", "warn") or msg.startswith("["):
                print(f"  console {e['level']}: {msg[:200]}")
        return entries

    def wait_for(self, pred, what: str, timeout: float = 60) -> dict:
        end = time.time() + timeout
        while time.time() < end:
            self.console()
            for v in reversed(self.views):
                if v.get("body") != "Loading…" and pred(v):
                    return v
            time.sleep(0.3)
        last = self.views[-1] if self.views else None
        raise AssertionError(f"timed out waiting for {what}; last view: {last}")

    def wait_log(self, needle: str, timeout: float = 60) -> None:
        end = time.time() + timeout
        seen: list[str] = []
        while time.time() < end:
            seen += [e["message"] for e in self.console()]
            if any(needle in m for m in seen):
                return
            time.sleep(0.3)
        raise AssertionError(f"timed out waiting for {needle!r}")

    def act(self, action: str, settle: float = 0.6) -> None:
        self.views.clear()
        self._req("POST", "/api/input", {"action": action})
        time.sleep(settle)

    def shot(self, name: str) -> Path:
        time.sleep(0.4)
        p = self.out / f"{name}.png"
        p.write_bytes(self._req("GET", "/api/screenshot/glasses"))
        print(f"  screenshot {p}")
        return p


def lit_pixels(png: Path) -> int:
    from PIL import Image

    img = Image.open(png)  # RGBA: lit pixels have alpha > 0
    return sum(1 for px in img.convert("RGBA").tobytes()[3::4] if px > 0)


def check(cond: bool, what: str) -> None:
    print(("  ok   " if cond else "  FAIL ") + what)
    if not cond:
        raise AssertionError(what)


def text_view(title: str):
    return lambda v: v.get("type") == "text" and v["header"].startswith(title)


def list_view(title: str):
    return lambda v: v.get("type") == "list" and v["header"].startswith(title)


def has(*words: str):
    return lambda v: any(w in v.get("body", "") for w in words)


def body(v: dict) -> str:
    return v.get("body") or "\n".join(v.get("items") or [])


def home(sim: Sim) -> None:
    """Back to Home: double taps until the list of six entries shows."""
    for _ in range(4):
        if sim.views and (sim.views[-1].get("items") or [""])[0].startswith("Today"):
            return
        sim.act("double_click", 1.0)
        sim.console()


def select(sim: Sim, index: int, current: int = 0) -> None:
    """Move the list cursor from `current` to `index` and tap."""
    for _ in range(index - current):
        sim.act("down", 0.4)
    for _ in range(current - index):
        sim.act("up", 0.4)
    sim.act("click", 0.5)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--sim", default="http://127.0.0.1:9898")
    ap.add_argument("--out", default="test-output")
    ap.add_argument("--speech", help="16 kHz mono WAV to play into the virtual mic")
    ap.add_argument("--sink", default="fakemic")
    ap.add_argument("--expect-conversation", default="")
    a = ap.parse_args()
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    sim = Sim(a.sim, out)

    print("start")
    check(sim._req("GET", "/api/ping").strip() in (b"pong", b'"pong"'), "simulator answers")
    sim.wait_log("ATHENA_G2_READY", 90)
    v = sim.wait_for(lambda v: v.get("type") == "list", "home")
    # The Today and To-dos rows gain "· next 14:30 Standup" and "(3)" once fetched.
    check([i.split(" ")[0] for i in v["items"][:4]] == ["Today", "Calendar", "To-dos", "Conversations"],
          "home lists the screens")
    check(lit_pixels(sim.shot("01-home")) > 500, "home is drawn on the glasses")

    print("today")
    select(sim, 0)
    v = sim.wait_for(text_view("Today"), "today")
    sim.shot("02-today")
    text = body(v)
    while "▼" in v["footer"]:  # the to-dos may be on a later page
        sim.act("down", 0.6)
        v = sim.wait_for(text_view("Today"), "next Today page")
        text += "\n" + body(v)
    check("Couldn't" not in text, "today loaded every part")
    check("to-do" in text or "No open" in text, "today shows to-dos")
    home(sim)

    print("calendar")
    select(sim, 1)
    v = sim.wait_for(text_view("Calendar"), "calendar")
    check(has("Today", "Tomorrow", "Nothing")(v), "calendar groups by day")
    sim.shot("03-calendar")
    home(sim)

    print("to-dos")
    select(sim, 2)
    v = sim.wait_for(list_view("To-dos"), "to-dos")
    check(all(i.startswith(("□", "■", "Nothing", "Next ›")) for i in v["items"]), "to-dos are a checklist")
    sim.shot("04-todos")
    first = v["items"][0]
    if first.startswith("□"):
        sim.act("click", 0.6)
        v = sim.wait_for(lambda v: "Tick off?" in v.get("body", ""), "confirm")
        sim.shot("05-todo-confirm")
        sim.act("click", 1.0)
        v = sim.wait_for(list_view("To-dos"), "ticked")
        check(v["items"][0].startswith("■"), f"ticked off: {v['items'][0]}")
        sim.shot("06-todo-done")
    home(sim)

    print("conversations")
    select(sim, 3)
    v = sim.wait_for(list_view("Conversations"), "conversations", 90)
    rows = v["items"]
    print("   ", rows[:5])
    check(len(rows) > 0 and rows[0] != "No conversations yet", "conversations listed")
    if a.expect_conversation:
        check(any(a.expect_conversation in r for r in rows), f"lists {a.expect_conversation!r}")
    sim.shot("07-conversations")
    sim.act("click", 0.6)
    v = sim.wait_for(lambda v: v.get("type") == "text" and v["footer"].endswith("double-tap back"),
                     "conversation", 60)
    print("   ", v["body"][:160].replace("\n", " | "))
    check(len(v["body"]) > 20, "conversation text shown")
    sim.shot("08-conversation")
    if v["footer"].startswith("1/"):
        sim.act("down", 0.8)
        v = sim.wait_for(lambda v: v.get("footer", "").startswith("2/"), "page 2")
        sim.shot("09-conversation-p2")
    sim.act("double_click", 0.8)
    sim.wait_for(list_view("Conversations"), "back to list")
    home(sim)

    if a.speech:
        print("record a voice note")
        select(sim, 5)
        sim.wait_for(has("Tap to start"), "record screen")
        sim.shot("10-record-ready")
        sim.act("click", 1.0)
        sim.wait_for(has("Recording"), "recording")
        play = subprocess.run(["paplay", "--device", a.sink, a.speech],
                              capture_output=True, text=True)
        check(play.returncode == 0, f"played {a.speech} into the virtual mic {play.stderr.strip()}")
        v = sim.wait_for(lambda v: has("Recording")(v) and "█" in v["body"], "level meter", 10)
        sim.shot("11-recording")
        time.sleep(1.0)
        sim.act("click", 1.0)
        v = sim.wait_for(has("saved", "nothing recorded", "Tap to start"), "saved", 120)
        print("   ", v["body"].replace("\n", " | "))
        check("saved" in v["body"], "voice note reached Athena")
        sim.shot("12-saved")
        home(sim)

    print("exit dialog")
    home(sim)
    sim.act("double_click", 1.0)
    sim.shot("13-exit-dialog")
    print("all checks passed")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except AssertionError as e:
        print(f"FAILED: {e}")
        sys.exit(1)
