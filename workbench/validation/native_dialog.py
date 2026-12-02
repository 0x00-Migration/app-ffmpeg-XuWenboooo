"""Send normal keyboard input to the real GTK portal in the selected lab VM."""

import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path
import socket
import time


@contextmanager
def keyboard():
    address = Path(os.environ['ACDEV_VM_DIR']) / 'run/qmp.sock'
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(6)
        client.connect(str(address))
        with client.makefile('rw', encoding='utf-8') as stream:
            json.loads(stream.readline())

            def request(command, **arguments):
                stream.write(json.dumps({'execute': command, 'arguments': arguments}) + '\n')
                stream.flush()
                while True:
                    reply = json.loads(stream.readline())
                    if 'error' in reply:
                        raise RuntimeError(reply['error'])
                    if 'return' in reply:
                        return reply['return']

            def key(*names):
                for down, sequence in ((True, names), (False, reversed(names))):
                    request('input-send-event', events=[{'type': 'key', 'data': {
                        'down': down, 'key': {'type': 'qcode', 'data': name}}} for name in sequence])
                    time.sleep(.025)

            request('qmp_capabilities')
            yield key


def console_key(*names):
    with keyboard() as key:
        key(*names)


def choose_in_portal(kind, path=None, *, submit=True):
    with keyboard() as key:
        if path is None:
            key('esc')
            return
        key('ctrl', 'l')
        time.sleep(.35)
        key('ctrl', 'a')
        special = {' ': ('spc',), '.': ('dot',), '-': ('minus',),
                   '_': ('shift', 'minus'), '/': ('slash',)}
        for char in path:
            if char in special:
                key(*special[char])
            elif char.isalnum() and char.isascii():
                key(*(('shift', char.lower()) if char.isupper() else (char,)))
            else:
                raise ValueError(f'Character {char!r} is outside this lab keyboard mapping')
        if submit:
            time.sleep(.2)
            key('ret')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('kind', choices=('open', 'save'))
    parser.add_argument('path', nargs='?')
    parser.add_argument('--no-submit', action='store_true')
    args = parser.parse_args()
    choose_in_portal(args.kind, args.path, submit=not args.no_submit)
