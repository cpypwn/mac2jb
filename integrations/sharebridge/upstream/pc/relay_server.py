#!/usr/bin/env python3
"""ShareBridge 1.0 server (the "relay"): the PC side of ShareBridge.

Started without options (double-click, or `python3 relay_server.py`) it shows a
menu: send an update file from this PC to a console, save an update a console
sends, or pass an update from one console to another. Update files (.nsp) and
an optional prod.keys go next to this program.

Both consoles (or the console) connect OUT to this, so nobody needs router
settings: on the same network they type this PC's address; far away this PC
opens a free Pinggy tunnel (ssh) and shows a public address. A room code
pairs the sides; this relay only answers to its own room code.

Options (for scripts; the menu does the same):
    python3 -I relay_server.py [--tunnel] [options] [port]
--serve FILE.nsp        this PC sends that game update to a receiving console.
--dump FOLDER           this PC saves the update a sending console sends, as an NSP.
--keys prod.keys        optional for both. --dump of a Switch 2 format update, or
          without keys, uses the file list the sending console sends; Switch 2
          dumps get a .cnmt.xml with that list.
--tunnel (or --pinggy)  also opens a public Pinggy tunnel (free, no account, via ssh).
--rotate-minutes N      a free Pinggy tunnel ends after 60 minutes. N minutes after a
          tunnel opens (default 50) the relay opens a new one and moves the far
          SENDING console to it while the transfer keeps going. 0 = never.
--address-file PATH     keep the current public address in this file.
--room N                room code (default: a random 6-digit one).
Default port 55570.

The sending console's link survives a dropped connection: the relay keeps
everything a console sent until the other side confirms it, and a console that
reconnects (by itself, to the same or a new address) says how much it already
has; both sides carry on from there. A receiving console's system connects to
the relay itself (1.0: always); if it drops out, or a console sleeps, the
transfer stops on both sides and is started again by hand.

Protocol: see source/link.c. Hello 32 bytes "SBR3" + room + role + channel
+ flags + version + token + offset. Channel 'I' (offer) is a plain pipe,
channel 'D' (data) carries frames and can resume after a dropped connection.
A receiving system's own connection starts with "LDRq".
"""
import argparse
import asyncio
import collections
import hashlib
import os
import random
import re
import secrets
import shlex
import shutil
import signal
import socket
import struct
import sys
import threading
import time

HELLO = struct.Struct("<4sIccBBIQQ")
FRAME = struct.Struct("<BBHIQ")
MAX_PAYLOAD = 0x8000
BUF_CAP = 32 << 20     # per console: bytes kept for the other one before reading pauses
ACK_BYTES = 256 << 10
ACK_S = 0.2
PING_S = 3.0
DEAD_S = 15.0
WAITING_PING_S = 5.0
SESSION_TTL_S = 30 * 60  # a transfer with neither console connected this long is dropped
PINGGY_LIFETIME_S = 60 * 60
VERSION = "1.0"
SUPPORT_NOTE = ("If ShareBridge was useful to you, please consider supporting it: "
                "https://ko-fi.com/A4G12CDTMO")
# Limits (1.0): a tunnel makes this reachable from the internet.
MAX_HANDSHAKES = 32       # connections still saying hello, at once
MAX_SESSIONS = 8          # transfers at once
MAX_WAITING = 16          # data connections waiting for their partner
WRONG_ROOM_FREE = 5       # wrong room codes per minute before each answer is delayed
WRONG_ROOM_DELAY_S = 3.0
RAW_INBOX_CAP = 1 << 20   # a receiving system's unanswered requests kept, at most
DUMP_MAX_BYTES = 64 << 30 # an update bigger than this isn't saved

DATA, ACK, FIN, PING, MOVE, STATUS, BYE, PROGRESS, DIRECT = (ord(c) for c in "DAFPMSBGT")
U64 = struct.Struct("<Q")
PROGRESS_LOG_S = 15.0   # without a terminal (log file): a progress line this often

# The offer a sending console makes (source/main.c Offer, 0x1258 bytes; 0.5 flags)
OFFER_HEAD = struct.Struct("<4sBB2xQQIII16s256s4x")
OFFER_SIZE = 0x1258
OFFER_MARK_CHECKED, OFFER_MARKED, OFFER_FROM_PC = 1, 2, 4
# 0.6: the file list a sending console sends after 'G' (source/main.c FileList)
FILE_LIST_HEAD = struct.Struct("<4sIII")       # "SBCL", count, status, reserved
FILE_ENTRY = struct.Struct("<16s16sQBBBB4x")    # content id, rights id, size, type, key, id offset, rights known
FILE_LIST_MAX = 64


class Screen:
    """Log lines, plus one live progress line at the bottom when this runs in
    a terminal (redrawn in place; log lines are printed above it)."""

    def __init__(self):
        self.tty = sys.stdout.isatty()
        self.status = ""
        if self.tty and os.name == "nt":   # Windows: let the console understand \x1b[K
            try:
                import ctypes
                k32 = ctypes.windll.kernel32
                h = k32.GetStdHandle(-11)
                mode = ctypes.c_uint32()
                if k32.GetConsoleMode(h, ctypes.byref(mode)):
                    k32.SetConsoleMode(h, mode.value | 4)   # ENABLE_VIRTUAL_TERMINAL_PROCESSING
            except (OSError, AttributeError):
                pass

    def _clear(self):
        if self.tty and self.status:
            sys.stdout.write("\r\x1b[K")

    def _draw(self):
        if self.tty and self.status:
            width = shutil.get_terminal_size((100, 20)).columns - 1
            sys.stdout.write(self.status[:width])
        sys.stdout.flush()

    def print(self, text):
        self._clear()
        sys.stdout.write(text + "\n")
        self._draw()

    def set_status(self, text):
        if not self.tty:
            return
        self._clear()
        self.status = text
        self._draw()


SCREEN = Screen()
LOG_FILE = None      # menu mode: everything also goes to sharebridge-log.txt next to this program
QUIET_DETAILS = False  # menu mode: per-request lines only go to that file


def log(msg, detail=False):
    line = f"{time.strftime('%H:%M:%S')} {msg}"
    if LOG_FILE:
        try:
            LOG_FILE.write(line + "\n")
            LOG_FILE.flush()
        except OSError:
            pass
    if not (detail and QUIET_DETAILS):
        SCREEN.print(line)


def clean(text, limit=120):
    """Text from a console or a file, safe to print: no control characters
    (terminal codes), not too long."""
    return re.sub(r"[\x00-\x1f\x7f-\x9f]", "?", str(text))[:limit]


def mb(n):
    return f"{n / 1e6:.1f} MB"


def duration(seconds):
    s = int(seconds + 0.5)
    if s < 60:
        return f"{s} s"
    if s < 3600:
        return f"{s // 60} min {s % 60:02d} s"
    return f"{s // 3600} h {s % 3600 // 60:02d} min"


def bar(fraction, width=24):
    filled = int(max(0.0, min(1.0, fraction)) * width + 0.5)
    return "[" + "#" * filled + "." * (width - filled) + "]"


def other_role(role):
    return b"R" if role == b"S" else b"S"


def who(role):
    return "sender" if role == b"S" else "receiver"


class ProtocolError(Exception):
    pass


class ProtocolTap:
    """Decodes one direction of the consoles' own transfer protocol (nim, TCP
    55556) as it passes through, and logs one line per message: the requests
    the receiving console makes, and the headers of the sender's answers.
    Content is only counted, never kept. Header: u32 "LDRq"/"LDRs", u8 command
    at +4, u64 payload size at +8 (firmware 23.0.1, research/ounce-update/NOTES.md)."""

    NAMES = {0: "end", 1: "meta info", 2: "content", 3: "ticket", 4: "progress"}

    def __init__(self, label, magic, log_fn):
        self.label, self.magic, self.log = label, magic, log_fn
        self.head = b""            # partial header
        self.cmd = None            # message being read
        self.size = 0
        self.left = 0              # its payload bytes still to come
        self.payload = b""         # first bytes of it (requests: all of it)
        self.on = True
        self.lines = 0             # a real update makes a handful; never flood the window
        self.saw_end = False       # the receiving system asked for the end (cmd 0)

    def feed(self, data):
        while self.on and data:
            if self.cmd is None:
                need = 16 - len(self.head)
                self.head += data[:need]
                data = data[need:]
                if len(self.head) < 16:
                    return
                magic, cmd, size = self.head[:4], self.head[4], struct.unpack_from("<Q", self.head, 8)[0]
                self.head = b""
                if magic != self.magic:
                    self.log(f"{self.label}: not the console protocol (starts {magic!r}); "
                             "stopped decoding")
                    self.on = False
                    return
                self.cmd, self.size, self.left, self.payload = cmd, size, size, b""
                if not size:
                    self.emit()
                continue
            take = min(self.left, len(data))
            if len(self.payload) < 64:
                self.payload += data[:min(take, 64 - len(self.payload))]
            self.left -= take
            data = data[take:]
            if not self.left:
                self.emit()

    def emit(self):
        name = self.NAMES.get(self.cmd, "unknown")
        p, size = self.payload, len(self.payload)
        if self.magic == b"LDRq" and self.cmd == 0:
            self.saw_end = True
        if self.magic == b"LDRq":
            if self.cmd == 2 and size >= 24:
                detail = f"content {p[:16].hex()} +{p[16:24].hex()}"
            elif self.cmd == 1 and size >= 16:
                tid, ver, typ = struct.unpack_from("<QIB", p)
                detail = f"meta {tid:016x} v{ver} type 0x{typ:02x} ({p[:16].hex()})"
            elif self.cmd == 3 and size >= 16:
                detail = f"rights id {p[:16].hex()}"
            elif self.cmd == 4 and size >= 8:
                detail = f"value {struct.unpack_from('<Q', p)[0]}"
            else:
                detail = p.hex()
        else:
            detail = f"{self.size} bytes"
            if self.cmd == 3 and size >= 8:
                t, c = struct.unpack_from("<II", p)
                detail += f" (ticket {t}, certificates {c})"
        self.lines += 1
        if self.lines <= 300:
            self.log(f"{self.label} cmd {self.cmd} {name}: {detail}")
        elif self.lines == 301:
            self.log(f"{self.label} (more messages not shown)")
        self.cmd = None


