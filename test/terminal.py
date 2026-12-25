import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import subprocess
import tempfile
import termios
import time
from contextlib import contextmanager
from pathlib import Path


@contextmanager
def terminal(home, host, *args, background="15;0", plain=True):
    master, slave = pty.openpty()

    def resize(columns, rows):
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))

    def wait_for(marker, keys=b"", size=None):
        if size:
            resize(*size)
            child.send_signal(signal.SIGWINCH)
        if keys:
            os.write(master, keys)
        deadline = time.monotonic() + 10
        data = b""
        while marker not in data:
            left = deadline - time.monotonic()
            assert left > 0 and select.select([master], [], [], left)[0], (marker, data)
            data += os.read(master, 16384)
        assert b"private" not in data and b"786501" not in data
        return data

    resize(52, 16)
    before = termios.tcgetattr(slave)
    env = dict(os.environ, HOME=home, USERPROFILE=home, TERM="xterm-256color", COLORTERM="truecolor", COLORFGBG=background)
    env.pop("NO_COLOR", None)
    env.pop("FORCE_COLOR", None)
    if plain:
        env["NO_COLOR"] = "1"
    with subprocess.Popen(
        [os.path.abspath("node_modules/.bin/theseus"), *args, "--host", os.path.abspath(host)],
        cwd=home, stdin=slave, stdout=slave, stderr=slave, env=env
    ) as child:
        try:
            yield wait_for
            end = wait_for(b"\x1b[?1049l", b"\x04")
            assert b"\x1b[?2004l\x1b[?25h" in end
            assert plain or background != "15;0" or b"\x1b[0m" in end
            assert child.wait(timeout=5) == 0
            assert termios.tcgetattr(slave) == before
        finally:
            if child.poll() is None:
                child.kill()
            os.close(master)
            os.close(slave)


def check(background, color, plain=False):
    with tempfile.TemporaryDirectory() as home, terminal(
        home, "terminal-host.mjs", background=background, plain=plain
    ) as wait_for:
        first = wait_for(b"Ctrl+D to exit.")
        assert b"_______ _" in first
        assert (b"\x1b[38;2;255;219;34m" in first) == color
        assert (b"\x1b[48;2;9;9;9m" in first) == color
        assert (b"\x1b[38;2;255;255;255m" in first) == color
        assert (b"\x1b[48;2;255;219;34m" in first) == color
        assert b"\x1b]" not in first
        if not color:
            assert not re.search(rb"\x1b\[[0-9;]*m", first)
        wait_for("猫".encode(), b"\x1b[200~/sessions\r\n" + "猫".encode() + b"\x1b[201~")
        narrow = wait_for(b"Ctrl+D to exit.", size=(42, 16))
        assert b"Theseus" in narrow and b"_______ _" not in narrow
        assert b"/sessions" in narrow and "猫".encode() in narrow
        output = wait_for(b"Ctrl+D to exit.", b"\r")
        assert b"Reading." in output
        assert output.count('Received "/sessions\\n猫"'.encode()) == 1
        wait_for(b"Draft in flight.", b"wait\r")
        stopped = wait_for(b"Ctrl+D to exit.", b"\x03")
        assert b"Stopped." in stopped and b"Obsolete" not in stopped


