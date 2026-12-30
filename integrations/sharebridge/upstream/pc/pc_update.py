#!/usr/bin/env python3
"""ShareBridge 1.0: an update file (NSP) on the PC, served to a console the way a
sending console would. This module only reads the file; relay_server.py does
the serving (relay_server.py --serve FILE.nsp).

What a receiving console asks for (nim, TCP 55556; research/ounce-update/NOTES.md):
  cmd 1  the update's metadata info  -> SHA-256 of the .cnmt.nca + its ContentInfo
  cmd 2  a content by its 16-byte ID -> the whole .nca, as shipped
  cmd 3  a ticket by rights ID       -> the .tik and the .cert from the NSP
Everything is served exactly as it is in the file; the console checks every hash
and Nintendo signature itself, so only genuine, unmodified updates install.

To know which update the file holds (its ID and version), in this order (0.6):
  1. with prod.keys, a Switch 1 update: the .cnmt inside the metadata NCA
     (needs header_key and key_area_key_application_XX); also gives the hashes
     and the "has a Switch 2 version" mark;
  2. the .cnmt.xml in the NSP, if it has one (ShareBridge writes one into every
     Switch 2 dump, since nobody can read that format's metadata);
  3. the file name: "[<16 hex digit update ID>][v<version>]".
Without prod.keys nothing is decrypted: the console asks for files by their
IDs, which are their names in the NSP, and checks everything itself.

Only game updates are accepted (content meta type Patch).

    python3 -I tools/sharebridge/pc_update.py FILE.nsp [--keys prod.keys]   (shows what's inside)
"""
import argparse
import hashlib
import os
import re
import struct
import sys
import xml.etree.ElementTree as ET

try:  # only needed with prod.keys; sending or saving without keys works with plain Python
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
except ImportError:
    Cipher = None

META_TYPE_PATCH = 0x81
CONTENT_TYPES = {0: "meta", 1: "program", 2: "data", 3: "control", 4: "html document",
                 5: "legal information", 6: "delta fragment"}
XML_TYPES = {0: "Meta", 1: "Program", 2: "Data", 3: "Control", 4: "HtmlDocument",
             5: "LegalInformation", 6: "DeltaFragment"}
ATTR_PROPER_PROGRAM_EXISTS = 0x08


class UpdateError(Exception):
    pass


def load_keys(path):
    keys = {}
    with open(path) as f:
        for line in f:
            if "=" in line:
                name, value = (x.strip() for x in line.split("=", 1))
                try:
                    keys[name] = bytes.fromhex(value)
                except ValueError:
                    pass
    for need in ("header_key",):
        if need not in keys:
            raise UpdateError(f"{path} has no {need}")
    return keys


class Pfs0:
    """The NSP container: a flat list of named files."""

    def __init__(self, f, base=0):
        self.f, self.base = f, base
        f.seek(base)
        head = f.read(16)
        if head[:4] != b"PFS0":
            raise UpdateError("not an NSP (no PFS0 header)")
        count, strtab = struct.unpack_from("<II", head, 4)
        if count > 4096 or strtab > 1 << 20:
            raise UpdateError("not an NSP (impossible file table)")
        entries = f.read(count * 0x18)
        names = f.read(strtab)
        if len(entries) < count * 0x18 or len(names) < strtab:
            raise UpdateError("the NSP is cut short")
        data = base + 16 + count * 0x18 + strtab
        f.seek(0, os.SEEK_END)
        end = f.tell()
        self.files = {}
        try:
            for i in range(count):
                off, size, name_off = struct.unpack_from("<QQI", entries, i * 0x18)
                name = names[name_off:names.index(b"\0", name_off)].decode()
                if data + off + size > end:
                    raise UpdateError(f"the NSP is cut short ({name} ends past its end)")
                self.files[name] = (data + off, size)
        except (ValueError, UnicodeDecodeError) as e:
            raise UpdateError(f"not a readable NSP ({e})")

    def read(self, name, offset=0, size=None):
        start, total = self.files[name]
        if size is None:
            size = total - offset
        self.f.seek(start + offset)
        return self.f.read(size)