class VirtualSender:
    """0.5: this PC plays the sending console for one transfer. The receiving
    console's requests (nim protocol, see ProtocolTap) are answered from the
    update file, into the same buffer a sending console's bytes would go to,
    so acks, backpressure, resume and progress all work as usual."""

    CHUNK = 1 << 20

    def __init__(self, relay, session, update):
        self.relay, self.s, self.u = relay, session, update
        self.side = session.sides[b"S"]
        self.side.virtual = True
        self.inbox = bytearray()
        self.more = asyncio.Event()
        self.room_left = asyncio.Event()    # the raw inbox has room again
        self.room_left.set()
        self.served = 0
        self.raw = None             # the receiving system's own connection (0.5 direct)
        self.raw_eof = False
        self.wake = asyncio.Event()  # unused here; RawBridge-compatible
        self.task = asyncio.create_task(self.run())

    def attach_raw(self, reader, writer, head):
        """The receiving system connected straight here: its requests come from
        that connection and the answers go back on it."""
        self.raw = writer
        self.feed(head)

        async def pump():
            try:
                while data := await reader.read(1 << 16):
                    self.feed(data)
                    self.s.sides[b"R"].tap.feed(data)
                    while len(self.inbox) > RAW_INBOX_CAP:   # it asks faster than we answer
                        self.room_left.clear()
                        await self.room_left.wait()
            except OSError:
                pass
            self.raw_eof = True
            self.more.set()
        self.raw_task = asyncio.create_task(pump())
        self.s.sides[b"R"].tap.feed(head)
        return self

    def close(self):
        if self.raw:
            try:
                self.raw.close()
            except OSError:
                pass

    def feed(self, data):
        self.inbox += data
        self.more.set()

    async def take(self, n):
        while len(self.inbox) < n:
            if self.raw_eof:
                raise ProtocolError("the receiving system closed its connection early")
            self.more.clear()
            await self.more.wait()
        data = bytes(self.inbox[:n])
        del self.inbox[:n]
        self.room_left.set()
        return data

    async def put(self, data):
        side = self.side
        if self.raw:                             # straight to the receiving system
            side.tap.feed(data)
            try:
                self.raw.write(data)
                await self.raw.drain()
            except OSError as e:
                raise ProtocolError(f"the receiving system's connection broke ({e})")
            side.prog = (self.served, self.u.total)
            receiver = self.s.sides[b"R"]
            if receiver.link:
                receiver.link.wake.set()
            return
        while len(side.buf) >= BUF_CAP:          # the console is slower: wait for its acks
            side.space.clear()
            await side.space.wait()
        side.buf += data
        side.rx += len(data)
        side.tap.feed(data)
        side.prog = (self.served, self.u.total)
        receiver = self.s.sides[b"R"]
        if receiver.link:
            receiver.link.wake.set()

    @staticmethod
    def head(cmd, size):
        return b"LDRs" + bytes([cmd, 0, 0, 0]) + struct.pack("<Q", size)

    async def run(self):
        u, failed = self.u, None
        try:
            while True:
                hdr = await self.take(16)
                cmd, size = hdr[4], struct.unpack_from("<Q", hdr, 8)[0]
                if hdr[:4] != b"LDRq" or size > 1 << 16:
                    raise ProtocolError(f"not a request ({hdr.hex()})")
                payload = await self.take(size) if size else b""
                if cmd == 0:
                    break
                if cmd == 1:
                    if payload[:13] != u.meta_key[:13]:
                        raise ProtocolError(f"asked for metadata {payload[:16].hex()}, this file "
                                            f"holds {u.meta_key.hex()}")
                    await self.put(self.head(1, len(u.meta_info)) + u.meta_info)
                elif cmd == 2:
                    cid = payload[:16]
                    if cid not in u.by_id:
                        raise ProtocolError(f"asked for content {cid.hex()}, not in this file")
                    total = u.content_size(cid)
                    await self.put(self.head(2, total))
                    for off in range(0, total, self.CHUNK):
                        n = min(self.CHUNK, total - off)
                        data = await asyncio.to_thread(u.read_content, cid, off, n)
                        self.served += n
                        await self.put(data)
                elif cmd == 3:
                    rid = payload[:16]
                    if rid not in u.tickets:
                        raise ProtocolError(f"asked for ticket {rid.hex()}, not in this file")
                    tik, cert = u.tickets[rid]
                    body = struct.pack("<II", len(tik), len(cert)) + tik + cert
                    await self.put(self.head(3, len(body)) + body)
                elif cmd == 4:
                    await self.put(self.head(4, 0))
                else:
                    raise ProtocolError(f"unknown request {cmd}")
        except ProtocolError as e:
            failed = str(e)
        except asyncio.CancelledError:
            return
        except OSError as e:                     # the update file couldn't be read
            failed = f"can't read the update file ({e})"
        side = self.side
        if self.raw and not failed:              # like a sending console: close our side
            try:
                self.raw.write_eof()
            except OSError:
                pass
        side.fin = side.rx                       # like a sending console closing its side
        side.bye = True
        side.bye_failed = failed is not None
        if failed:
            log(f"{self.s.name()}: this PC stopped sending: {failed}")
        else:
            log(f"{self.s.name()}: this PC has sent everything ({mb(self.served)} of content)")
        receiver = self.s.sides[b"R"]
        if receiver.link:
            receiver.link.wake.set()
        self.relay.maybe_finish(self.s)