def approval():
    screen = {}

    def focus(data, expected=b"> Allow once"):
        for change in re.finditer(rb"\x1b\[2J|\x1b\[(\d+);1H\x1b\[2K([^\x1b]*)", data):
            if change[1]:
                screen[int(change[1])] = change[2]
            else:
                screen.clear()
        assert [row for row in screen.values() if row.startswith(b"> ")] == [expected], screen
        assert b"Hold this order?" in screen.values() and b"order 218" in screen.values(), screen

    with tempfile.TemporaryDirectory() as home, terminal(home, "terminal-host.mjs") as wait_for:
        Path(home, "long").touch()
        wait_for(b"Ctrl+D to exit.")
        wait_for(b"Ctrl+D to exit", size=(30, 7))
        focus(wait_for(b"Ctrl+C stops.", b"notebook\r"), b"> Decline")
        focus(wait_for(b"> Allow once", b"\x1b[B"))
        focus(wait_for(b"Delivery note 2", b"\x1b[5~\x1b[6~"))
        focus(wait_for(b"Delivery note 1", b"\x1b[5~"))
        focus(wait_for(b"> Allow once", size=(18, 5)))
        focus(wait_for(b"Delivery note 2", b"\x1b[6~"))
        focus(wait_for(b"Ctrl+C stops.", size=(30, 7)))
        assert not Path(home, "receipt").exists()
        wait_for(b"Order held.", b"\r")
        assert Path(home, "receipt").exists()


def picker():
    with tempfile.TemporaryDirectory() as home, terminal(home, "terminal-host.mjs") as wait_for:
        wait_for(b"Ctrl+D to exit.")
        for index in range(8):
            if index:
                wait_for(b"Ctrl+D to exit.", b"\x0e")
            wait_for(b"Ctrl+D to exit.", f"topic {index}\r".encode())
        wait_for(b"Ctrl+D to exit", size=(30, 7))
        wait_for(b"> topic 7", b"/sessions\r")
        wait_for(b"> topic 4", b"\x1b[6~")
        wait_for(b"> topic 4", size=(18, 5))
        wait_for(b"> topic 4", b"\t")
        wait_for(b"> topic 4", b"\x1b")
        wait_for(b'Received "topic 4"', b"\r")


def paging():
    with tempfile.TemporaryDirectory() as home, terminal(home, "terminal-host.mjs") as wait_for:
        wait_for(b"Ctrl+D to exit.")
        for number in range(1, 7):
            wait_for(b"Ctrl+D to exit.", f"entry{number}\r".encode())
        wait_for(b"Ctrl+D to exit", size=(30, 7))
        wait_for(b"ghi", b"abc\ndef\nghi")
        for number in range(5, 0, -1):
            data = wait_for(f'Received "entry{number}"'.encode(), b"\x1b[5~")
            assert f"> entry{number}".encode() in data
        for number in range(2, 7):
            wait_for(f'Received "entry{number}"'.encode(), b"\x1b[6~")
        wait_for(b"mno", b"\njkl\nmno")
        wait_for(b"> entry6", b"\x1b[5~")
        wait_for(b'Received "entry5"', b"\x1b[5~")
        wait_for(b'Received "entry5"', size=(18, 5))
        wait_for(b"> entry5", b"\x1b[5~")
        wait_for(b'Received "entry4"', b"\x1b[5~")
        draft = wait_for(b"Ctrl+D to exit.", size=(52, 16))
        for part in [b"abc", b"def", b"ghi", b"jkl", b"mno"]:
            assert part in draft
        wait_for(b'Received "abc\\ndef\\nghi\\njkl\\nmno"', b"\r")


def unfinished():
    with tempfile.TemporaryDirectory() as home:
        with terminal(home, "terminal-host.mjs") as wait_for:
            wait_for(b"Ctrl+D to exit.")
            wait_for(b"Ctrl+D to exit.", size=(80, 24))
            assert b"order 219" in wait_for(b"> Decline", b"pair\r")
            assert b"order 220" in wait_for(b"> Decline", b"\x1b[B\r")
            wait_for(b"Enter to continue.", b"\x1b")
            wait_for(b"Ctrl+D to exit.", b"\x0e")
            wait_for(b"> Decline", b"pair\r")
            wait_for(b"Enter to continue.", b"\x1b")
            data = wait_for(b"Tab to preview.", b"/sessions\r")
            assert b"> pair / Needs approval (order 219)" in data
            assert "pair / Needs approval (order 220) / Confirmed “Hold this order?” (order 219)".encode() in data
        with terminal(home, "terminal-host.mjs", "resume", "pair") as wait_for:
            wait_for(b"Tab to preview.")
            wait_for(b"> pair / Needs approval (order 220)", b"\x1b[B")
            preview = wait_for(b"Up/down to scroll.", b"\t")
            wait_for(b"Tab to preview.", b"\x1b")
            restored = wait_for(b"Enter to continue.", b"\r")
            narrow = wait_for(b"Enter to continue.", size=(30, 7))
            for data in [preview, restored, narrow]:
                assert b"One change was confirmed." in data and b"order 219" in data
                assert b"Approval is still needed." in data and b"order 220" in data
            again = wait_for(b"> Decline", b"\r").split(b"\x1b[?25l")[-1]
            assert b"order 220" in again and b"order 219" not in again
            wait_for(b"Enter to continue.", b"\x1b")
            assert len(list(Path(home).glob("*.effect"))) == 1


