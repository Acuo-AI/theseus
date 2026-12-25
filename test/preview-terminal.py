import fcntl
import os
import pty
import select
import struct
import subprocess
import sys
import termios

master, slave = pty.openpty()
size = struct.pack("HHHH", 24, int(sys.argv[1]), 0, 0)
fcntl.ioctl(slave, termios.TIOCSWINSZ, size)
before = termios.tcgetattr(slave)
with subprocess.Popen(sys.argv[2:], stdin=slave, stdout=slave, stderr=slave) as child:
    try:
        while True:
            ready = select.select([master, 0], [], [], 0.05)[0]
            if master in ready:
                data = os.read(master, 65536)
                sys.stdout.buffer.write(data)
                sys.stdout.buffer.flush()
            elif child.poll() is not None:
                break
            if 0 in ready:
                keys = os.read(0, 4096)
                if not keys:
                    break
                os.write(master, keys)
        assert child.wait(timeout=5) == 0
        assert termios.tcgetattr(slave) == before
    finally:
        if child.poll() is None:
            child.kill()
        os.close(master)
        os.close(slave)
