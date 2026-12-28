#!/usr/bin/env python3
"""relay.py <address> <port> <target>: pass every connection on to 127.0.0.1:<target>."""
import socket
import sys
import threading


def pump(a, b):
    try:
        while data := a.recv(65536):
            b.sendall(data)
    except OSError:
        pass
    for s in (a, b):
        try:
            s.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass


def serve(server, target):
    while True:
        a, _ = server.accept()
        b = socket.create_connection(("127.0.0.1", target))
        threading.Thread(target=pump, args=(a, b), daemon=True).start()
        threading.Thread(target=pump, args=(b, a), daemon=True).start()


def listen(address, port):
    s = socket.socket(socket.AF_INET6 if ":" in address else socket.AF_INET, socket.SOCK_STREAM)
    if ":" in address:
        s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1 if address == "::1" else 0)
    s.bind((address, port))
    s.listen(16)
    return s


address, port, target = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
server = listen(address, port)
print("ready", flush=True)
serve(server, target)