def distinct_actions():
    hold = "“Hold this order?” (order 219)".encode()
    ship = "“Ship this order?” (order 219)".encode()
    pending = b"Hold this order? (order 220)"
    first = b"> pair / Needs approval (order 220) / Confirmed " + ship
    second = b"pair / Needs approval (order 220) / Confirmed " + hold
    with tempfile.TemporaryDirectory() as home:
        with terminal(home, "terminal-host.mjs") as wait_for:
            wait_for(b"Ctrl+D to exit.")
            wait_for(b"Ctrl+D to exit.", size=(80, 24))
            for action, label in [(b"Hold this order?", hold), (b"Ship this order?", ship)]:
                if label == ship:
                    wait_for(b"Ctrl+D to exit.", b"\x0e")
                    Path(home, "ship").touch()
                prompt = wait_for(b"> Decline", b"pair\r")
                assert b"order 219" in prompt and action in prompt, prompt
                wait_for(b"order 220", b"\x1b[B\r")
                saved = wait_for(b"Enter to continue.", b"\x1b")
                assert label in saved and pending in saved, saved
            picker = wait_for(b"Tab to preview.", b"/sessions\r")
            assert first in picker and second in picker, picker
            preview = wait_for(b"Up/down to scroll.", b"\t")
            assert ship in preview and pending in preview and hold not in preview, preview
        with terminal(home, "terminal-host.mjs", "resume", "pair") as wait_for:
            wait_for(b"Tab to preview.")
            picker = wait_for(b"Tab to preview.", size=(80, 24))
            assert first in picker and second in picker, picker
            wait_for(b"> " + second, b"\x1b[B")
            preview = wait_for(b"Up/down to scroll.", b"\t")
            assert hold in preview and pending in preview and ship not in preview, preview
            wait_for(b"Tab to preview.", b"\x1b")
            opened = wait_for(b"Enter to continue.", b"\r")
            assert hold in opened and pending in opened and ship not in opened, opened
            again = wait_for(b"> Decline", b"\r")
            assert b"order 220" in again and b"Hold this order?" in again, again
            wait_for(b"Enter to continue.", b"\x1b")
        receipts = [json.loads(path.read_text())["call"] for path in Path(home).glob("*.effect")]
        assert sorted(call["name"] for call in receipts) == ["privateDispatch", "privateToolName"]
        assert all(call["arguments"]["order"] == 219 for call in receipts)