class VirtualReceiver:
    """0.5: this PC plays the receiving console and saves the update as an NSP
    (relay_server.py --dump DIR). It asks the sending console's system for the
    update the way a receiving console does (research/ounce-update/NOTES.md):
    the metadata, the total, every file, then the ticket, and checks every file.
    0.6: the file list comes from the update's metadata when prod.keys can read it
    (Switch 1 format), else from the sending console's own list (read_file_list):
    that also covers Switch 2 format updates and a PC without prod.keys."""

    def __init__(self, relay, session, offer, outdir, keys):
        self.relay, self.s, self.offer, self.outdir, self.keys = relay, session, offer, outdir, keys
        self.side = session.sides[b"R"]
        self.side.virtual = True
        self.sender = session.sides[b"S"]
        self.wake = asyncio.Event()
        self.pos = self.sender.base
        self.got = 0
        self.total = 0
        self.task = asyncio.create_task(self.run())

    def close(self):
        pass

    # -- the requests (our stream) and the answers (the sender's stream)
    def request(self, cmd, payload=b""):
        data = b"LDRq" + bytes([cmd, 0, 0, 0]) + struct.pack("<Q", len(payload)) + payload
        self.side.buf += data
        self.side.rx += len(data)
        self.side.tap.feed(data)
        if self.sender.link:
            self.sender.link.wake.set()

    async def take(self, n, sink=None):
        """n bytes of the sender's stream; with sink, passed on in pieces instead."""
        out = bytearray()
        while n:
            end = self.sender.base + len(self.sender.buf)
            if self.pos < end:
                k = min(n, end - self.pos, 1 << 20)
                piece = bytes(self.sender.buf[self.pos - self.sender.base:self.pos - self.sender.base + k])
                self.pos += k
                del self.sender.buf[:self.pos - self.sender.base]   # consumed = confirmed
                self.sender.base = self.pos
                self.sender.space.set()
                n -= k
                if sink:
                    sink(piece)
                else:
                    out += piece
                continue
            if self.sender.fin is not None and self.pos >= self.sender.fin:
                raise ProtocolError("the sending console's system closed the connection")
            if self.sender.bye_failed:
                raise ProtocolError("the sending console stopped the transfer")
            self.wake.clear()
            await self.wake.wait()
        return bytes(out)

    async def answer(self, cmd, sink=None, want_size=None, limit=1 << 20):
        """The sending system's answer: its size is checked before any of it is
        taken (want_size when known, else at most limit)."""
        head = await self.take(16)
        if head[:4] != b"LDRs" or head[4] != cmd:
            raise ProtocolError(f"unexpected answer {head.hex()} to request {cmd}")
        size = struct.unpack_from("<Q", head, 8)[0]
        if want_size is not None and size != want_size:
            raise ProtocolError(f"answer of {size} bytes to request {cmd}, expected {want_size}")
        if want_size is None and size > limit:
            raise ProtocolError(f"answer of {size} bytes to request {cmd}: too big")
        return size, await self.take(size, sink)

    def progress(self):
        self.side.prog = (self.got, self.total)
        if self.sender.link:
            self.sender.link.wake.set()

    async def fetch_file(self, path, cid, flag, want_hash, want_size):
        """Saves one file; checks its size and its SHA-256 (the full one when the update's
        metadata gave it, else that it starts with the content ID, as every content
        ID does). Returns the SHA-256."""
        h = hashlib.sha256()
        with open(path, "wb") as f:
            def sink(piece):
                f.write(piece)
                h.update(piece)
                self.got += len(piece)
                self.progress()
            self.request(2, cid + struct.pack("<Q", flag))
            await self.answer(2, sink, want_size)
        digest = h.digest()
        if digest != want_hash if want_hash else digest[:16] != cid:
            raise ProtocolError(f"{cid.hex()}: wrong content (hash mismatch)")
        return digest

    async def console_list(self):
        """The sending console's own file list (0.6; None from older apps)."""
        try:
            await asyncio.wait_for(self.offer["listed"].wait(), 20)
        except asyncio.TimeoutError:
            pass
        return self.offer["files"]

    async def run(self):
        import pc_update
        o, name = self.offer, self.s.name()
        tmp = os.path.join(self.outdir, f".partial-{self.s.token & 0xffffffff:08x}")
        os.makedirs(tmp, exist_ok=True)
        ok, note = False, ""
        try:
            key = o["keys"][0]
            tid, ver, mtype = struct.unpack_from("<QIB", key)
            self.request(1, key)
            _, info = await self.answer(1)
            meta_hash, meta_id = info[:32], info[32:48]
            meta_size = int.from_bytes(info[48:53], "little")
            if len(info) < 53 or meta_size > 64 << 20:
                raise ProtocolError("unexpected metadata info from the sending console")
            meta_path = os.path.join(tmp, meta_id.hex() + ".cnmt.nca")
            await self.fetch_file(meta_path, meta_id, 1, meta_hash, meta_size)
            with open(meta_path, "rb") as f:
                meta = f.read()
            platform = pc_update.nca_platform(meta)
            # The file list: from the metadata itself when prod.keys can read it (a Switch 1
            # update: full hashes), else from the sending console's content database.
            contents, how = None, ""
            if self.keys and platform == 1:
                try:
                    cnmt = pc_update.read_cnmt(pc_update.OneFile("m", meta), "m", self.keys)
                    c_tid, c_ver, c_type, _attrs, _app, contents = pc_update.parse_cnmt(cnmt)
                    if (c_tid, c_ver, c_type) != (tid, ver, mtype):
                        raise ProtocolError("the metadata the console sent isn't the update it offered")
                    how = "full SHA-256 from the update's metadata"
                except pc_update.UpdateError as e:
                    log(f"{name}: prod.keys can't read the metadata ({e}); using the console's list")
            listed = await self.console_list() if contents is None else o["files"]
            mine = [e for e in listed or [] if e["key"] == 0]
            if contents is None:
                if listed is None:
                    keep = os.path.join(self.outdir, f"{o['app']:016X}_v{o['version']}_meta.nca")
                    os.replace(meta_path, keep)
                    why = ("Switch 2 format metadata can't be read on a PC" if platform == 2 else
                           "without prod.keys the metadata can't be read")
                    raise ProtocolError(f"no file list: {why}, and the sending console runs "
                                        f"ShareBridge 0.5 or older (0.6 sends the list). Its "
                                        f"metadata file is saved as {keep}")
                if o["files_status"]:
                    raise ProtocolError("the sending console couldn't list the update's files "
                                        f"(status 0x{o['files_status']:08x}; see its log)")
                metas = [e for e in mine if e["type"] == 0]
                if metas and metas[0]["id"] != meta_id:
                    raise ProtocolError("the console's file list belongs to other metadata "
                                        f"({metas[0]['id'].hex()}, sent {meta_id.hex()})")
                contents = [(e["id"], e["size"], e["type"], None) for e in mine if e["type"] != 0]
                how = "each against its content ID (the start of its SHA-256)"
            wanted = [c for c in contents if c[2] != 6]          # delta fragments: never asked for
            self.total = meta_size + sum(c[1] for c in wanted)
            if self.total > DUMP_MAX_BYTES:
                raise ProtocolError(f"the update would be {mb(self.total)}: too big to be a game update")
            free = shutil.disk_usage(self.outdir).free
            if free < self.total + (256 << 20):
                raise ProtocolError(f"not enough free disk space ({mb(free)} free, the update is "
                                    f"{mb(self.total)})")
            self.got = meta_size
            self.progress()
            self.request(4, struct.pack("<Q", self.total))
            await self.answer(4)
            # NSP order as the usual dump tools write it (so a dump of the same update is
            # byte-identical to theirs): contents in the update's own order, then the
            # metadata file, then ticket and certificate.
            files = []
            rights = {e["rights"] for e in mine if e["rights"]}
            saved = []                                            # for the .cnmt.xml
            for cid, size, ctype, chash in wanted:
                path = os.path.join(tmp, cid.hex() + ".nca")
                log(f"{name}: saving {pc_update.CONTENT_TYPES.get(ctype, ctype)} {cid.hex()} "
                    f"({mb(size)})")
                digest = await self.fetch_file(path, cid, 0, chash, size)
                saved.append((cid, size, ctype, digest))
                files.append((cid.hex() + ".nca", path))
                with open(path, "rb") as f:
                    rid = pc_update.nca_rights_id(f.read(0xC00), self.keys)
                if rid:
                    rights.add(rid)
            files.append((meta_id.hex() + ".cnmt.nca", meta_path))
            if platform == 2:
                # Nobody can read this format's metadata: keep what the console told us
                # (and the hashes we computed) in the NSP, so the file describes itself.
                xml_path = os.path.join(tmp, meta_id.hex() + ".cnmt.xml")
                with open(xml_path, "wb") as f:
                    f.write(pc_update.cnmt_xml(tid, ver, o["app"],
                                               saved + [(meta_id, meta_size, 0, meta_hash)]))
                files.append((meta_id.hex() + ".cnmt.xml", xml_path))
            # Tickets last: a sending console refuses personalized ones by ending the session.
            for rid in sorted(rights):
                try:
                    self.request(3, rid)
                    _, body = await self.answer(3, limit=1 << 16)
                    if len(body) < 8:
                        raise ProtocolError("short ticket answer")
                    t, c = struct.unpack_from("<II", body)
                    tik, cert = body[8:8 + t], body[8 + t:8 + t + c]
                    for ext, data in ((".tik", tik), (".cert", cert)):
                        p = os.path.join(tmp, rid.hex() + ext)
                        with open(p, "wb") as f:
                            f.write(data)
                        files.append((rid.hex() + ext, p))
                except ProtocolError:
                    note = (" WITHOUT its ticket: the console refused to send it (a personalized "
                            "ticket?). The files are complete.")
                    break
            if not note:
                self.request(0)
            safe = re.sub(r'[<>:"/\\|?*\x00-\x1f\x7f]', "_", o["name"]).strip(" .")[:100]
            safe = safe or f"{o['app']:016X}"
            fmt = "[Switch 2]" if platform == 2 else ""
            out = os.path.join(self.outdir, f"{safe} [{tid:016X}][v{ver}]{fmt}.nsp")
            await asyncio.to_thread(pc_update.write_nsp, out, files)
            ok = True
            log(f"{name}: SAVED {out} ({mb(os.path.getsize(out))}; every file checked: {how})"
                f"{note}")
        except (ProtocolError, OSError) as e:
            log(f"{name}: couldn't save the update: {clean(e, 300)}")
        except asyncio.CancelledError:
            shutil.rmtree(tmp, ignore_errors=True)
            return
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
        # like a receiving console: our end of the stream, then done
        self.side.fin = self.side.rx
        self.side.bye = True
        self.side.bye_failed = not ok
        if self.sender.link:
            self.sender.link.wake.set()
        self.relay.maybe_finish(self.s)


class RawBridge:
    """0.5: a receiving console's system connected to the relay itself; its
    requests go to the sending console like its ShareBridge app's would, and the
    sender's stream is written straight to it (and counted as confirmed).
    1.0: if that connection breaks before the system asked for the end (the
    console slept), the transfer is over: the sending console is told to stop."""

    def __init__(self, relay, session, reader, writer, head):
        self.relay, self.s, self.reader, self.writer = relay, session, reader, writer
        self.wake = asyncio.Event()
        self.tasks = [asyncio.create_task(self.up(head)), asyncio.create_task(self.down())]

    def broke(self, why):
        r = self.s.sides[b"R"]
        if r.bye or r.tap.saw_end:
            return
        log(f"{self.s.name()}: the receiving system's connection broke ({why}); the transfer stops")
        r.fin = r.rx
        r.bye = r.bye_failed = True
        self.relay.stop_parts(self.s, b"R")

    async def up(self, data):
        r, sender = self.s.sides[b"R"], self.s.sides[b"S"]
        why = "it closed it"
        try:
            while data:
                while len(r.buf) >= BUF_CAP:       # the sending console is slow or away
                    r.space.clear()
                    await r.space.wait()
                r.buf += data
                r.rx += len(data)
                r.tap.feed(data)
                if sender.link:
                    sender.link.wake.set()
                data = await self.reader.read(1 << 16)
        except OSError as e:
            why = str(e) or type(e).__name__
        except asyncio.CancelledError:
            return
        if not r.tap.saw_end:
            self.broke(why)
            return
        r.fin = r.rx                       # the receiving system closed its side
        log(f"{self.s.name()}: receiver's system finished sending ({r.rx} bytes)")
        if sender.link:
            sender.link.wake.set()

    async def down(self):
        sender = self.s.sides[b"S"]
        pos = sender.base
        try:
            while True:
                end = sender.base + len(sender.buf)
                if pos < end:
                    chunk = bytes(sender.buf[pos - sender.base:pos - sender.base + (1 << 20)])
                    self.writer.write(chunk)
                    await self.writer.drain()
                    pos += len(chunk)
                    del sender.buf[:pos - sender.base]   # delivered = confirmed
                    sender.base = pos
                    sender.space.set()
                    continue
                if sender.fin is not None and pos == sender.fin:
                    self.writer.write_eof()
                    return
                self.wake.clear()
                await self.wake.wait()
        except OSError as e:
            self.broke(str(e) or type(e).__name__)
        except asyncio.CancelledError:
            pass

    def close(self):
        for t in self.tasks:
            t.cancel()
        try:
            self.writer.close()
        except OSError:
            pass


class Side:
    """One console's half of a transfer."""

    def __init__(self, role):
        self.role = role
        self.link = None
        self.rx = 0                 # bytes of this console's stream received
        self.buf = bytearray()      # its bytes the other console hasn't confirmed
        self.base = 0               # stream position of buf[0]
        self.fin = None             # its stream's final length, once known
        self.tx = 0                 # position in the OTHER stream sent on this side's link
        self.bye = False
        self.bye_failed = False     # 0.4: it stopped for good (the other one should stop too)
        self.space = asyncio.Event()
        self.space.set()
        self.down_since = time.monotonic()
        self.prog = None            # (done, total) its system last reported (0.4)
        self.virtual = False        # 0.5: this side is the PC (--serve), not a console
        self.direct = False         # 0.5: its system talks to this relay itself (RawBridge)


