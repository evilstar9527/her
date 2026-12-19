"""Resolve only the enrolled Android TLS service when adb's mDNS list is empty."""
import hashlib
import re
import sys
import threading
from zeroconf import IPVersion, ServiceBrowser, ServiceStateChange, Zeroconf

identity = sys.argv[1]
found = threading.Event()
ports = set()
service = "_adb-tls-connect._tcp.local."

def on_state_change(zeroconf, service_type, name, state_change):
    if state_change == ServiceStateChange.Removed:
        return
    match = re.fullmatch(r"adb-(.+)-[A-Za-z0-9]+(?: \(\d+\))?\." + re.escape(service), name)
    if not match or hashlib.sha256(match[1].encode()).hexdigest() != identity:
        return
    info = zeroconf.get_service_info(service, name, timeout=1600)
    if info and 1024 <= info.port <= 65535 and info.port not in ports:
        ports.add(info.port)
        print(info.port, flush=True)
        if len(ports)>=2:
            found.set()

with Zeroconf(ip_version=IPVersion.V4Only) as network:
    browser = ServiceBrowser(network, service, handlers=[on_state_change])
    # A stale announcement can arrive before the newly enabled service.
    found.wait(4)