def snapshots():
    with tempfile.TemporaryDirectory() as home:
        Path(home, "changed").touch()
        with terminal(home, "terminal-host.mjs") as wait_for:
            wait_for(b"Ctrl+D to exit.")
            result = wait_for(b"Ctrl+D to exit.", b"notebook\r")
            assert b"Permission was denied." in result, result
            assert b"Ship this order?" not in result and b"Allow once" not in result
            assert not Path(home, "receipt").exists()
    with tempfile.TemporaryDirectory() as home:
        Path(home, "titled").touch()
        Path(home, "snapshot").touch()
        with terminal(home, "terminal-host.mjs") as wait_for:
            wait_for(b"Ctrl+D to exit.")
            wait_for(b"Ctrl+D to exit", size=(30, 7))
            decision = wait_for(b"> Decline", b"notebook\r")
            assert b"Hold this order?" in decision and b"order 218" in decision, decision
            assert b"Ship this order?" not in decision
            pending = wait_for(b"Enter to continue.", b"\x1b")
            assert b"Hold this order? (order 218)" in pending, pending
        with terminal(home, "terminal-host.mjs", "resume", "notebook") as wait_for:
            wait_for(b"Enter to continue.")
            decision = wait_for(b"> Decline", b"\r")
            assert b"Hold this order?" in decision and b"order 218" in decision, decision
            wait_for(b"> Allow once", b"\x1b[B")
            result = wait_for(b"Ctrl+D to exit.", b"\r")
            assert b"Order held." in result and b"Ship this order?" not in result
            assert "“Hold this order?” (order 218)".encode() in result, result
        assert Path(home, "discoveries").read_text() == "x"
        receipt = json.loads(Path(home, "receipt").read_text())
        assert receipt["call"]["name"] == "privateToolName"
    with tempfile.TemporaryDirectory() as home, terminal(home, "terminal-host.mjs") as wait_for:
        Path(home, "untitled").touch()
        wait_for(b"Ctrl+D to exit.")
        decision = wait_for(b"> Decline", b"notebook\r")
        assert b"Allow this action?" in decision and b"order 218" in decision, decision
        wait_for(b"Permission was denied.", b"\r")
        assert not Path(home, "receipt").exists()


def stopped_reports(ordinary):
    action = "“Hold this order?” (order 219)".encode()
    label = (b"Unconfirmed " if ordinary else b"Confirmed ") + action
    picker_line = b"pair / Stopped. / " + label
    with tempfile.TemporaryDirectory() as home:
        if ordinary:
            Path(home, "ordinary").touch()
        with terminal(home, "terminal-host.mjs") as wait_for:
            wait_for(b"Ctrl+D to exit.")
            wait_for(b"Ctrl+D to exit.", size=(80, 24))
            wait_for(b"order 219", b"pair\r")
            wait_for(b"order 220", b"\x1b[B\r")
            stopped = wait_for(b"Ctrl+D to exit.", b"\x03")
            assert b"Stopped." in stopped and action in stopped, stopped
            assert (b"One change was confirmed." in stopped) != ordinary
            assert (b"Unconfirmed " in stopped) == ordinary
            wait_for(b"Ctrl+D to exit.", b"\x0e")
            wait_for(b"order 219", b"pair\r")
            untouched = wait_for(b"Ctrl+D to exit.", b"\x03")
            assert b"Stopped." in untouched and b"order 219" not in untouched
            picker = wait_for(b"Tab to preview.", b"/sessions\r")
            assert b"> pair / Stopped." in picker and picker_line in picker, picker
            wait_for(b"> " + picker_line, b"\x1b[B")
            preview = wait_for(b"Up/down to scroll.", b"\t")
            assert action in preview and (b"Unconfirmed " in preview) == ordinary
        with terminal(home, "terminal-host.mjs", "resume", "pair") as wait_for:
            wait_for(b"Tab to preview.")
            wait_for(b"Tab to preview.", size=(80, 24))
            wait_for(b"> " + picker_line, b"\x1b[B")
            opened = wait_for(b"Ctrl+D to exit.", b"\r")
            assert action in opened and (b"Unconfirmed " in opened) == ordinary
            follow = wait_for(b"Ctrl+D to exit.", b"follow\r")
            assert b"First input was absent" in follow
        receipts = list(Path(home).glob("*.effect"))
        assert len(receipts) == 1 and receipts[0].name.endswith(".219.effect")