class Session:
    def __init__(self, room, token):
        self.room, self.token = room, token
        self.sides = {b"S": Side(b"S"), b"R": Side(b"R")}
        name = self.name()
        self.sides[b"R"].tap = ProtocolTap("receiver asks:  ", b"LDRq",
                                           lambda m: log(f"{name}: {m}", detail=True))
        self.sides[b"S"].tap = ProtocolTap("sender answers:", b"LDRs",
                                           lambda m: log(f"{name}: {m}", detail=True))
        self.touched = time.monotonic()
        self.started = time.monotonic()
        self.samples = collections.deque()   # (time, bytes done) for the speed
        self.last_logged = 0.0
        self.virtual = None                  # 0.5: VirtualSender when this PC sends
        self.raw = None                      # 0.5: the receiving system's own connection
        self.direct_ip = None                # where the receiving console said it is

    def name(self):
        return f"room {self.room} transfer {self.token & 0xffff:04x}"

    def figures(self):
        """(done, total or 0, bytes/s or None). The receiver's own figures when
        it reports them (what really arrived), else the sender's, else what
        passed through here."""
        rx, tx = self.sides[b"R"].prog, self.sides[b"S"].prog
        if rx and rx[1]:
            done, total = rx
        elif tx and tx[1]:
            done, total = tx
        else:
            done, total = self.sides[b"S"].rx, 0
        now = time.monotonic()
        if not self.samples or self.samples[-1][1] != done or now - self.samples[-1][0] >= 1:
            self.samples.append((now, done))
        while len(self.samples) > 2 and now - self.samples[0][0] > 20:
            self.samples.popleft()
        rate = None
        t0, d0 = self.samples[0]
        if now - t0 >= 3 and done >= d0:
            rate = (done - d0) / (now - t0)
        return done, total, rate

    def progress_text(self):
        done, total, rate = self.figures()
        speed = f"{rate / 1e6:.2f} MB/s" if rate is not None else "-- MB/s"
        if total:
            done = min(done, total)      # the systems overshoot a little at the very end
            frac = done / total
            left = ("about " + duration((total - done) / rate) + " left") if rate else "estimating ..."
            if done >= total:
                left = "finishing ..."
            return (f"room {self.room}  {bar(frac)} {frac * 100:5.1f}%  {mb(done)} of {mb(total)}"
                    f"  {speed}  {left}")
        return f"room {self.room}  {mb(done)} passed  {speed}"


class Link:
    def __init__(self, relay, session, side, reader, writer, via):
        self.relay, self.session, self.side = relay, session, side
        self.reader, self.writer, self.via = reader, writer, via
        self.wake = asyncio.Event()
        self.alive = True
        self.last_ack = -1
        self.last_ack_fin = False
        self.last_ack_time = 0.0
        self.last_tx = time.monotonic()
        self.status_sent = None
        self.fin_sent = False
        self.move = None
        self.prog_sent = None
        self.direct_ack = False
        peer = writer.get_extra_info("peername")
        self.ip = peer[0] if peer else None
        self.tasks = []

    def other(self):
        return self.session.sides[other_role(self.side.role)]


