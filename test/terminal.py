import fcntl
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


def check(background, color, plain=False):
    master, slave = pty.openpty()

    def resize(columns):
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 16, columns, 0, 0))

    def wait_for(marker):
        deadline = time.monotonic() + 10
        data = b""
        while marker not in data:
            left = deadline - time.monotonic()
            assert left > 0 and select.select([master], [], [], left)[0], (marker, data)
            data += os.read(master, 16384)
        return data

    resize(52)
    before = termios.tcgetattr(slave)
    with tempfile.TemporaryDirectory() as home:
        env = dict(os.environ, HOME=home, TERM="xterm-256color", COLORTERM="truecolor", COLORFGBG=background)
        env.pop("NO_COLOR", None)
        env.pop("FORCE_COLOR", None)
        if plain:
            env["NO_COLOR"] = "1"
        with subprocess.Popen(
            [os.path.abspath("node_modules/.bin/theseus"), "--host", os.path.abspath("terminal-host.mjs")],
            cwd=home, stdin=slave, stdout=slave, stderr=slave, env=env
        ) as child:
            try:
                first = wait_for(b"Ctrl+D to exit.")
                assert b"_______ _" in first
                assert (b"\x1b[38;2;255;219;34m" in first) == color
                assert (b"\x1b[48;2;9;9;9m" in first) == color
                assert (b"\x1b[38;2;255;255;255m" in first) == color
                assert (b"\x1b[48;2;255;219;34m" in first) == color
                assert b"\x1b]" not in first
                if not color:
                    assert not re.search(rb"\x1b\[[0-9;]*m", first)
                os.write(master, b"\x1b[200~/sessions\r\n" + "猫".encode() + b"\x1b[201~")
                wait_for("猫".encode())
                resize(42)
                child.send_signal(signal.SIGWINCH)
                narrow = wait_for(b"Ctrl+D to exit.")
                assert b"Theseus" in narrow and b"_______ _" not in narrow
                assert b"/sessions" in narrow and "猫".encode() in narrow
                os.write(master, b"\r")
                output = wait_for(b"Ctrl+D to exit.")
                assert b"Reading." in output
                assert output.count('Received "/sessions\\n猫"'.encode()) == 1
                os.write(master, b"wait\r")
                wait_for(b"Draft in flight.")
                os.write(master, b"\x03")
                stopped = wait_for(b"Ctrl+D to exit.")
                assert b"Stopped." in stopped and b"Obsolete" not in stopped
                os.write(master, b"\x04")
                end = wait_for(b"\x1b[?1049l")
                assert b"\x1b[?2004l\x1b[?25h" in end
                assert not color or b"\x1b[0m" in end
                assert child.wait(timeout=5) == 0
                assert termios.tcgetattr(slave) == before
            finally:
                if child.poll() is None:
                    child.kill()
                os.close(master)
                os.close(slave)


check("15;0", True)
check("0;15", False)
check("15;0", False, True)