def tool_choices():
    with tempfile.TemporaryDirectory() as home, terminal(home, "orders.mjs") as wait_for:
        wait_for(b"Ctrl+D to exit.")
        tools = wait_for(b"Esc to go back.", b"/tools\r")
        assert b"Shown  Check the ship date" in tools and b"Shown  Hold an order" in tools, tools
        wait_for(b"Ctrl+D to exit.", b"\x1b")
        view = wait_for(b"Esc to go back.", b"/permissions\r")
        assert b"Can run now" in view and b"Needs approval" in view, view
        wait_for(b"> Revoke access", b"\x1b[B\r")
        wait_for(b"Ctrl+D to exit.", b"\r")
        denied = wait_for(b"Permission was denied.", b"Put order 218 on hold\r")
        assert b"Permission was denied." in denied and b"Allow once" not in denied, denied
        wait_for(b"Access revoked", b"/permissions\r")
        wait_for(b"> Ask every time", b"\x1b[B\r")
        wait_for(b"Ctrl+D to exit.", b"\r")
        review = wait_for(b"> Decline", b"Put order 218 on hold\r")
        assert b"order 218" in review and b"Put the order on hold." in review
        wait_for(b"Ctrl+D to exit.", b"\x03")
    with tempfile.TemporaryDirectory() as home, terminal(home, "terminal-host.mjs") as wait_for:
        wait_for(b"Ctrl+D to exit.")
        wait_for(b"Decided by the host", b"/permissions\r")
        wait_for(b"Managed by the host", b"\r")


def narrow_tools():
    with tempfile.TemporaryDirectory() as home, terminal(home, "permissions-host.mjs") as wait_for:
        Path(home, "policy").write_text("ask")
        title = "Regional\n\x1b[5m\u202eorders " + "A" * 64 + " END"
        Path(home, "labels").write_text(json.dumps(["Bearer private", title]))
        wait_for(b"Ctrl+D to exit.")
        wait_for(b"/help for keys.", size=(18, 5))
        menu = wait_for(b"Tab to preview.", b"/permissions\r")
        assert b"> Can run now" in menu and b"order's" in menu, menu
        hold = wait_for(b"Regional orders", b"\x1b[B")
        assert b"> Needs approval" in hold and b"\x1b[5m" not in hold and "\u202e".encode() not in hold, hold
        wait_for(b"Up/down to scroll.", b"\t")
        wait_for(b"END", b"\x1b[6~")
        wait_for(b"> Needs approval", b"\x1b")
        wait_for(b"> Revoke access", b"\r")
        wait_for(b"/help for keys.", b"\x03")
        wait_for(b"> Shown", b"/tools\r")
        wait_for(b"> Shown  Regional", b"\x1b[B")
        wait_for(b"/help for keys.", b"\r")
        wait_for(b"> Shown", b"/tools\r")
        wait_for(b"> Hidden  Regional", b"\x1b[B")
        assert not Path(home, "log").exists()


def resume_orders():
    with tempfile.TemporaryDirectory() as home:
        with terminal(home, "orders.mjs") as wait_for:
            wait_for(b"Ctrl+D to exit.")
            wait_for(b"> Decline", b"Hold order 218\r")
            wait_for(b"Enter to continue.", b"\x1b")
            wait_for(b"> Decline", b"\r")
            wait_for(b"Enter to continue.", b"\x1b")
        with terminal(home, "orders.mjs", "resume", "Hold order 218") as wait_for:
            wait_for(b"Enter to continue.")
            assert b"order 218" in wait_for(b"> Decline", b"\r")
            wait_for(b"> Allow once", b"\x1b[B")
            assert b"Order 218 is on hold." in wait_for(b"Ctrl+D to exit.", b"\r")


check("15;0", True)
check("0;15", False)
check("15;0", False, True)
approval()
picker()
paging()
unfinished()
distinct_actions()
snapshots()
stopped_reports(True)
stopped_reports(False)
resume_orders()
tool_choices()
narrow_tools()