class Relay:
    def __init__(self, room):
        self.room = room              # 1.0: the only room this relay answers to
        self.handshakes = 0           # connections still saying hello
        self.wrong_rooms = collections.deque()   # times of recent wrong room codes
        self.wrong_logged = 0.0
        self.sessions = {}            # token -> Session
        self.waiting_info = {}        # room -> (role, reader, writer)
        self.waiting_data = {}        # (room, token) -> (role, reader, writer, via)
        self.links_via = {}           # via -> set(Link)
        self.current_tunnel = None    # (id, address) of the tunnel consoles should use
        self.serve = None             # 0.5: the update this PC hands out (pc_update.Update)
        self.direct_waiting = {}      # token -> Session whose receiving system will connect here
        self.dump = None              # 0.5: (output folder, keys) when this PC saves updates
        self.dump_room = None
        self.dump_offers = {}         # token -> offer accepted for saving
        self.serve_room = None

    def box_lines(self, lan, far=None, far_name=None, why=None, rotate_s=0):
        """What to do on the console(s), for the box this relay prints."""
        rows = [why] if why else []
        if self.serve:
            u = self.serve
            fmt = "Switch 2" if u.platform == 2 else "Switch 1"
            rows.append(f"THIS PC SENDS: {clean(u.name, 60)}, update v{u.version} ({fmt}, "
                        f"{mb(u.total)})")
        elif self.dump:
            rows.append(f"THIS PC SAVES the update a console sends, into {self.dump[0]}")
        else:
            rows.append("THIS PC PASSES AN UPDATE FROM ONE CONSOLE TO ANOTHER")
        rows.append("On the console" + ("" if self.serve or self.dump else "s")
                    + f", in ShareBridge {VERSION}:")
        rows.append("  L    until it says RELAY")
        if far:
            rows.append(f"  R    relay address: {far}   (a console far away)")
            if far_name and far_name != far:
                rows.append(f"                      {far_name}   (the same, by name)")
            rows.append(f"                      {lan}   (a console on this PC's network)")
        else:
            rows.append(f"  R    relay address: {lan}")
        rows.append(f"  ZR   room code:     {self.room}")
        if self.serve:
            rows.append("  Y    receive, then A. Only for a console that has this game.")
        elif self.dump:
            rows.append("  X    send, then pick the game")
        else:
            rows.append("  X    on the console that sends,  Y  on the one that receives")
        rows.append("Keep this window open until the console says it's done.")
        if far:
            rows.append(f"A new tunnel replaces this one after {rotate_s / 60:g} minutes; a sending console "
                        "moves by itself." if rotate_s else "The free Pinggy tunnel ends after 60 minutes.")
        return rows

    # ------------------------------------------------------------ hello
    async def handle(self, reader, writer, via):
        peer = writer.get_extra_info("peername")
        addr = peer[0] if peer else "?"
        if self.handshakes >= MAX_HANDSHAKES:     # a flood: don't even read
            writer.close()
            return
        self.handshakes += 1
        try:
            await self.hello(reader, writer, via, addr)
        finally:
            self.handshakes -= 1

    async def wrong_room(self, room, addr, writer):
        """A room code this relay doesn't use: refused. Many of them in a row (someone
        guessing) are answered slowly."""
        now = time.monotonic()
        self.wrong_rooms.append(now)
        while self.wrong_rooms and now - self.wrong_rooms[0] > 60:
            self.wrong_rooms.popleft()
        if now - self.wrong_logged >= 60:
            self.wrong_logged = now
            log(f"{addr}: a console used room {room}, but this relay's room code is {self.room}; refused"
                + (f" ({len(self.wrong_rooms)} wrong room codes in the last minute)"
                   if len(self.wrong_rooms) > 1 else ""))
        if len(self.wrong_rooms) > WRONG_ROOM_FREE:
            await asyncio.sleep(WRONG_ROOM_DELAY_S)
        try:
            writer.write(b"X")
            await writer.drain()
        except OSError:
            pass
        writer.close()

    def full(self, writer, room, what):
        """Too many transfers or waiting connections at once: refused."""
        log(f"room {room}: refused a {what} (this relay is busy: {len(self.sessions)} transfers, "
            f"{len(self.waiting_data)} waiting)")
        try:
            writer.write(b"X")
        except OSError:
            pass
        writer.close()

    async def hello(self, reader, writer, via, addr):
        try:
            head = await asyncio.wait_for(reader.readexactly(4), 15)
            if head == b"LDRq":    # 0.5: a receiving console's system, connecting itself
                await self.raw_system(reader, writer, head, addr, via)
                return
            if head == b"SBRL":
                log(f"{addr}: a ShareBridge 0.2 app connected. This relay is {VERSION}: "
                    f"put ShareBridge {VERSION} on the consoles.")
                writer.close()
                return
            rest = await asyncio.wait_for(reader.readexactly(HELLO.size - 4), 15)
            magic, room, role, channel, flags, _version, _, token, offset = HELLO.unpack(head + rest)
            if magic != b"SBR3" or role not in (b"S", b"R") or channel not in (b"I", b"D"):
                raise ProtocolError(f"bad hello {(head + rest).hex()}")
        except (OSError, asyncio.IncompleteReadError, asyncio.TimeoutError, ProtocolError) as e:
            log(f"{addr}: {clean(e) or type(e).__name__}")
            writer.close()
            return
        if room != self.room:
            await self.wrong_room(room, addr, writer)
            return
        sock = writer.get_extra_info("socket")
        if sock is not None:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        where = "this network" if via == "lan" else f"tunnel {via}"
        if self.dump and room == self.dump_room and not flags & 1:
            if role == b"R":
                log(f"room {room}: a receiving console connected, but this PC receives in this "
                    "room; refused")
                writer.write(b"X")
                writer.close()
            elif channel == b"I":
                log(f"room {room} offer: sender connected via {where} ({addr})")
                await self.dump_offer(room, reader, writer)
            else:
                await self.dump_data(room, token, reader, writer, via, where, addr)
            return
        if self.serve and room == self.serve_room and not flags & 1:
            if role == b"S":
                log(f"room {room}: a sending console connected, but this PC sends in this room; "
                    "refused")
                writer.write(b"X")
                writer.close()
            elif channel == b"I":
                log(f"room {room} offer: receiver connected via {where} ({addr})")
                await self.serve_offer(room, reader, writer)
            else:
                await self.serve_data(room, token, reader, writer, via, where, addr)
            return
        if channel == b"I":
            log(f"room {room} offer: {who(role)} connected via {where} ({addr})")
            await self.pair_info(room, role, reader, writer)
        elif flags & 1:
            await self.resume(room, role, token, offset, reader, writer, via, addr, where)
        else:
            log(f"room {room} data: {who(role)} connected via {where} ({addr})")
            await self.pair_data(room, role, token, reader, writer, via)

    # ------------------------------------------- 0.5: the PC saves updates
    async def dump_offer(self, room, reader, writer):
        """Plays the receiving console on the offer channel: takes any game update."""
        try:
            writer.write(b"P")
            await writer.drain()
            raw = await asyncio.wait_for(reader.readexactly(OFFER_SIZE), 60)
            (magic, platform, flags, token, app, version, nkeys, nrec, display,
             name) = OFFER_HEAD.unpack_from(raw)
            keys = [raw[0x138 + i * 16:0x138 + (i + 1) * 16] for i in range(min(nkeys, 18))]
            if (magic != b"SBR3" or not keys
                    or any(k[12] != 0x81 or struct.unpack_from("<Q", k)[0] != app | 0x800 for k in keys)):
                log(f"room {room} offer: not a game update offer; refused")
                writer.write(b"N")
                writer.close()
                return
            name = clean(name.split(b"\0")[0].decode(errors="replace"), 100)
            while len(self.dump_offers) >= MAX_WAITING:      # never-used offers: oldest goes
                self.dump_offers.pop(next(iter(self.dump_offers)))
            offer = {"app": app, "version": version, "name": name, "keys": keys,
                     "platform": platform, "files": None, "files_status": 0,
                     "listed": asyncio.Event()}
            self.dump_offers[token] = offer
            log(f"room {room} offer: {name} update v{version} ({app:016X}) from a "
                f"{'Switch 2' if platform == 2 else 'Switch 1' if platform == 1 else 'console'}; "
                "this PC saves it")
            writer.write(b"R")
            await writer.drain()
            go = await reader.read(1)
            if go != b"G":
                log(f"room {room} offer: the sending console couldn't start ({go!r})")
                self.dump_offers.pop(token, None)
                offer["listed"].set()
                writer.close()
                return
            await self.read_file_list(room, reader, offer)
            while await reader.read(1 << 12):
                pass
        except (OSError, asyncio.IncompleteReadError, asyncio.TimeoutError):
            pass
        writer.close()
        log(f"room {room} offer: closed")

    @staticmethod
    async def read_file_list(room, reader, offer):
        """0.6: right after 'G' a sending console sends the update's file list from its
        own content database (source/main.c FileList). Older consoles send nothing."""
        try:
            head = await asyncio.wait_for(reader.readexactly(FILE_LIST_HEAD.size), 10)
            magic, count, status, _ = FILE_LIST_HEAD.unpack(head)
            if magic != b"SBCL" or count > FILE_LIST_MAX:
                log(f"room {room} offer: unexpected data after the start ({head.hex()}); ignored")
                return
            body = await asyncio.wait_for(reader.readexactly(count * FILE_ENTRY.size), 10)
            files = []
            for i in range(count):
                cid, rid, size, ctype, key, _off, rights_known = FILE_ENTRY.unpack_from(body, i * FILE_ENTRY.size)
                files.append({"id": cid, "rights": rid if rights_known and any(rid) else None,
                              "size": size, "type": ctype, "key": key})
            offer["files"], offer["files_status"] = files, status
            log(f"room {room} offer: the console listed {count} files"
                + (f" (incomplete: status 0x{status:08x})" if status else ""))
        except asyncio.TimeoutError:
            log(f"room {room} offer: no file list (the sending console runs ShareBridge 0.5 or older)")
        except (OSError, asyncio.IncompleteReadError):
            pass
        finally:
            offer["listed"].set()

    async def dump_data(self, room, token, reader, writer, via, where, addr):
        if token in self.sessions:
            await self.resume(room, b"S", token, 0, reader, writer, via, "", "", fresh=True)
            return
        offer = self.dump_offers.pop(token, None)
        if offer is None:
            log(f"room {room} data: a sending console with no accepted offer; refused")
            writer.write(b"X")
            writer.close()
            return
        if len(self.sessions) >= MAX_SESSIONS:
            self.full(writer, room, "sending console")
            return
        log(f"room {room} data: sender connected via {where} ({addr})")
        s = Session(room, token)
        self.sessions[token] = s
        s.raw = VirtualReceiver(self, s, offer, self.dump[0], self.dump[1])
        log(f"{s.name()}: this PC receives {offer['name']} v{offer['version']}, transfer starts")
        try:
            writer.write(b"P")
        except OSError:
            pass
        self.start_link(s, b"S", reader, writer, via)

    # --------------------------- 0.5: a receiving system connects itself
    async def raw_system(self, reader, writer, head, addr, via):
        """A receiving console's own system, connecting straight here (its console
        asked for this on its link). The Switch 1 caps connections to its own
        address at 40 KiB/s, so its system talks to the relay instead of to the
        ShareBridge app on the same console."""
        waiting = [s for s in self.direct_waiting.values() if s.raw is None]
        same_ip = [s for s in waiting if s.direct_ip == addr]
        pick = (same_ip or waiting or [None])[0]
        if pick is None:
            log(f"{addr}: a console's system connected, but no transfer is waiting for it")
            writer.close()
            return
        del self.direct_waiting[pick.token]
        sock = writer.get_extra_info("socket")
        if sock is not None:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        log(f"{pick.name()}: the receiving system connected directly ({addr})")
        if pick.virtual:
            pick.raw = pick.virtual.attach_raw(reader, writer, head)
        else:
            pick.raw = RawBridge(self, pick, reader, writer, head)

    # ------------------------------------------------ 0.5: the PC sends
    async def serve_offer(self, room, reader, writer):
        """Plays the sending console on the offer channel: the offer, then 'G'."""
        u = self.serve
        token = secrets.randbits(64) | 1
        flags = OFFER_FROM_PC
        if u.attributes is not None:             # known only from the metadata (prod.keys)
            flags |= OFFER_MARK_CHECKED | (OFFER_MARKED if u.attributes & 0x08 else 0)
        offer = OFFER_HEAD.pack(b"SBR3", u.platform, flags, token, u.application_id, u.version,
                                1, 0, b"", u.name.encode()[:255])
        offer += u.meta_key + bytes(17 * 16) + bytes(16 * 0x100)
        assert len(offer) == OFFER_SIZE
        try:
            writer.write(b"P" + offer)
            await writer.drain()
            answer = await reader.read(1)
            if answer != b"R":
                log(f"room {room} offer: the receiver said no")
                writer.close()
                return
            writer.write(b"G")
            await writer.drain()
            log(f"room {room} offer: the receiver accepted (transfer {token & 0xffff:04x})")
            while await reader.read(1 << 12):
                pass
        except OSError:
            pass
        writer.close()
        log(f"room {room} offer: closed")

    async def serve_data(self, room, token, reader, writer, via, where, addr):
        if token in self.sessions:  # missed the 'P': a resume from 0
            await self.resume(room, b"R", token, 0, reader, writer, via, "", "", fresh=True)
            return
        if len(self.sessions) >= MAX_SESSIONS:
            self.full(writer, room, "receiving console")
            return
        log(f"room {room} data: receiver connected via {where} ({addr})")
        s = Session(room, token)
        self.sessions[token] = s
        s.virtual = VirtualSender(self, s, self.serve)
        log(f"{s.name()}: this PC sends {self.serve.name} v{self.serve.version}, transfer starts")
        try:
            writer.write(b"P")
        except OSError:
            pass
        self.start_link(s, b"R", reader, writer, via)

    # ------------------------------------------------- offer channel: pipe
    async def pair_info(self, room, role, reader, writer):
        other = self.waiting_info.get(room)
        if not other or other[0] == role:
            if other:
                other[2].close()  # same role twice: the newer one wins
            self.waiting_info[room] = (role, reader, writer)
            await self.keep_waiting(writer, lambda: self.waiting_info.get(room, (0, 0, None))[2] is writer)
            return
        del self.waiting_info[room]
        o_role, o_reader, o_writer = other
        try:
            for w in (writer, o_writer):
                w.write(b"P")
                await w.drain()
        except OSError:
            writer.close()
            o_writer.close()
            return
        log(f"room {room} offer: paired")
        await asyncio.gather(self.pipe(reader, o_writer), self.pipe(o_reader, writer))
        log(f"room {room} offer: closed")

    @staticmethod
    async def pipe(reader, writer):
        try:
            while data := await reader.read(1 << 16):
                writer.write(data)
                await writer.drain()
        except OSError:
            pass
        finally:
            writer.close()

    @staticmethod
    async def keep_waiting(writer, still_waiting):
        """Sends 'W' now and every few seconds, so a dead tunnel shows on the console."""
        try:
            while still_waiting():
                writer.write(b"W")
                await writer.drain()
                await asyncio.sleep(WAITING_PING_S)
        except OSError:
            pass

    # ---------------------------------------------------- data channel
    async def pair_data(self, room, role, token, reader, writer, via):
        s = self.sessions.get(token)
        if s:  # paired already, but this console missed the 'P': a resume from 0
            await self.resume(room, role, token, 0, reader, writer, via, "", "", fresh=True)
            return
        key = (room, token)
        other = self.waiting_data.get(key)
        if not other or other[0] == role:
            if other:
                other[2].close()
            elif len(self.waiting_data) >= MAX_WAITING:
                self.full(writer, room, "data connection")
                return
            self.waiting_data[key] = (role, reader, writer, via)
            await self.keep_waiting(writer, lambda: self.waiting_data.get(key, (0, 0, None))[2] is writer)
            return
        del self.waiting_data[key]
        if len(self.sessions) >= MAX_SESSIONS:
            self.full(writer, room, "transfer")
            other[2].close()
            return
        s = Session(room, token)
        self.sessions[token] = s
        log(f"{s.name()}: paired, transfer starts")
        for r, rd, wr, v in ((role, reader, writer, via), other):
            try:
                wr.write(b"P")
            except OSError:
                pass
            self.start_link(s, r, rd, wr, v)

    async def resume(self, room, role, token, offset, reader, writer, via, addr, where, fresh=False):
        s = self.sessions.get(token)
        side = s.sides[role] if s else None
        other = s.sides[other_role(role)] if s else None
        ok = s is not None and s.room == room
        if ok and not side.direct and not other.base <= offset <= other.base + len(other.buf):
            log(f"{s.name()}: {who(role)} wants to resume at {offset}, relay holds "
                f"{other.base}-{other.base + len(other.buf)}: refused")
            ok = False
        if fresh and ok and (side.rx or offset):
            ok = False
        if not ok:
            if not fresh:
                log(f"room {room}: {who(role)} tried to resume a transfer this relay doesn't know "
                    "(was the relay restarted?)")
            try:
                writer.write(b"X")
                await writer.drain()
            except OSError:
                pass
            writer.close()
            return
        if side.link:
            self.close_link(side.link, "replaced by a new connection")
        side.tx = offset
        # direct: the app itself sent nothing of its stream (its system talks to us itself)
        has = 0 if side.direct else side.rx
        try:
            writer.write(b"P" if fresh else b"R" + struct.pack("<Q", has))
        except OSError:
            writer.close()
            return
        away = time.monotonic() - side.down_since
        log(f"{s.name()}: {who(role)} back via {where or via} after {away:.1f} s; it has "
            f"{offset} bytes, relay has {side.rx} of its bytes")
        self.start_link(s, role, reader, writer, via)

    def start_link(self, s, role, reader, writer, via):
        side = s.sides[role]
        link = Link(self, s, side, reader, writer, via)
        side.link = link
        s.touched = time.monotonic()
        self.links_via.setdefault(via, set()).add(link)
        cur = self.current_tunnel
        if via != "lan" and cur and via != cur[0]:
            link.move = cur[1]  # came back through an older tunnel: move on at once
        link.tasks = [asyncio.create_task(self.read_loop(link)),
                      asyncio.create_task(self.write_loop(link))]
        other = link.other()
        if other.link:
            other.link.wake.set()  # tell it the partner is online

    def close_link(self, link, why):
        if not link.alive:
            return
        link.alive = False
        for t in link.tasks:
            if t is not asyncio.current_task():
                t.cancel()
        try:
            link.writer.close()
        except OSError:
            pass
        self.links_via.get(link.via, set()).discard(link)
        side = link.side
        if side.link is link:
            side.link = None
            side.down_since = time.monotonic()
        s = link.session
        if not side.bye:
            log(f"{s.name()}: {who(side.role)} connection closed ({why}); "
                f"{len(side.buf)} of its bytes and {len(link.other().buf)} for it kept")
        other = link.other()
        if other.link:
            other.link.wake.set()
        self.maybe_finish(s)

    def stop_parts(self, s, role):
        """One side stopped for good: end what this relay runs for the other side
        (the receiving system's own connection, this PC's sending or saving), so
        nothing waits for it. Consoles on the other side hear it from their status."""
        if role == b"S" and isinstance(s.raw, RawBridge):
            s.raw.close()                       # the receiving system sees its transfer end
        if role == b"S" and isinstance(s.raw, VirtualReceiver):
            s.raw.wake.set()                    # it notices the stop and gives up
        if role == b"R" and s.virtual and not s.sides[b"S"].bye:
            s.virtual.task.cancel()
            s.virtual.close()
            s.sides[b"S"].bye = s.sides[b"S"].bye_failed = True
            log(f"{s.name()}: this PC stopped sending")
        other = s.sides[other_role(role)]
        if other.link:
            other.link.wake.set()
        self.maybe_finish(s)

    def maybe_finish(self, s):
        sides = s.sides.values()
        if all(x.bye for x in sides) and self.sessions.get(s.token) is s:
            del self.sessions[s.token]
            self.direct_waiting.pop(s.token, None)
            if s.raw:
                s.raw.close()
            took = time.monotonic() - s.started
            # sent straight to a directly connected system: not in the sender's stream count
            moved = max(s.sides[b"S"].rx, s.virtual.served if s.virtual else 0)
            who_done = ("the console and this PC are" if s.virtual or isinstance(s.raw, VirtualReceiver)
                        else "both consoles are")
            failed = any(x.bye_failed for x in sides)
            log(f"{s.name()}: {'stopped' if failed else 'finished'}, {who_done} done ({mb(moved)} in "
                f"{duration(took)}, {moved / max(took, 1) / 1e6:.2f} MB/s on average)")
            if QUIET_DETAILS:     # the menu: say plainly what happened and what next
                if failed:
                    log("The transfer did NOT finish (see the lines above). Restart the console(s) "
                        "before trying again.")
                else:
                    log("ALL DONE. Press Enter for the menu, or keep this open for another console.")
            if not failed:
                log(SUPPORT_NOTE)
            self.show_progress()

    def show_progress(self):
        active = [s for s in self.sessions.values() if any(x.link for x in s.sides.values())]
        SCREEN.set_status("   |   ".join(s.progress_text() for s in active))
        now = time.monotonic()
        for s in active:
            if not SCREEN.tty and now - s.last_logged >= PROGRESS_LOG_S:
                s.last_logged = now
                log(s.progress_text())
            elif SCREEN.tty:
                s.figures()   # keep the speed samples going

    async def read_loop(self, link):
        side, other = link.side, link.other()
        why = "closed"
        try:
            while True:
                while len(side.buf) >= BUF_CAP:   # the other console is slow or away
                    side.space.clear()
                    await side.space.wait()
                hdr = await asyncio.wait_for(link.reader.readexactly(FRAME.size), DEAD_S)
                ftype, flags, _, length, value = FRAME.unpack(hdr)
                if length > MAX_PAYLOAD:
                    raise ProtocolError(f"frame of {length} bytes")
                payload = (await asyncio.wait_for(link.reader.readexactly(length), DEAD_S)
                           if length else b"")
                link.session.touched = time.monotonic()
                if ftype == DATA:
                    if value > side.rx:
                        raise ProtocolError(f"data at {value}, expected {side.rx}")
                    end = value + length
                    if end > side.rx:
                        new = payload[side.rx - value:]
                        side.buf += new
                        side.rx = end
                        side.tap.feed(new)
                        if link.session.virtual and side.role == b"R":
                            link.session.virtual.feed(new)
                        if other.link:
                            other.link.wake.set()
                        if link.session.raw:
                            link.session.raw.wake.set()
                    link.wake.set()
                elif ftype == ACK:
                    if value > other.base + len(other.buf):
                        raise ProtocolError(f"ack {value} beyond {other.base + len(other.buf)}")
                    if value > other.base:
                        del other.buf[:value - other.base]
                        other.base = value
                        other.space.set()
                elif ftype == FIN:
                    if value != side.rx:
                        raise ProtocolError(f"end at {value}, received {side.rx}")
                    side.fin = value
                    log(f"{link.session.name()}: {who(side.role)}'s system finished sending "
                        f"({value} bytes)")
                    link.wake.set()
                    if other.link:
                        other.link.wake.set()
                    if link.session.raw:
                        link.session.raw.wake.set()
                elif ftype == PROGRESS:
                    if length >= 8:
                        side.prog = (value, U64.unpack_from(payload)[0])
                        if other.link:
                            other.link.wake.set()
                elif ftype == DIRECT:
                    s = link.session
                    if side.role == b"R" and s.raw is None:
                        side.direct = True
                        s.direct_ip = link.ip
                        self.direct_waiting[s.token] = s
                        link.direct_ack = True
                        link.wake.set()
                        log(f"{s.name()}: the receiving console's system will connect here directly")
                elif ftype == BYE:
                    side.bye = True
                    side.bye_failed = bool(flags & 2)
                    if side.bye_failed:
                        log(f"{link.session.name()}: {who(side.role)} stopped the transfer")
                        self.stop_parts(link.session, side.role)
                    else:
                        log(f"{link.session.name()}: {who(side.role)} is done")
                    why = "done"
                    break
        except asyncio.TimeoutError:
            why = f"no sign of life for {DEAD_S:.0f} s"
        except asyncio.IncompleteReadError:
            why = "connection ended"
        except (OSError, ProtocolError) as e:
            why = str(e) or type(e).__name__
        except asyncio.CancelledError:
            return
        self.close_link(link, why)

    async def write_loop(self, link):
        side, other = link.side, link.other()
        w = link.writer

        def frame(ftype, flags=0, value=0, payload=b""):
            w.write(FRAME.pack(ftype, flags, 0, len(payload), value) + payload)
            link.last_tx = time.monotonic()

        try:
            while link.alive:
                try:
                    await asyncio.wait_for(link.wake.wait(), ACK_S)
                except asyncio.TimeoutError:
                    pass
                link.wake.clear()
                now = time.monotonic()
                # 1 online, 0 away, 2 left before its system finished, 3 finished
                status = (1 if other.link or (other.virtual and not other.bye)
                          else 3 if other.bye and other.fin is not None and not other.bye_failed
                          else 2 if other.bye else 0)
                if status != link.status_sent:
                    frame(STATUS, value=status)
                    link.status_sent = status
                if link.move:
                    frame(MOVE, payload=link.move.encode())
                    link.move = None
                if link.direct_ack:
                    frame(DIRECT, 1)
                    link.direct_ack = False
                if other.prog and other.prog != link.prog_sent:   # the other console's progress
                    frame(PROGRESS, 1, other.prog[0], U64.pack(other.prog[1]))
                    link.prog_sent = other.prog
                fin_held = side.fin is not None and side.rx == side.fin
                if (not side.direct      # direct: its stream comes from its system's own connection
                        and (side.rx != link.last_ack or fin_held != link.last_ack_fin)
                        and (side.rx - link.last_ack >= ACK_BYTES or now - link.last_ack_time >= ACK_S
                             or fin_held)):
                    frame(ACK, 1 if fin_held else 0, side.rx)
                    link.last_ack, link.last_ack_fin, link.last_ack_time = side.rx, fin_held, now
                sent = 0
                while (not side.direct and side.tx < other.base + len(other.buf) and sent < (1 << 20)):
                    start = side.tx - other.base
                    chunk = bytes(other.buf[start:start + MAX_PAYLOAD])
                    frame(DATA, value=side.tx, payload=chunk)
                    side.tx += len(chunk)
                    sent += len(chunk)
                if not side.direct and other.fin is not None and side.tx == other.fin and not link.fin_sent:
                    frame(FIN, value=other.fin)
                    link.fin_sent = True
                if now - link.last_tx >= PING_S:
                    frame(PING)
                await w.drain()
                if not side.direct and side.tx < other.base + len(other.buf):
                    link.wake.set()
        except asyncio.CancelledError:
            return
        except OSError as e:
            self.close_link(link, f"send failed: {e}")

    # ----------------------------------------------------------- moving
    def move_links(self, via, new_addr):
        links = [l for l in self.links_via.get(via, ()) if l.alive]
        for l in links:
            l.move = new_addr
            l.wake.set()
        return len(links)

    def links_on(self, via):
        return sum(1 for l in self.links_via.get(via, ()) if l.alive)

    async def progress_loop(self):
        while True:
            await asyncio.sleep(1)
            self.show_progress()

    async def housekeeping(self):
        while True:
            await asyncio.sleep(30)
            now = time.monotonic()
            for s in list(self.sessions.values()):
                if any(x.link for x in s.sides.values()):
                    continue
                if now - s.touched > SESSION_TTL_S:
                    del self.sessions[s.token]
                    log(f"{s.name()}: dropped, neither console came back for "
                        f"{SESSION_TTL_S // 60} minutes")