def _xts_decrypt(key, data, sector_size=0x200, first_sector=0):
    out = bytearray()
    for i in range(0, len(data), sector_size):
        tweak = (first_sector + i // sector_size).to_bytes(16, "big")  # Nintendo: big-endian sector
        d = Cipher(algorithms.AES(key), modes.XTS(tweak)).decryptor()
        out += d.update(data[i:i + sector_size]) + d.finalize()
    return bytes(out)


def _ecb_decrypt(key, data):
    d = Cipher(algorithms.AES(key), modes.ECB()).decryptor()
    return d.update(data) + d.finalize()


def _ctr_decrypt(key, data, section_ctr, offset):
    counter = section_ctr[::-1] + (offset >> 4).to_bytes(8, "big")
    d = Cipher(algorithms.AES(key), modes.CTR(counter)).decryptor()
    return d.update(data) + d.finalize()


def _need_crypto():
    if Cipher is None:
        raise UpdateError("using prod.keys needs the Python package 'cryptography' "
                          "(pip install cryptography); without --keys it isn't needed")


def read_cnmt(nsp, name, keys):
    """The .cnmt inside a metadata NCA (header crypto + standard key-area crypto)."""
    _need_crypto()
    header = _xts_decrypt(keys["header_key"], nsp.read(name, 0, 0xC00))
    if header[0x200:0x204] != b"NCA3":
        raise UpdateError(f"{name}: not an NCA3 (Switch 1) metadata file")
    if header[0x205] != 1:
        raise UpdateError(f"{name}: not a metadata NCA")
    if any(header[0x230:0x240]):
        raise UpdateError(f"{name}: metadata NCA with a rights ID (unexpected)")
    gen = max(header[0x206], header[0x220])
    rev = gen - 1 if gen else 0
    kak_name = f"key_area_key_application_{rev:02x}"
    if kak_name not in keys:
        raise UpdateError(f"prod.keys has no {kak_name} (needed for this update)")
    key_area = _ecb_decrypt(keys[kak_name], header[0x300:0x340])
    start_sector, end_sector = struct.unpack_from("<II", header, 0x240)
    fsh = header[0x400:0x600]
    if fsh[0x4] != 3:  # encryption type: AES-CTR
        raise UpdateError(f"{name}: unexpected section encryption {fsh[0x4]}")
    section_ctr = fsh[0x140:0x148]
    # HierarchicalSha256: the PFS0 is the last layer
    layer_count = struct.unpack_from("<I", fsh, 0x8 + 0x24)[0]
    pfs_off, pfs_size = struct.unpack_from("<QQ", fsh, 0x8 + 0x28 + (layer_count - 1) * 0x10)
    sec_off = start_sector * 0x200
    raw = nsp.read(name, sec_off + pfs_off, pfs_size)
    plain = _ctr_decrypt(key_area[0x20:0x30], raw, section_ctr, sec_off + pfs_off)
    import io
    inner = Pfs0(io.BytesIO(plain))
    cnmt_names = [n for n in inner.files if n.endswith(".cnmt")]
    if not cnmt_names:
        raise UpdateError(f"{name}: no .cnmt inside")
    return inner.read(cnmt_names[0])


def parse_cnmt(cnmt):
    """(title id, version, meta type, attributes, application id, contents);
    contents = [(content id, size, content type, sha256)]."""
    title_id, version, meta_type, _r, ext_size, n_contents, _n_metas, attributes = \
        struct.unpack_from("<QIBBHHHB", cnmt, 0)
    application_id = struct.unpack_from("<Q", cnmt, 0x20)[0]
    contents = []
    pos = 0x20 + ext_size
    for i in range(n_contents):
        rec = cnmt[pos + i * 0x38: pos + (i + 1) * 0x38]
        contents.append((rec[0x20:0x30], int.from_bytes(rec[0x30:0x35], "little"), rec[0x36], rec[:0x20]))
    return title_id, version, meta_type, attributes, application_id, contents


class OneFile:
    """A single file in memory, readable like a file inside an NSP (for read_cnmt)."""

    def __init__(self, name, data):
        self.name, self.data = name, data

    def read(self, name, offset=0, size=None):
        return self.data[offset:] if size is None else self.data[offset:offset + size]


def nca_rights_id(header, keys):
    """The rights ID in an NCA's (encrypted) first 0xC00 bytes; None when it has none,
    isn't a Switch 1 NCA, or there are no keys."""
    if not keys or Cipher is None:
        return None
    h = _xts_decrypt(keys["header_key"], header[:0xC00])
    if h[0x200:0x204] != b"NCA3":
        return None
    rid = h[0x230:0x240]
    return rid if any(rid) else None


def nca_platform(header):
    """2 for a Switch 2 format NCA (its header starts with a plain "NHR0" at 0x200;
    the rest is encrypted with keys nobody has), else 1 (Switch 1 NCA3, whose
    whole header is encrypted)."""
    return 2 if header[0x200:0x204] == b"NHR0" else 1


def cnmt_xml(title_id, version, application_id, contents):
    """A .cnmt.xml like the usual dump tools put in an NSP, with only what is known:
    contents = [(content id, size, content type, sha256)], the metadata file included."""
    lines = ['<?xml version="1.0" encoding="utf-8"?>',
             "<!-- ShareBridge: from the sending console's content database; the metadata "
             "itself couldn't be read, so fields only it holds are left out -->",
             "<ContentMeta>",
             "  <Type>Patch</Type>",
             f"  <Id>0x{title_id:016x}</Id>",
             f"  <Version>{version}</Version>"]
    for cid, size, ctype, sha in contents:
        lines += ["  <Content>",
                  f"    <Type>{XML_TYPES.get(ctype, ctype)}</Type>",
                  f"    <Id>{cid.hex()}</Id>",
                  f"    <Size>{size}</Size>",
                  f"    <Hash>{sha.hex()}</Hash>",
                  "  </Content>"]
    lines += [f"  <OriginalId>0x{application_id:016x}</OriginalId>", "</ContentMeta>", ""]
    return "\n".join(lines).encode()


def parse_cnmt_xml(data):
    """(title id, version, meta type, application id, contents) from a .cnmt.xml;
    contents = [(content id, size, content type, sha256 or None)], without the
    metadata file itself."""
    if len(data) > 1 << 20 or b"<!DOCTYPE" in data or b"<!ENTITY" in data:
        raise UpdateError("unexpected .cnmt.xml (too big, or with a DOCTYPE)")
    try:
        root = ET.fromstring(data)
        types = {v: k for k, v in XML_TYPES.items()}
        mtype = {"Patch": META_TYPE_PATCH}.get(root.findtext("Type"), 0)
        title_id = int(root.findtext("Id"), 16)
        version = int(root.findtext("Version"))
        app = root.findtext("OriginalId") or root.findtext("ApplicationId")
        contents = []
        for c in root.findall("Content"):
            ctype = types.get(c.findtext("Type"))
            if ctype is None:
                raise ValueError(f"unknown content type {c.findtext('Type')}")
            if ctype == 0:
                continue
            sha = c.findtext("Hash")
            contents.append((bytes.fromhex(c.findtext("Id")), int(c.findtext("Size")), ctype,
                             bytes.fromhex(sha) if sha else None))
    except (ET.ParseError, TypeError, ValueError) as e:
        raise UpdateError(f"unreadable .cnmt.xml ({e})")
    return title_id, version, mtype, int(app, 16) if app else title_id & ~0x800, contents


def ids_from_name(path):
    """(update id, version) from a file name like "Game [0100F4C009322800][v327680].nsp"."""
    name = os.path.basename(path)
    tid = re.search(r"\[([0-9A-Fa-f]{16})\]", name)
    ver = re.search(r"\[v(\d+)\]", name)
    if not tid or not ver:
        return None
    return int(tid.group(1), 16), int(ver.group(1))


def write_nsp(path, files):
    """An NSP (PFS0) from [(name in the NSP, path on disk)], streamed."""
    names = b"".join(n.encode() + b"\0" for n, _ in files)
    names += b"\0" * (-len(names) % 0x20)
    entries, off, name_off = b"", 0, 0
    for n, p in files:
        size = os.path.getsize(p)
        entries += struct.pack("<QQII", off, size, name_off, 0)
        off += size
        name_off += len(n) + 1
    with open(path, "wb") as out:
        out.write(b"PFS0" + struct.pack("<III", len(files), len(names), 0) + entries + names)
        for _n, p in files:
            with open(p, "rb") as f:
                while block := f.read(4 << 20):
                    out.write(block)


class Update:
    """A game update in an NSP: what to tell the console, what to serve."""

    def __init__(self, path, keys_path=None):
        self.path = path
        self.f = open(path, "rb")
        self.nsp = Pfs0(self.f)
        keys = load_keys(keys_path) if keys_path else None
        metas = [n for n in self.nsp.files if n.endswith(".cnmt.nca")]
        if len(metas) != 1:
            raise UpdateError(f"expected one .cnmt.nca in the NSP, found {len(metas)} "
                              "(is it a game update? Whole games and DLC packs aren't sent)")
        self.meta_name = metas[0]
        # NHR0 headers are Switch 2 format: no keys exist for them, not even in prod.keys
        self.platform = nca_platform(self.nsp.read(self.meta_name, 0, 0x210))
        self.attributes = None   # the Switch 2 mark: only the metadata (prod.keys) has it
        self.source, self.note = None, ""
        if keys and self.platform == 1:
            try:
                cnmt = read_cnmt(self.nsp, self.meta_name, keys)
                (self.title_id, self.version, self.meta_type, self.attributes, self.application_id,
                 self.contents) = parse_cnmt(cnmt)
                self.source = "its metadata (prod.keys)"
            except UpdateError as e:
                self.note = f"prod.keys didn't help ({e}); "
        if self.source is None:
            self._without_keys(path)
        if self.meta_type != META_TYPE_PATCH:
            raise UpdateError(f"this NSP holds content meta type 0x{self.meta_type:02x}, "
                              "not a game update (0x81): ShareBridge only sends updates")
        if self.title_id != self.application_id | 0x800:
            raise UpdateError("update ID doesn't match its game's ID")
        # Meta key, as the console uses it (ContentMetaKey: id, version, type, install type 0)
        self.meta_key = struct.pack("<QIBBH", self.title_id, self.version, self.meta_type, 0, 0)
        # The metadata NCA itself, for cmd 1
        meta_bytes_size = self.nsp.files[self.meta_name][1]
        self.meta_hash = self._sha256(self.meta_name)
        self.meta_id = self.meta_hash[:16]
        if self.meta_id.hex() != self.meta_name.split(".")[0]:
            raise UpdateError(f"{self.meta_name}: its content doesn't match its name (modified file?)")
        self.meta_info = (self.meta_hash + self.meta_id + meta_bytes_size.to_bytes(5, "little")
                          + bytes([0, 0, 0]))  # attributes 0, type Meta (0), id offset 0
        # Files by content ID: the metadata NCA and every content the update lists
        self.by_id = {self.meta_id: self.meta_name}
        missing = []
        for cid, size, ctype, _hash in self.contents:
            name = cid.hex() + ".nca"
            if name in self.nsp.files and self.nsp.files[name][1] == size:
                self.by_id[cid] = name
            elif ctype != 6:  # delta fragments are never asked for
                missing.append(f"{name} ({CONTENT_TYPES.get(ctype, ctype)})")
        if missing:
            raise UpdateError("the NSP lacks files the update lists: " + ", ".join(missing))
        self.tickets = {}    # rights id -> (ticket, certificate chain)
        cert = next((self.nsp.read(n) for n in self.nsp.files if n.endswith(".cert")), b"")
        for n in self.nsp.files:
            if n.endswith(".tik") and re.fullmatch(r"[0-9a-fA-F]{32}\.tik", n):
                tik = self.nsp.read(n)
                self.tickets[bytes.fromhex(n[:32])] = (tik, cert)
        self.total = sum(size for _c, size, ctype, _h in self.contents if ctype != 6)
        self.total += meta_bytes_size
        stem = os.path.splitext(os.path.basename(path))[0]
        self.name = stem.split("[")[0].split("(")[0].strip() or stem  # the console shows its own

    def _without_keys(self, path):
        """ID and version from the .cnmt.xml or the file name; the files are the NSP's
        own .nca files (a receiving console asks for them by ID and checks each)."""
        xmls = [n for n in self.nsp.files if n.endswith(".cnmt.xml")]
        if xmls:
            (self.title_id, self.version, self.meta_type, self.application_id,
             self.contents) = parse_cnmt_xml(self.nsp.read(xmls[0]))
            self.source = self.note + "its .cnmt.xml"
            return
        ids = ids_from_name(path)
        if not ids:
            raise UpdateError(self.note + "without prod.keys the update's ID and version come from "
                              "a .cnmt.xml in the NSP or from the file name, e.g. "
                              "\"Game [0100F4C009322800][v327680].nsp\"; this file has neither")
        self.title_id, self.version = ids
        self.meta_type = META_TYPE_PATCH
        if not self.title_id & 0x800:
            raise UpdateError(f"{self.title_id:016X} (from the file name) isn't a game update's ID")
        self.application_id = self.title_id & ~0x800
        self.contents = []
        for n, (_start, size) in self.nsp.files.items():
            stem = n[:-4]
            if n.endswith(".nca") and not n.endswith(".cnmt.nca") and re.fullmatch(r"[0-9a-f]{32}", stem):
                self.contents.append((bytes.fromhex(stem), size, None, None))
        self.source = self.note + "the file name"

    def _sha256(self, name):
        h = hashlib.sha256()
        start, size = self.nsp.files[name]
        self.f.seek(start)
        left = size
        while left:
            block = self.f.read(min(left, 1 << 20))
            h.update(block)
            left -= len(block)
        return h.digest()

    def content_size(self, cid):
        return self.nsp.files[self.by_id[cid]][1]

    def read_content(self, cid, offset, size):
        return self.nsp.read(self.by_id[cid], offset, size)

    def check_hashes(self):
        """Every content against the hash the update lists (slow on big files)."""
        bad = []
        for cid, size, ctype, want in self.contents:
            name = cid.hex() + ".nca"
            if name in self.nsp.files:
                got = self._sha256(name)
                # no full hash known (no keys, no .cnmt.xml): a content ID is the first
                # half of its file's SHA-256
                if got != want if want else got[:16] != cid:
                    bad.append(name)
        return bad

    def describe(self):
        v = self.version
        a = self.attributes
        lines = [f"update {self.title_id:016X} for game {self.application_id:016X}"
                 + ("  (Switch 2 format)" if self.platform == 2 else ""),
                 f"version v{v}, read from {self.source}",
                 "attributes unknown (needs prod.keys and a Switch 1 update)" if a is None else
                 f"attributes 0x{a:02x}"
                 + ("  (has a separate Switch 2 version)" if a & ATTR_PROPER_PROGRAM_EXISTS else ""),
                 f"{len(self.by_id)} files, {self.total / 1e6:.1f} MB, "
                 f"{len(self.tickets)} ticket(s)"]
        for cid, size, ctype, _h in self.contents:
            kind = "?" if ctype is None else CONTENT_TYPES.get(ctype, ctype)
            lines.append(f"  {cid.hex()}  {kind:18} {size:>12} bytes")
        return lines


def main():
    ap = argparse.ArgumentParser(description="Show what a game update NSP holds")
    ap.add_argument("nsp")
    ap.add_argument("--keys", help="prod.keys (optional)")
    ap.add_argument("--check", action="store_true", help="also check every file's hash")
    args = ap.parse_args()
    try:
        u = Update(args.nsp, args.keys)
    except (UpdateError, OSError) as e:
        print(f"can't use {args.nsp}: {e}")
        return 1
    print("\n".join(u.describe()))
    if args.check:
        bad = u.check_hashes()
        print("all hashes OK" if not bad else "BAD: " + ", ".join(bad))
        return 1 if bad else 0
    return 0


if __name__ == "__main__":
    sys.exit(main())
