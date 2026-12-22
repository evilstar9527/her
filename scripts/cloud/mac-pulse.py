#!/usr/bin/python3 -I
"""Forced SSH command. Only bounded liveness hints can reach the gateway."""
import json
import os
import signal
import sys
import time

os.umask(0o027)
version = time.time_ns()
target = '/run/her-link/mac'
tmp = target + '.' + str(os.getpid())
ttl = 7
while True:
    signal.alarm(ttl)
    line = sys.stdin.buffer.readline(8)
    ttl = {b'change\n':7,b'alive\n':7,b'idle\n':40,b'battery\n':105}.get(line)
    if not ttl:
        break
    if line == b'change\n':
        version = time.time_ns()
    with open(tmp, 'w') as stream:
        json.dump({'at': int(time.time()*1000), 'version': str(version), 'ttl':ttl}, stream)
    os.replace(tmp, target)
    print('ok', flush=True)
    time.sleep(0.5)