# --------------------------------------------------------------- tunnels

def lan_ip():
    """This PC's LAN address (no packet is sent)."""
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.254.254.254", 1))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except OSError:
        return "<this PC's IP>"


def ipv4_of(hostport):
    host, port = hostport.rsplit(":", 1)
    try:
        return f"{socket.gethostbyname(host)}:{port}"
    except OSError:
        return None


def box(lines):
    try:
        "─│┌┐└┘".encode(sys.stdout.encoding or "ascii")
        h, v, tl, tr, bl, br = "─│┌┐└┘"
    except (UnicodeEncodeError, LookupError):
        h, v, tl, tr, bl, br = "-|++++"
    width = max(len(line) for line in lines) + 2
    out = ["", tl + h * width + tr]
    for i, line in enumerate(lines):
        out.append(f"{v} {line.ljust(width - 2)} {v}")
        if i == 0 and len(lines) > 1:
            out.append(v + h * width + v)
    out += [bl + h * width + br, ""]
    SCREEN.print("\n".join(out))


def pinggy_command(local_port):
    # Test hook: SHAREBRIDGE_TUNNEL_CMD="cmd ... {port}" replaces ssh (it must print tcp://host:port).
    custom = os.environ.get("SHAREBRIDGE_TUNNEL_CMD")
    if custom:
        return shlex.split(custom.replace("{port}", str(local_port)))
    return ["ssh", "-p", "443", "-o", "StrictHostKeyChecking=accept-new",
            "-o", "ServerAliveInterval=30", "-o", "ExitOnForwardFailure=yes",
            "-o", "BatchMode=yes", "-T", f"-R0:127.0.0.1:{local_port}", "tcp@a.pinggy.io"]


class Tunnel:
    count = 0

    def __init__(self):
        Tunnel.count += 1
        self.id = f"#{Tunnel.count}"
        self.proc = None
        self.server = None
        self.address = None      # what consoles should use (IP form when it resolves)
        self.host_address = None
        self.started = time.monotonic()
        self.rotate_at = None
        self.ended = asyncio.Event()
        self.log_window = 0.0         # Pinggy output shown: at most 10 lines a minute
        self.log_count = 0
        self.log_hidden = 0


class Tunnels:
    """Pinggy tunnels, each forwarding to its own local listener so the relay
    knows which tunnel every connection came through."""

    def __init__(self, relay, port, rotate_s, address_file):
        self.relay, self.port = relay, port
        self.rotate_s, self.address_file = rotate_s, address_file
        self.all = []

    async def open(self):
        t = Tunnel()
        t.server = await asyncio.start_server(
            lambda r, w: self.relay.handle(r, w, t.id), "127.0.0.1", 0)
        local_port = t.server.sockets[0].getsockname()[1]
        argv = pinggy_command(local_port)
        if not shutil.which(argv[0]):
            log(f"tunnel: '{argv[0]}' is not installed")
            t.server.close()
            return None
        log(f"tunnel {t.id}: starting Pinggy ...")
        t.proc = await asyncio.create_subprocess_exec(
            *argv, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT)
        t.started = time.monotonic()
        self.all.append(t)
        found = asyncio.get_running_loop().create_future()
        asyncio.create_task(self.watch(t, found))
        try:
            await asyncio.wait_for(asyncio.shield(found), 60)
        except asyncio.TimeoutError:
            pass
        if t.address is None:
            log(f"tunnel {t.id}: no address from Pinggy")
            self.stop(t)
            return None
        return t

    async def watch(self, t, found):
        # Pinggy's output is read in chunks, not lines: it can redraw a status
        # screen with carriage returns and terminal codes and no line end for a
        # long time, which made readline() give up and stop this task (the
        # relay then never noticed the tunnel ending). It must also be read to
        # the end so ssh never blocks writing it.
        pending = b""
        last = None
        try:
            while chunk := await t.proc.stdout.read(1 << 16):
                parts = re.split(rb"[\r\n]", pending + chunk)
                pending = parts.pop()
                if len(pending) > 4096:       # no line end in sight: take it as is
                    parts.append(pending)
                    pending = b""
                for raw in parts:
                    last = self.tunnel_output(t, found, raw, last)
            self.tunnel_output(t, found, pending, last)
        except Exception as e:  # never stop watching over a bad line
            log(f"tunnel {t.id}: couldn't read Pinggy's output ({e!r}); still watching the tunnel")
            try:
                while await t.proc.stdout.read(1 << 16):
                    pass
            except Exception:
                pass
        code = await t.proc.wait()
        if not found.done():
            found.set_result(False)
        t.server.close()
        t.ended.set()
        if t.address:
            log(f"tunnel {t.id} ({t.address}) closed, exit code {code}")

    @staticmethod
    def tunnel_output(t, found, raw, last):
        """Handles one line of Pinggy's output; returns the last line logged."""
        text = raw.decode(errors="replace")
        text = re.sub(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)?|\x1b.", "", text)
        line = re.sub(r"[\x00-\x1f\x7f]", "", text).strip()
        m = re.search(r"tcp://([\w.\-]+:\d+)", line)
        if m and t.address is None:
            t.host_address = m.group(1)
            t.address = ipv4_of(t.host_address) or t.host_address
            if not found.done():
                found.set_result(True)
            return last
        if not line or line == last:  # status redraws repeat the same text
            return last
        now = time.monotonic()
        if now - t.log_window >= 60:
            if t.log_hidden:
                log(f"tunnel {t.id}: ({t.log_hidden} more lines of Pinggy output not shown)")
            t.log_window, t.log_count, t.log_hidden = now, 0, 0
        t.log_count += 1
        if t.log_count > 10:          # a redrawing status screen: don't flood the window
            t.log_hidden += 1
            return line
        log(f"tunnel {t.id}: {clean(line, 200)}", detail=True)
        return line

    def stop(self, t):
        if t.proc and t.proc.returncode is None:
            t.proc.terminate()
        t.server.close()

    def stop_all(self):
        for t in self.all:
            self.stop(t)

    def announce(self, t, why):
        box(self.relay.box_lines(f"{lan_ip()}:{self.port}", t.address, t.host_address, why,
                                 self.rotate_s))
        self.relay.current_tunnel = (t.id, t.address)
        if self.address_file:
            with open(self.address_file, "w") as f:
                f.write(t.address + "\n")

    async def run(self):
        current = None
        first = True
        while True:
            if current is None:
                current = await self.open()
                if current is None:
                    log("tunnel: trying again in 30 s. Consoles on this Wi-Fi can still use "
                        f"{lan_ip()}:{self.port}")
                    await asyncio.sleep(30)
                    continue
                self.announce(current, "RELAY READY" if first else
                              "NEW ADDRESS: the old tunnel ended before a move was possible. "
                              "On the far console press R and type it.")
                first = False
            if current.rotate_at is None and self.rotate_s:
                current.rotate_at = current.started + self.rotate_s
            timeout = max(0.0, current.rotate_at - time.monotonic()) if current.rotate_at else None
            try:
                await asyncio.wait_for(current.ended.wait(), timeout)
                log(f"tunnel {current.id} ended; opening a new one")
                current = None
                continue
            except asyncio.TimeoutError:
                pass
            # Time to replace the tunnel while the old one still works.
            new = await self.open()
            if new is None:
                left = PINGGY_LIFETIME_S - (time.monotonic() - current.started)
                log(f"tunnel: couldn't open a second tunnel next to {current.id} "
                    f"(about {max(left, 0) / 60:.0f} min left on it); trying again in 60 s")
                current.rotate_at = time.monotonic() + 60
                continue
            moved = self.relay.move_links(current.id, new.address)
            self.announce(new, f"TUNNEL REPLACED: {moved} console connection(s) told to move here")
            # The old tunnel stays until Pinggy ends it: a console that missed the
            # move (asleep, HOME menu) can still come back through it and is moved then.
            current = new


# ------------------------------------------------------------------ running

HERE = os.path.dirname(os.path.abspath(__file__))


def find_keys(*folders):
    """prod.keys next to this program (or in the given folders), else ~/.switch/."""
    for k in [os.path.join(d, "prod.keys") for d in (HERE,) + folders] + [
            os.path.expanduser("~/.switch/prod.keys")]:
        if os.path.isfile(k):
            return k
    return None


def new_room():
    return 100000 + secrets.randbelow(900000)


async def run_relay(relay, port, tunnel=False, rotate_s=50 * 60, address_file=None, stop=None):
    """Runs the relay until stop() (a coroutine function) returns; without one, until Ctrl+C."""
    server = await asyncio.start_server(lambda r, w: relay.handle(r, w, "lan"), "0.0.0.0", port)
    log(f"ShareBridge {VERSION} relay listening on port {port}")
    tasks = [asyncio.create_task(relay.housekeeping()), asyncio.create_task(relay.progress_loop())]
    tunnels = None
    lan = f"{lan_ip()}:{port}"
    if tunnel:
        tunnels = Tunnels(relay, port, rotate_s, address_file)
        tasks.append(asyncio.create_task(tunnels.run()))
    else:
        box(relay.box_lines(lan))
        log(f"Consoles on this network: {lan}, room {relay.room}")
    try:
        async with server:
            if stop is None:
                await server.serve_forever()
            else:
                await stop()
    finally:
        for t in tasks:
            t.cancel()
        if tunnels:
            tunnels.stop_all()
        for s in list(relay.sessions.values()):
            for side in s.sides.values():
                if side.link:
                    relay.close_link(side.link, "the relay stopped")
            if s.raw:
                s.raw.close()
            if s.virtual:
                s.virtual.task.cancel()
                s.virtual.close()
        SCREEN.set_status("")


async def cli(args, ap):
    room = args.room if args.room else new_room()
    relay = Relay(room)
    if args.serve and args.dump:
        ap.error("--serve and --dump can't be used together")
    if args.dump:
        import pc_update
        keys = args.keys or find_keys(os.path.abspath(args.dump))
        os.makedirs(args.dump, exist_ok=True)
        try:
            relay.dump = (os.path.abspath(args.dump), pc_update.load_keys(keys) if keys else None)
        except (pc_update.UpdateError, OSError) as e:
            ap.error(f"can't use {keys}: {e}")
        relay.dump_room = room
    if args.serve:
        import pc_update
        keys = args.keys or find_keys(os.path.dirname(os.path.abspath(args.serve)))
        try:
            relay.serve = pc_update.Update(args.serve, keys)
        except (pc_update.UpdateError, OSError) as e:
            ap.error(f"can't send {args.serve}: {e}")
        relay.serve_room = room
        for line in relay.serve.describe()[:4]:
            log(line)
    await run_relay(relay, args.port, args.tunnel, args.rotate_minutes * 60, args.address_file)


# ---------------------------------------------------------------- the menu

def clear_screen():
    SCREEN.status = ""
    if sys.stdout.isatty():
        sys.stdout.write("\x1b[2J\x1b[H")
        sys.stdout.flush()


def title():
    clear_screen()
    print()
    print("  ==============================================================")
    print(f"     S H A R E B R I D G E   {VERSION}        game updates, passed along")
    print("  ==============================================================")
    print()


def ask(question, options, back=True):
    """Prints numbered choices; returns the number picked (0 = back)."""
    for n, text in enumerate(options, 1):
        print(f"    {n}. {text}")
    if back:
        print("    0. Go back")
    print()
    while True:
        try:
            answer = input(f"  {question} ").strip()
        except EOFError:
            raise KeyboardInterrupt
        if answer.isdigit() and (1 <= int(answer) <= len(options) or (back and answer == "0")):
            return int(answer)
        print(f"  Type a number from {0 if back else 1} to {len(options)}, then Enter.")


def pause(text="Press Enter to go back."):
    try:
        input(f"\n  {text}")
    except EOFError:
        raise KeyboardInterrupt


def update_files():
    return sorted((f for f in os.listdir(HERE) if f.lower().endswith(".nsp")
                   and os.path.isfile(os.path.join(HERE, f))), key=str.lower)


def where_question(both=False):
    print("  Where " + ("are the consoles?" if both else "is the console?"))
    print()
    pick = ask("What is your choice?", [
        "On the same network as this PC (the same Wi-Fi at home)",
        ("At least one is far away" if both else "Far away") + " (over the internet: this PC opens a "
        "free Pinggy tunnel)"])
    return None if pick == 0 else pick == 2


def enter_pressed():
    """A future that completes when the user presses Enter. The reading thread is a
    daemon, so Ctrl+C or closing the window never waits for it."""
    loop = asyncio.get_running_loop()
    fut = loop.create_future()

    def reader():
        line = sys.stdin.readline()
        loop.call_soon_threadsafe(lambda: fut.done() or fut.set_result(line))
    threading.Thread(target=reader, daemon=True).start()
    return fut


async def wait_for_enter(relay):
    """Until the user presses Enter (asked twice while a transfer is running)."""
    await enter_pressed()
    busy = [s for s in relay.sessions.values() if any(x.link for x in s.sides.values())]
    if busy:
        log("A transfer is still running. Press Enter again to stop it anyway.")
        await enter_pressed()


async def run_from_menu(relay, tunnel, port):
    print()
    log("Press Enter to stop the server and go back to the menu.")
    try:
        await run_relay(relay, port, tunnel, stop=lambda: wait_for_enter(relay))
    except OSError as e:
        log(f"Can't start the server on port {port} ({e}). Is ShareBridge already running in another "
            "window? Close it first.")
        pause()


def show_help():
    title()
    print(textwrap_help())
    pause()


def textwrap_help():
    keys = find_keys()
    return f"""  HOW IT WORKS

  ShareBridge passes game UPDATES between Switch consoles, and between a
  console and this PC. Each console runs the ShareBridge app (homebrew);
  this window is the server both sides connect to.

  - Same network: the console types this PC's address, shown in a box when
    the server starts. Far away: this PC opens a free Pinggy tunnel and shows
    a public address instead (needs the "ssh" program, which Windows 10/11,
    macOS and Linux already have). Nothing to set up on any router.
  - Every transfer has a room code; consoles must type the one shown here.
  - To SEND an update from this PC: put its .nsp file next to this program:
      {HERE}
    Updates you SAVE from a console land there too.
  - prod.keys: optional. If you have one, put it next to this program as
    well; it lets the server check update files more thoroughly. Found: {keys or "none"}
  - Only updates, and only for games the console already has. The console
    checks every file and Nintendo signature itself before installing.
  - Keep the console awake during a transfer (ShareBridge does that for
    you). If a transfer stops, RESTART the console before trying again."""


async def menu(port):
    global LOG_FILE, QUIET_DETAILS
    import pc_update
    QUIET_DETAILS = True
    try:
        LOG_FILE = open(os.path.join(HERE, "sharebridge-log.txt"), "a", encoding="utf-8")
        LOG_FILE.write(f"\n==== ShareBridge {VERSION} server, {time.strftime('%Y-%m-%d %H:%M:%S')}\n")
    except OSError:
        LOG_FILE = None
    while True:
        title()
        files = update_files()
        keys = find_keys()
        print(f"  Next to this program: {len(files)} update file{'s' if len(files) != 1 else ''} (.nsp)"
              f"   prod.keys: {'yes' if keys else 'no (not needed)'}")
        print()
        print("  You may:")
        print()
        pick = ask("What is your choice?", [
            "Send an update from this PC to a console",
            "Save an update from a console onto this PC",
            "Pass an update from one console to another",
            "Learn how ShareBridge works",
            "Quit"], back=False)
        if pick == 5:
            return
        if pick == 4:
            show_help()
            continue
        relay = Relay(new_room())
        if pick == 1:
            title()
            if not files:
                print("  There are no update files (.nsp) next to this program. Put the update you")
                print(f"  want to send in this folder, then choose again:\n\n    {HERE}")
                pause()
                continue
            print("  Which update?")
            print()
            sizes = [os.path.getsize(os.path.join(HERE, f)) for f in files]
            n = ask("What is your choice?", [f"{clean(f, 70)}   {mb(z)}" for f, z in zip(files, sizes)])
            if n == 0:
                continue
            path = os.path.join(HERE, files[n - 1])
            try:
                relay.serve = pc_update.Update(path, keys)
            except (pc_update.UpdateError, OSError, ValueError, struct.error) as e:
                print(f"\n  ShareBridge can't send this file: {clean(e, 400)}")
                pause()
                continue
            relay.serve_room = relay.room
            title()
            for line in relay.serve.describe()[:4]:
                print("  " + clean(line, 100))
            print()
            far = where_question()
        elif pick == 2:
            title()
            try:
                relay.dump = (HERE, pc_update.load_keys(keys) if keys else None)
            except (pc_update.UpdateError, OSError) as e:
                print(f"  prod.keys can't be used ({clean(e, 200)}); saving without it.")
                relay.dump = (HERE, None)
            relay.dump_room = relay.room
            print("  The update will be saved as an .nsp file next to this program.")
            print()
            far = where_question()
        else:
            title()
            far = where_question(both=True)
        if far is None:
            continue
        title()
        await run_from_menu(relay, far, port)


def main():
    ap = argparse.ArgumentParser(
        description=f"ShareBridge {VERSION} server. Without options it shows a menu.")
    ap.add_argument("port", nargs="?", type=int, default=55570)
    ap.add_argument("--tunnel", "--pinggy", action="store_true", dest="tunnel",
                    help="open a public Pinggy tunnel for a far-away console")
    ap.add_argument("--rotate-minutes", type=float, default=50.0,
                    help="replace the tunnel after this many minutes (0 = never)")
    ap.add_argument("--address-file", help="write the current public address here")
    ap.add_argument("--serve", metavar="FILE.nsp",
                    help="send this game update (NSP) to a receiving console from this PC")
    ap.add_argument("--dump", metavar="FOLDER",
                    help="save a game update a console sends (X) as an NSP in FOLDER")
    ap.add_argument("--keys", help="optional prod.keys (default: prod.keys next to this program, "
                                   "next to the NSP / in FOLDER, or ~/.switch/prod.keys)")
    ap.add_argument("--room", type=int, help="room code (default: a random one)")
    if "--bore" in sys.argv[1:]:
        ap.error("bore is not supported; use --tunnel (Pinggy)")
    sys.path.insert(0, HERE)
    if hasattr(signal, "SIGTERM"):    # terminated: stop like Ctrl+C, so tunnels are closed too
        signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(KeyboardInterrupt()))
    try:
        if all(a.isdigit() for a in sys.argv[1:2]) and len(sys.argv) <= 2 and sys.stdin.isatty():
            asyncio.run(menu(int(sys.argv[1]) if len(sys.argv) == 2 else 55570))
        else:
            args = ap.parse_args()
            asyncio.run(cli(args, ap))
    except KeyboardInterrupt:
        print("\nShareBridge server stopped.", flush=True)


if __name__ == "__main__":
    main()
