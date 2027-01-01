"""Reader of the one measured DJKI certificate layout: two pages, PDF 1.5, issued by the Kementerian Hukum dan Hak
Asasi Manusia (measured 2026-12-30, jobs/part5-letter/djki-real-structure.md and djki-real-runs.md).

It runs in the isolated parser after the signature is verified. It reads positioned text and picture places, takes
the fields from their measured positions and picks the brand picture. Anything it has not measured is refused, never
guessed: another layout needs its own measured map and signed fixtures first. The brand name is not text on these
certificates; only the cleaned picture leaves this module for it.
"""

from __future__ import annotations

import datetime as dt
import itertools
import re
import struct
import unicodedata
import zlib
from dataclasses import dataclass
from typing import Any, Callable

from pyhanko.pdf_utils import generic

from brand_proof_pdf import helvetica_width
from brand_proof_policy import ProofError

MAX_OPERATIONS = 20000
MAX_RUNS = 600
MAX_ARRAY_ITEMS = 1024
MAX_CMAP_BYTES = 1024 * 1024
MAX_CMAP_CODES = 65536
MAX_GRAPHICS_DEPTH = 32

MAX_PICTURE_BYTES = 2 * 1024 * 1024
MAX_PICTURE_SIDE = 4096
MAX_PICTURE_PIXELS = 4_000_000  # both pictures together
MAX_CLEAN_PICTURE_BYTES = 4 * 1024 * 1024

# The widest holder line measured on each page. A next word that would not have fitted inside this is one sign that a
# line break is a wrap; a break that neither this nor the other page explains separates two things.
HOLDER_WIDTH = {1: 282.0, 2: 194.0}
# A line with one of these marks is where the address may start. The first such line ends the holder field only when it
# is wholly an address in one of the forms below; otherwise the field is ambiguous. No later line is tried instead.
ADDRESS_MARK_RE = re.compile(
    r"\b(?:jl|jln|jalan|alamat)\b|\b(?:rt|rw)(?![^\W\d_])[\s./:]*\d|\b(?:nomor|no)\b\.?\s*:?\s*\d", re.IGNORECASE)
MAX_ADDRESS_LINE = 300

# The parts of an address line. No group of words takes a word that starts another part.
_WORD = (r"(?!(?:nomor|no|blok|blk|alamat|jl|jln|jalan)\b|(?:rt|rw)(?![^\W\d_]))"
         r"[^\W\d_](?:[^\W\d_]|[.'\u2019-])*")
_WORDS = rf"{_WORD}(?:\s+{_WORD}){{0,4}}"
_NUMBER = r"\d{1,5}[A-Za-z]?(?![^\W_])"
_BLOCK = r"(?:\s*,?\s*\b(?:blok|blk)\b\.?\s*[A-Za-z0-9]{1,4}(?:[-/][A-Za-z0-9]{1,4})?)?"
_NUMBERED = rf"\s*,?\s*\b(?:nomor|no)\b\.?\s*:?\s*{_NUMBER}"


def _part(pattern: str) -> re.Pattern[str]:
    return re.compile(pattern, re.IGNORECASE)


# A street: its name, an optional block and an optional house number.
STREET_RE = _part(rf"(?:(?:jl|jln)(?:\.\s*|\s+)|jalan\s+){_WORDS}{_BLOCK}(?:{_NUMBERED}|\s+{_NUMBER})?")
# A named place with its house number, as in "Taman Rekaan Blok C Nomor 9": a location head, at most five words, an
# optional block, then No or Nomor.
LOCATION_RE = _part(
    r"(?:taman|komplek|kompleks|komp|perumahan|griya|graha|ruko|rukan|kampung|kp|dusun|dsn|desa|gang|gg|lorong"
    r"|lingkungan|cluster|klaster|apartemen|gedung|pergudangan|vila|villa|puri|bukit|kavling|kav|pondok|pasar|blok)"
    r"(?![^\W\d_])\.?"
    r"(?:\s+(?!(?:nomor|no|blok|blk)\b)[^\W\d_](?:[^\W\d_]|[.'\u2019-])*){0,5}" + _BLOCK + _NUMBERED)
# An RT or RW number, with its paired district code when there is one: "RT 01/RW 02", "RT 01 RW 02", "RT/RW 01/02".
_RT = r"(?:rt|rw)(?![^\W\d_])[\s./:]*"
RT_RW_RE = _part(rf"\b{_RT}(?:{_RT})?\d{{1,5}}(?:\s*/\s*\d{{1,5}}|(?:\s*/\s*|\s+){_RT}\d{{1,5}})?(?![^\W_])")
# What may follow the first part.
CONTINUATION_RE = _part(
    rf"(?:kelurahan|kecamatan|desa|kota|kabupaten|provinsi)\s+{_WORDS}|indonesia(?![^\W_])|\d{{5}}(?![^\W_])")
ALAMAT_RE = _part(r"alamat\s*:\s*")
PLACE_RE = _part(_WORDS)  # after "Alamat:" only, as in "Rumah Rekaan"
COMMA_RE = re.compile(r"\s*,\s*")
SPACE_RE = re.compile(r"\s*")
# "2." or "2)" after a separator, with a name behind it: another entry of a list of holders.
LIST_ITEM_RE = re.compile(r"(?:^|[\s,;:/])\d{1,3}\s*[.)]\s*[^\W\d_]")
# Words that show a holder is not one person named alone.
INDIVIDUAL_CATEGORIES = frozenset({"PERORANGAN", "ORANG PRIBADI"})
ORGANIZATION_CATEGORIES = frozenset({"BADAN HUKUM", "BADAN USAHA", "PERUSAHAAN", "ORGANISASI"})
ORGANIZATION_TOKENS = frozenset({
    "PT", "CV", "UD", "PD", "FA", "FIRMA", "PERSERO", "PERSERODA", "PERUM", "PERUMDA", "TBK", "YAYASAN", "KOPERASI",
    "PERKUMPULAN", "BUMN", "BUMD", "BUMDES", "BADAN", "LEMBAGA", "UNIVERSITAS", "INSTITUSI", "PEMERINTAH", "DINAS",
    "CO", "LTD", "LIMITED", "LLC", "INC", "CORP", "CORPORATION", "GMBH", "PTE", "BHD",
})
REPRESENTATIVE_TOKENS = frozenset({"KUASA", "DIKUASAKAN", "DIWAKILI", "WAKIL", "SELAKU", "QQ", "CQ"})
JOINT_TOKENS = frozenset({"DAN", "DKK", "CS", "KELOMPOK"})
ADDRESS_TOKENS = frozenset({"JL", "JALAN", "NIK", "NPWP", "RT", "RW"})
# No run of initials longer than the longest excluded word can spell one.
LONGEST_TERM = max(map(len, ORGANIZATION_TOKENS | REPRESENTATIVE_TOKENS | JOINT_TOKENS | ADDRESS_TOKENS))
MAX_GOODS = 2000

MONTHS = {name: number for number, name in enumerate(
    ("januari", "februari", "maret", "april", "mei", "juni", "juli", "agustus", "september", "oktober", "november",
     "desember"), start=1)}
MINISTRY = "KEMENTERIAN HUKUM DAN HAK ASASI MANUSIA"
REGISTRATION_RE = re.compile(r"IDM\d{6,12}")


def _unsupported() -> ProofError:
    return ProofError("djki_unsupported_profile")


def _resolve(value: Any) -> Any:
    return value.get_object() if hasattr(value, "get_object") else value


# ----------------------------------------------------------------------------------------------- decoded streams


class Budget:
    """One cumulative limit of decoded bytes. A stream used twice is decoded and charged once."""

    def __init__(self, limit: int) -> None:
        self.remaining = limit
        self._seen: dict[int, bytes] = {}

    def charge(self, size: int) -> None:
        if size > self.remaining:
            raise ProofError("pdf_decoded_limit_exceeded")
        self.remaining -= size

    def decode(self, stream: Any) -> bytes:
        if not isinstance(stream, generic.StreamObject):
            raise ProofError("pdf_malformed")
        if id(stream) not in self._seen:
            data = decode_stream_bounded(stream, self.remaining)
            self.charge(len(data))
            self._seen[id(stream)] = data
        return self._seen[id(stream)]


def decode_stream_bounded(stream_obj: generic.StreamObject, remaining_budget: int) -> bytes:
    """Decode a supported PDF stream at most once, enforcing a cumulative byte limit."""
    if remaining_budget <= 0:
        raise ProofError("pdf_decoded_limit_exceeded")
    filt = stream_obj.get("/Filter")
    if isinstance(filt, generic.ArrayObject):
        raise ProofError("pdf_unsupported_filter")
    if filt is not None and str(filt) != "/FlateDecode":
        raise ProofError("pdf_unsupported_filter")
    if stream_obj.get("/DecodeParms") is not None:
        raise ProofError("pdf_unsupported_filter")
    # pyHanko exposes already-decoded bytes via `_data` when a StreamObject was compressed
    # in memory via `.compress()`, while reader-loaded streams keep `_data = None` and
    # raw compressed bytes in `encoded_data`. Never double-inflate!
    if getattr(stream_obj, "_data", None) is not None:
        decoded = bytes(stream_obj._data)
        if len(decoded) > remaining_budget:
            raise ProofError("pdf_decoded_limit_exceeded")
        return decoded
    raw_enc = bytes(stream_obj.encoded_data)
    if filt is None:
        if len(raw_enc) > remaining_budget:
            raise ProofError("pdf_decoded_limit_exceeded")
        return raw_enc
    try:
        decomp = zlib.decompressobj()
        out = decomp.decompress(raw_enc, remaining_budget + 1)
        if len(out) > remaining_budget or decomp.unconsumed_tail:
            raise ProofError("pdf_decoded_limit_exceeded")
        tail = decomp.flush(max(0, remaining_budget + 1 - len(out)))
        if len(out) + len(tail) > remaining_budget or not decomp.eof:
            raise ProofError("pdf_decoded_limit_exceeded")
        return out + tail
    except zlib.error as exc:
        raise ProofError("pdf_malformed") from exc


# --------------------------------------------------------------------------------------------------------- fonts


@dataclass
class Font:
    two_byte: bool
    chars: dict[int, str]
    widths: dict[int, float]
    default_width: float

    def glyphs(self, data: bytes) -> list[tuple[int, str, float]]:
        step = 2 if self.two_byte else 1
        if len(data) % step:
            raise ProofError("pdf_unsupported_font")
        out = []
        for at in range(0, len(data), step):
            code = int.from_bytes(data[at:at + step], "big")
            if self.two_byte:
                text = self.chars.get(code)
                if text is None:
                    raise ProofError("pdf_unsupported_font")
            else:
                try:
                    text = bytes([code]).decode("cp1252")
                except UnicodeDecodeError as exc:
                    raise ProofError("pdf_unsupported_font") from exc
            width = self.widths.get(code, self.default_width)
            out.append((code, text, width))
        return out


def _number(value: Any) -> float:
    value = _resolve(value)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ProofError("pdf_unsupported_font")
    return float(value)


def _utf16(hexed: str) -> str:
    if not hexed or len(hexed) % 4 or len(hexed) > 32:
        raise ProofError("pdf_unsupported_font")
    try:
        return bytes.fromhex(hexed).decode("utf-16-be")
    except (ValueError, UnicodeDecodeError) as exc:
        raise ProofError("pdf_unsupported_font") from exc


def parse_to_unicode(data: bytes) -> dict[int, str]:
    """Two-byte codes through bfchar and bfrange (sequential or array). The expansion is counted before it is made."""
    if len(data) > MAX_CMAP_BYTES:
        raise ProofError("pdf_unsupported_font")
    text = data.decode("latin-1")
    if "usecmap" in text:
        raise ProofError("pdf_unsupported_font")
    ranges = re.findall(r"begincodespacerange(.*?)endcodespacerange", text, re.S)
    if len(ranges) != 1 or not re.fullmatch(r"(?:\s*<[0-9A-Fa-f]{4}>\s*<[0-9A-Fa-f]{4}>)+\s*", ranges[0]):
        raise ProofError("pdf_unsupported_font")
    out: dict[int, str] = {}
    total = 0

    def put(code: int, value: str) -> None:
        if code > 0xFFFF or out.setdefault(code, value) != value:
            raise ProofError("pdf_unsupported_font")

    def count(more: int) -> None:
        nonlocal total
        total += more
        if total > MAX_CMAP_CODES:
            raise ProofError("pdf_unsupported_font")

    for kind, body in re.findall(r"begin(bfchar|bfrange)(.*?)end(?:bfchar|bfrange)", text, re.S):
        tokens = re.findall(r"<[0-9A-Fa-f]*>|\[|\]|\S+", body)
        at = 0

        def take() -> str:
            nonlocal at
            if at >= len(tokens):
                raise ProofError("pdf_unsupported_font")
            at += 1
            return tokens[at - 1]

        def hexed(token: str) -> str:
            if len(token) < 2 or token[0] != "<" or token[-1] != ">":
                raise ProofError("pdf_unsupported_font")
            return token[1:-1]

        def code_of(token: str) -> int:
            value = hexed(token)
            if len(value) != 4:
                raise ProofError("pdf_unsupported_font")
            return int(value, 16)

        while at < len(tokens):
            low = code_of(take())
            if kind == "bfchar":
                count(1)
                put(low, _utf16(hexed(take())))
                continue
            high = code_of(take())
            if high < low:
                raise ProofError("pdf_unsupported_font")
            count(high - low + 1)
            first = take()
            if first == "[":
                for code in range(low, high + 1):
                    put(code, _utf16(hexed(take())))
                if take() != "]":
                    raise ProofError("pdf_unsupported_font")
                continue
            base = hexed(first)
            _utf16(base)
            last = int(base[-4:], 16)
            if last + high - low > 0xFFFF:
                raise ProofError("pdf_unsupported_font")
            for offset in range(high - low + 1):
                put(low + offset, _utf16(f"{base[:-4]}{last + offset:04x}"))
    if not out:
        raise ProofError("pdf_unsupported_font")
    return out


def _cid_widths(raw: Any) -> dict[int, float]:
    items = _resolve(raw)
    if not isinstance(items, generic.ArrayObject) or len(items) > MAX_CMAP_CODES:
        raise ProofError("pdf_unsupported_font")
    widths: dict[int, float] = {}
    at = 0
    total = 0
    while at < len(items):
        if at + 1 >= len(items):
            raise ProofError("pdf_unsupported_font")
        first = int(_number(items[at]))
        second = _resolve(items[at + 1])
        if isinstance(second, generic.ArrayObject):
            total += len(second)
            if total > MAX_CMAP_CODES:
                raise ProofError("pdf_unsupported_font")
            for offset, width in enumerate(second):
                widths[first + offset] = _number(width)
            at += 2
            continue
        if at + 2 >= len(items):
            raise ProofError("pdf_unsupported_font")
        last = int(_number(second))
        total += last - first + 1
        if last < first or total > MAX_CMAP_CODES:
            raise ProofError("pdf_unsupported_font")
        width = _number(items[at + 2])
        for code in range(first, last + 1):
            widths[code] = width
        at += 3
    return widths


def load_font(raw: Any, budget: Budget) -> Font:
    """The two measured kinds: a WinAnsi simple font, or an embedded Identity-H CIDFontType2 with ToUnicode."""
    font = _resolve(raw)
    if not isinstance(font, generic.DictionaryObject) or font.get("/BaseFont") is None:
        raise ProofError("pdf_unsupported_font")
    subtype = str(font.get("/Subtype", ""))
    encoding = _resolve(font.get("/Encoding"))
    if subtype in ("/TrueType", "/Type1"):
        if str(encoding) != "/WinAnsiEncoding" or font.get("/ToUnicode") is not None:
            raise ProofError("pdf_unsupported_font")
        listed = _resolve(font.get("/Widths"))
        if listed is None:
            if str(font.get("/BaseFont")) != "/Helvetica" or subtype != "/Type1":
                raise ProofError("pdf_unsupported_font")
            return Font(False, {}, {code: helvetica_width(bytes([code]), 1000) for code in range(256)}, 0.0)
        first = int(_number(font.get("/FirstChar")))
        if not isinstance(listed, generic.ArrayObject) or len(listed) > 256 or not 0 <= first <= 255:
            raise ProofError("pdf_unsupported_font")
        return Font(False, {}, {first + offset: _number(width) for offset, width in enumerate(listed)}, 0.0)
    if subtype != "/Type0" or str(encoding) != "/Identity-H":
        raise ProofError("pdf_unsupported_font")
    descendants = _resolve(font.get("/DescendantFonts"))
    if not isinstance(descendants, generic.ArrayObject) or len(descendants) != 1:
        raise ProofError("pdf_unsupported_font")
    descendant = _resolve(descendants[0])
    if (not isinstance(descendant, generic.DictionaryObject) or str(descendant.get("/Subtype", "")) != "/CIDFontType2"
            or str(_resolve(descendant.get("/CIDToGIDMap"))) != "/Identity"):
        raise ProofError("pdf_unsupported_font")
    descriptor = _resolve(descendant.get("/FontDescriptor"))
    if not isinstance(descriptor, generic.DictionaryObject) or "/FontFile2" not in descriptor:
        raise ProofError("pdf_unsupported_font")
    if not budget.decode(_resolve(descriptor.get("/FontFile2"))):
        raise ProofError("pdf_unsupported_font")
    chars = parse_to_unicode(budget.decode(_resolve(font.get("/ToUnicode"))))
    default = descendant.get("/DW")
    return Font(True, chars, _cid_widths(descendant.get("/W")), 1000.0 if default is None else _number(default))


# -------------------------------------------------------------------------------------------------- page content


@dataclass
class Run:
    """One shown string: where it starts and ends on its baseline, its size on the page, and its text."""

    page: int
    order: int
    x: float
    end: float
    y: float
    size: float
    text: str
    font: Font


@dataclass
class Image:
    page: int
    order: int
    left: float
    bottom: float
    right: float
    top: float
    stream: Any


_TOKEN_RE = re.compile(
    rb"(?P<space>[\x00\t\n\f\r ]+)|(?P<comment>%[^\r\n]*)|(?P<hex><[0-9A-Fa-f\x00\t\n\f\r ]*>)|(?P<dict><<|>>)"
    rb"|(?P<open>\[)|(?P<close>\])|(?P<literal>\()|(?P<name>/[^\x00\t\n\f\r ()<>\[\]{}/%]*)"
    rb"|(?P<number>[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?![^\x00\t\n\f\r ()<>\[\]{}/%]))"
    rb"|(?P<word>[A-Za-z*'\"][A-Za-z0-9*'\"]*)")
_ESCAPES = {b"n": b"\n", b"r": b"\r", b"t": b"\t", b"b": b"\b", b"f": b"\f", b"(": b"(", b")": b")", b"\\": b"\\"}


def _literal(data: bytes, at: int) -> tuple[bytes, int]:
    """The bytes of a literal string that opened just before `at`, and the position after its closing parenthesis."""
    out = bytearray()
    depth = 1
    while at < len(data):
        ch = data[at:at + 1]
        at += 1
        if ch == b"\\":
            following = data[at:at + 1]
            if following in _ESCAPES:
                out += _ESCAPES[following]
                at += 1
            elif following in (b"\r", b"\n"):
                at += 2 if data[at:at + 2] == b"\r\n" else 1
            elif following and following in b"01234567":
                digits = re.match(rb"[0-7]{1,3}", data[at:at + 3]).group(0)
                out.append(int(digits, 8) & 0xFF)
                at += len(digits)
            continue
        if ch == b"(":
            depth += 1
        elif ch == b")":
            depth -= 1
            if not depth:
                return bytes(out), at
        out += ch
    raise ProofError("pdf_malformed")


def operations(data: bytes) -> list[tuple[str, list[Any]]]:
    """Operators with their operands: floats, names (str), strings (bytes) and arrays of those."""
    out: list[tuple[str, list[Any]]] = []
    operands: list[Any] = []
    array: list[Any] | None = None
    at = 0
    while at < len(data):
        match = _TOKEN_RE.match(data, at)
        if not match:
            raise ProofError("pdf_malformed")
        at = match.end()
        kind = match.lastgroup
        if kind in ("space", "comment"):
            continue
        if kind == "open":
            if array is not None:
                raise ProofError("pdf_malformed")
            array = []
            continue
        if kind == "close":
            if array is None:
                raise ProofError("pdf_malformed")
            operands.append(array)
            array = None
            continue
        if kind == "dict":
            raise _unsupported()
        if kind == "word":
            if array is not None:
                raise ProofError("pdf_malformed")
            out.append((match.group(0).decode("ascii"), operands))
            operands = []
            if len(out) > MAX_OPERATIONS:
                raise ProofError("pdf_decoded_limit_exceeded")
            continue
        if kind == "literal":
            value, at = _literal(data, at)
        elif kind == "hex":
            digits = re.sub(rb"[\x00\t\n\f\r ]", b"", match.group(0)[1:-1]).decode("ascii")
            value = bytes.fromhex(digits + "0" * (len(digits) % 2))
        elif kind == "name":
            value = match.group(0).decode("latin-1")
        else:
            value = float(match.group(0))
        target = operands if array is None else array
        target.append(value)
        if len(target) > MAX_ARRAY_ITEMS:
            raise ProofError("pdf_malformed")
    if operands or array is not None:
        raise ProofError("pdf_malformed")
    return out


Matrix = tuple[float, float, float, float, float, float]
IDENTITY: Matrix = (1.0, 0.0, 0.0, 1.0, 0.0, 0.0)


def _multiply(first: Matrix, second: Matrix) -> Matrix:
    a1, b1, c1, d1, e1, f1 = first
    a2, b2, c2, d2, e2, f2 = second
    return (a1 * a2 + b1 * c2, a1 * b2 + b1 * d2, c1 * a2 + d1 * c2, c1 * b2 + d1 * d2,
            e1 * a2 + f1 * c2 + e2, e1 * b2 + f1 * d2 + f2)


def _upright(matrix: Matrix) -> Matrix:
    """Only scaling and moving: nothing rotated, skewed or mirrored is a measured value."""
    if abs(matrix[1]) > 1e-4 or abs(matrix[2]) > 1e-4 or matrix[0] <= 0 or matrix[3] <= 0:
        raise ProofError("pdf_ambiguous_transform")
    return matrix


def _floats(operands: list[Any], count: int) -> list[float]:
    if len(operands) != count or not all(isinstance(value, float) for value in operands):
        raise ProofError("pdf_malformed")
    return operands


@dataclass
class _State:
    ctm: Matrix = IDENTITY
    white: bool = False
    font: Font | None = None
    size: float = 0.0
    char_space: float = 0.0
    word_space: float = 0.0
    scale: float = 1.0
    leading: float = 0.0
    rise: float = 0.0


# What the measured pages draw, and harmless relatives. Filling, clipping, shading, graphic states, inline pictures
# and marked content could hide or change a value and are not part of the profile.
_IGNORED = frozenset("G RG K w J j M d i ri m l c v y h re S s n".split())
_STATE_NUMBERS = {"Tc": "char_space", "Tw": "word_space", "TL": "leading", "Ts": "rise"}


class _Page:
    def __init__(self, page_obj: Any, number: int, budget: Budget, fonts: dict[int, Font]) -> None:
        self.number = number
        self.budget = budget
        self.fonts = fonts
        rotate = page_obj.get("/Rotate")
        if rotate is not None and int(rotate) % 360 != 0:
            raise ProofError("pdf_ambiguous_transform")
        media = page_obj.get("/MediaBox")
        if media is None:
            raise _unsupported()
        box = [float(value) for value in _resolve(media)]
        crop = page_obj.get("/CropBox")
        if len(box) != 4 or (crop is not None and [float(value) for value in _resolve(crop)] != box):
            raise ProofError("pdf_clipped_text")
        self.box = (min(box[0], box[2]), min(box[1], box[3]), max(box[0], box[2]), max(box[1], box[3]))
        resources = _resolve(page_obj.get("/Resources"))
        if not isinstance(resources, generic.DictionaryObject):
            raise _unsupported()
        self.font_names = _resolve(resources.get("/Font")) or {}
        self.xobjects = _resolve(resources.get("/XObject")) or {}
        contents = page_obj.get("/Contents")
        if contents is None:
            raise _unsupported()
        contents = _resolve(contents)
        streams = contents if isinstance(contents, generic.ArrayObject) else [contents]
        self.content = b"\n".join(budget.decode(_resolve(item)) for item in streams)

    def font(self, name: Any) -> Font:
        if not isinstance(name, str) or name not in self.font_names:
            raise ProofError("pdf_unsupported_font")
        raw = _resolve(self.font_names[name])
        if id(raw) not in self.fonts:
            self.fonts[id(raw)] = load_font(raw, self.budget)
        return self.fonts[id(raw)]

    def read(self, runs: list[Run], images: list[Image]) -> None:
        state = _State()
        saved: list[_State] = []
        text_matrix = line_matrix = IDENTITY
        in_text = False
        order = 0

        def show(items: list[Any]) -> None:
            nonlocal text_matrix
            if state.font is None:
                raise ProofError("pdf_malformed")
            pieces: list[str] = []
            start: float | None = None
            end = 0.0
            base = _multiply((1.0, 0.0, 0.0, 1.0, 0.0, state.rise), _multiply(text_matrix, state.ctm))
            _upright(base)
            for item in items:
                if isinstance(item, float):
                    text_matrix = _multiply((1.0, 0.0, 0.0, 1.0, -item / 1000.0 * state.size * state.scale, 0.0), text_matrix)
                    continue
                if not isinstance(item, bytes):
                    raise ProofError("pdf_malformed")
                for code, char, width in state.font.glyphs(item):
                    at = _multiply(text_matrix, state.ctm)
                    advance = width / 1000.0 * state.size + state.char_space
                    if not state.font.two_byte and code == 32:
                        advance += state.word_space
                    text_matrix = _multiply((1.0, 0.0, 0.0, 1.0, advance * state.scale, 0.0), text_matrix)
                    pieces.append(char)
                    if char.strip():
                        start = at[4] if start is None else start
                        end = max(end, at[4] + width / 1000.0 * state.size * state.scale * at[0])
            text = " ".join("".join(pieces).split())
            if not text:
                return
            size = state.size * base[3]
            if state.white or size < 4:
                raise ProofError("pdf_hidden_text")
            left, bottom, right, top = self.box
            if start < left - 1 or end > right + 1 or base[5] < bottom or base[5] + size > top + 1:
                raise ProofError("pdf_clipped_text")
            runs.append(Run(self.number, order, start, end, base[5], size, unicodedata.normalize("NFC", text), state.font))
            if len(runs) > MAX_RUNS:
                raise ProofError("pdf_decoded_limit_exceeded")

        def next_line(dx: float, dy: float) -> None:
            nonlocal text_matrix, line_matrix
            line_matrix = _multiply((1.0, 0.0, 0.0, 1.0, dx, dy), line_matrix)
            text_matrix = line_matrix

        for operator, operands in operations(self.content):
            order += 1
            if operator in _IGNORED:
                continue
            if operator == "q":
                if len(saved) >= MAX_GRAPHICS_DEPTH:
                    raise ProofError("pdf_too_deep")
                saved.append(_State(**vars(state)))
            elif operator == "Q":
                if not saved:
                    raise ProofError("pdf_malformed")
                state = saved.pop()
            elif operator == "cm":
                state.ctm = _multiply(_upright(tuple(_floats(operands, 6))), state.ctm)
            elif operator == "BT":
                if in_text:
                    raise ProofError("pdf_malformed")
                in_text = True
                text_matrix = line_matrix = IDENTITY
            elif operator == "ET":
                if not in_text:
                    raise ProofError("pdf_malformed")
                in_text = False
            elif operator == "g":
                state.white = _floats(operands, 1)[0] >= 0.95
            elif operator == "rg":
                state.white = all(value >= 0.95 for value in _floats(operands, 3))
            elif operator == "k":
                state.white = all(value <= 0.05 for value in _floats(operands, 4))
            elif operator == "Tf":
                if len(operands) != 2:
                    raise ProofError("pdf_malformed")
                state.font = self.font(operands[0])
                state.size = _floats(operands[1:], 1)[0]
            elif operator in _STATE_NUMBERS:
                setattr(state, _STATE_NUMBERS[operator], _floats(operands, 1)[0])
            elif operator == "Tz":
                state.scale = _floats(operands, 1)[0] / 100.0
                if state.scale <= 0:
                    raise ProofError("pdf_hidden_text")
            elif operator == "Tr":
                if _floats(operands, 1)[0] != 0:
                    raise ProofError("pdf_hidden_text")
            elif operator == "Do":
                if in_text or len(operands) != 1 or operands[0] not in self.xobjects:
                    raise ProofError("pdf_malformed")
                stream = _resolve(self.xobjects[operands[0]])
                if not isinstance(stream, generic.StreamObject) or str(stream.get("/Subtype", "")) != "/Image":
                    raise _unsupported()
                a, _, _, d, e, f = _upright(state.ctm)
                left, bottom, right, top = self.box
                if e < left - 1 or f < bottom - 1 or e + a > right + 1 or f + d > top + 1:
                    raise ProofError("pdf_clipped_text")
                images.append(Image(self.number, order, e, f, e + a, f + d, stream))
                if len(images) > 64:
                    raise ProofError("pdf_decoded_limit_exceeded")
            elif not in_text:
                raise _unsupported()
            elif operator == "Tm":
                line_matrix = _upright(tuple(_floats(operands, 6)))
                text_matrix = line_matrix
            elif operator == "Td":
                next_line(*_floats(operands, 2))
            elif operator == "TD":
                dx, dy = _floats(operands, 2)
                state.leading = -dy
                next_line(dx, dy)
            elif operator == "T*":
                next_line(0.0, -state.leading)
            elif operator == "Tj" and len(operands) == 1 and isinstance(operands[0], bytes):
                show(operands)
            elif operator == "TJ" and len(operands) == 1 and isinstance(operands[0], list):
                show(operands[0])
            elif operator == "'" and len(operands) == 1:
                next_line(0.0, -state.leading)
                show(operands)
            elif operator == '"' and len(operands) == 3:
                state.word_space, state.char_space = _floats(operands[:2], 2)
                next_line(0.0, -state.leading)
                show(operands[2:])
            else:
                raise _unsupported()
        if saved or in_text:
            raise ProofError("pdf_malformed")


def _reject_hidden_values(runs: list[Run], images: list[Image]) -> None:
    """Two strings in one place, or a picture painted over a string, leave the visible value unknown."""
    by_height = sorted(runs, key=lambda run: (run.page, run.y))
    for index, run in enumerate(by_height):
        for other in by_height[index + 1:]:
            if other.page != run.page or other.y - run.y >= 4:
                break
            if min(run.end, other.end) - max(run.x, other.x) > 1:
                raise ProofError("pdf_overlapping_text")
    for image in images:
        for run in runs:
            if (run.page == image.page and run.order < image.order and run.x < image.right - 0.5
                    and run.end > image.left + 0.5 and run.y < image.top - 0.5 and run.y + run.size * 0.7 > image.bottom + 0.5):
                raise ProofError("pdf_overlapping_text")


# ------------------------------------------------------------------------------------------------------- layout


@dataclass
class Line:
    """The strings of one column that share a baseline within 2 points, left to right."""

    y: float
    x: float
    end: float
    text: str
    size: float
    font: Font


def _lines(runs: list[Run], page: int, left: float, right: float, bottom: float = 0.0, top: float = 10000.0) -> list[Line]:
    """Lines of the strings that start in [left, right) with a baseline in (bottom, top), from the top down."""
    chosen = sorted((run for run in runs if run.page == page and left <= run.x < right and bottom < run.y < top),
                    key=lambda run: -run.y)
    groups: list[list[Run]] = []
    for run in chosen:
        if groups and groups[-1][0].y - run.y <= 2:
            groups[-1].append(run)
        else:
            groups.append([run])
    out = []
    for group in groups:
        group.sort(key=lambda run: run.x)
        out.append(Line(group[0].y, group[0].x, max(run.end for run in group), " ".join(run.text for run in group),
                        group[0].size, group[0].font))
    return out


def _anchor(lines: list[Line], pattern: str, x: float, y: float | None = None, code: str = "djki_unsupported_profile") -> Line:
    """Exactly one line with this text at its measured place."""
    found = [line for line in lines
             if re.fullmatch(pattern, line.text) and abs(line.x - x) <= 3 and (y is None or abs(line.y - y) <= 3)]
    if len(found) != 1:
        raise ProofError(code)
    return found[0]


def _value(runs: list[Run], page: int, left: float, right: float, row: Line, code: str) -> str:
    """The one value on a label's baseline."""
    found = _lines(runs, page, left, right, row.y - 2.01, row.y + 2.01)
    if len(found) != 1:
        raise ProofError(code)
    return found[0].text


def parse_date(text: str) -> dt.date:
    """An Indonesian date as printed, "5 April 2023"."""
    match = re.fullmatch(r"(\d{1,2}) ([A-Za-z]+) (\d{4})", text.strip())
    if not match or match.group(2).lower() not in MONTHS:
        raise ProofError("djki_invalid_dates")
    try:
        return dt.date(int(match.group(3)), MONTHS[match.group(2).lower()], int(match.group(1)))
    except ValueError as exc:
        raise ProofError("djki_invalid_dates") from exc


def _width(line: Line, text: str) -> float | None:
    """The width of `text` in the font and size of `line`, or None when the font does not say."""
    codes = {char: code for code, char in line.font.chars.items()} if line.font.two_byte else {}
    total = 0.0
    for char in text:
        if line.font.two_byte:
            code = codes.get(char)
        else:
            try:
                code = char.encode("cp1252")[0]
            except UnicodeEncodeError:
                code = None
        if code is None:
            return None
        width = line.font.widths.get(code, line.font.default_width)
        if not width:
            return None
        total += width / 1000.0 * line.size
    return total


def _holder_tokens(name: str) -> set[str]:
    """Words for spotting excluded forms only, never used for equality: every word, and every contiguous run of single
    letters from each initial, so that "P.T." and "P T" read as "PT" also beside other initials. A full word ends a run,
    and no part of an ordinary word is looked at."""
    words = [word for word in re.split(r"[\W_]+", name.upper()) if word]
    tokens = set(words)
    for at in range(len(words)):
        run = ""
        for word in words[at:at + LONGEST_TERM]:
            if len(word) != 1:
                break
            run += word
            tokens.add(run)
    return tokens


def screen_holder(name: Any, category: str | None) -> None:
    """Refuses a representative, several holders, an organisation and anything that is not only a name."""
    text = unicodedata.normalize("NFKC", name if isinstance(name, str) else "")
    tokens = _holder_tokens(text)
    if tokens & REPRESENTATIVE_TOKENS:
        raise ProofError("djki_holder_ambiguous")
    if re.search(r"[&,/;+]", text) or tokens & JOINT_TOKENS:
        raise ProofError("djki_multiple_holders")
    stated = " ".join(str(category or "").upper().split())
    if tokens & ORGANIZATION_TOKENS:
        raise ProofError("djki_holder_ambiguous" if stated in INDIVIDUAL_CATEGORIES else "djki_organization_holder")
    if stated in ORGANIZATION_CATEGORIES:
        raise ProofError("djki_organization_holder")
    if tokens & ADDRESS_TOKENS or re.search(r"\d", text):
        raise ProofError("djki_holder_ambiguous")


@dataclass(frozen=True)
class HolderField:
    """One page's holder field: the complete candidate name, its printed lines, the number of words before each line
    break (the total included) and where the address starts in the block."""

    page: int
    name: str
    lines: tuple[Line, ...]
    breaks: frozenset[int]
    address_start: int


def _folded(line: Line) -> str:
    return " ".join(unicodedata.normalize("NFKC", line.text).split())


def _adds_holder(text: str, words: frozenset[str]) -> bool:
    """A joint or list mark, or one of the excluded words, anywhere in the text."""
    return bool(re.search(r"[&+;]", text) or LIST_ITEM_RE.search(text) or _holder_tokens(text) & words)


def is_address_boundary(text: str) -> bool:
    """Whether the whole of one folded line is an address: a street, a named place or an RT or RW number, by itself or
    after "Alamat:" (which may also name a place), then only recognised continuations. Nothing is left unread."""
    if len(text) > MAX_ADDRESS_LINE or _adds_holder(text, ORGANIZATION_TOKENS | REPRESENTATIVE_TOKENS | JOINT_TOKENS):
        return False
    alamat = ALAMAT_RE.match(text)
    forms = (STREET_RE, LOCATION_RE, RT_RW_RE) + ((PLACE_RE,) if alamat else ())
    at = alamat.end() if alamat else 0
    part = next(filter(None, (form.match(text, at) for form in forms)), None)
    while part:
        end = part.end()
        comma = COMMA_RE.match(text, end)
        at = (comma or SPACE_RE.match(text, end)).end()
        if at == len(text):
            return True
        if not comma and at == end:
            return False
        part = RT_RW_RE.match(text, at)
        # Without a comma, other continuations are taken only after a number; else they belong to no part.
        if not part and (comma or re.search(r"\d[A-Za-z]?$", text[:end])):
            part = CONTINUATION_RE.match(text, at)
    return False


def split_holder(block: list[Line], page: int) -> HolderField:
    """Separates a page's block at its first address mark. That line must be wholly an address, and the rest of the
    block, from that line on and read as one text, may not show another holder (a joint or list mark, or a joint,
    company or representative word), however it is broken into lines. Otherwise, and with no such line or nothing above
    it, the holder is unknown. The address lines go no further than this."""
    for index, line in enumerate(block):
        text = _folded(line)
        if not ADDRESS_MARK_RE.search(text):
            continue
        if not index or not is_address_boundary(text):
            break
        tail = " ".join(_folded(item) for item in block[index:])
        if _adds_holder(tail, JOINT_TOKENS | ORGANIZATION_TOKENS | REPRESENTATIVE_TOKENS):
            break
        lines = tuple(block[:index])
        name = " ".join(unicodedata.normalize("NFC", " ".join(item.text for item in lines)).split())
        breaks = frozenset(itertools.accumulate(len(item.text.split()) for item in lines))
        return HolderField(page, name, lines, breaks, index)
    raise ProofError("djki_holder_ambiguous")


def holder_name(first: list[Line], second: list[Line], category: str | None = None) -> str:
    """The sole holder: the whole field above the address, the same on both pages. Nothing is shortened, and every line
    break inside the name must be explained as a wrap."""
    if not first or not second:
        raise ProofError("djki_missing_holder")
    if any(re.match(r"\s*\d+\s*[.)]", line.text) for line in (*first, *second)):
        raise ProofError("djki_multiple_holders")
    one, two = split_holder(first, 1), split_holder(second, 2)
    # Both complete candidates are screened before any break is taken for a wrap.
    for field in (one, two):
        screen_holder(field.name, category)
    if one.name != two.name or len(one.name) > 300:
        raise ProofError("djki_holder_ambiguous")
    for field, other in ((one, two), (two, one)):
        words = 0
        for line, following in zip(field.lines, field.lines[1:]):
            words += len(line.text.split())
            if words not in other.breaks:  # the other page prints the two words on one line
                continue
            needed = _width(line, " " + following.text.split()[0])
            if needed is None or line.end - line.x + needed <= HOLDER_WIDTH[field.page]:
                raise ProofError("djki_holder_ambiguous")
    return one.name


def read_certificate(pages: list[Any], budget: Budget, category_label: str | None = None) -> dict[str, Any]:
    """Every field of the measured layout except the brand name, and where its two pictures are. `category_label` is a
    qualified holder-category line of page one; production qualifies none."""
    runs: list[Run] = []
    images: list[Image] = []
    fonts: dict[int, Font] = {}
    for number, page_obj in enumerate(pages, start=1):
        _Page(page_obj, number, budget, fonts).read(runs, images)
    _reject_hidden_values(runs, images)

    # Page one: heading, the labels at x=58, their values at x=248.
    labels = _lines(runs, 1, 40, 232)
    heading = _lines(runs, 1, 100, 200, 790, 806)
    if len(heading) != 1 or heading[0].text != MINISTRY or abs(heading[0].x - 144.6) > 3:
        raise ProofError("djki_unknown_heading")
    _anchor(_lines(runs, 1, 180, 232, 760, 778), "SERTIFIKAT MEREK", 201.7, 769.1)
    name_row = _anchor(labels, "Nama dan alamat", 58, 682.7)
    _anchor(labels, r"\w{8} Merek", 58, 669.0)
    received_row = _anchor(labels, "Tanggal Penerimaan", 58)
    number_row = _anchor(labels, r"Nomor \w{11}", 58)
    etiket_row = _anchor(labels, "Etiket Merek", 58)
    protection = _anchor(labels, r"Perlindungan hak atas Merek .*", 58)
    if not name_row.y - 10 > received_row.y > number_row.y > etiket_row.y > protection.y:
        raise _unsupported()

    # Page two: header, the left column, the holder column beyond the gutter, then the goods across the page.
    top_two = _lines(runs, 2, 90, 300, 845, 880)  # the form's field numbers, "(999)", sit left of each column
    _anchor(top_two, "MEREK INDONESIA", 98, 861.5)
    header = _anchor(_lines(runs, 2, 362, 600, 845, 880), r"\S+", 368, 861.5, "djki_pending_application")
    footer = _anchor(_lines(runs, 2, 400, 600, 20, 45), r"\S+", 463.8, 32.5, "djki_pending_application")
    goods_label = _anchor(_lines(runs, 2, 90, 130), r"Uraian \w{6}/\w{4}", 103)
    for run in runs:
        if run.page == 2 and run.y > goods_label.y + 2 and (300 <= run.x < 328 or (run.x < 300 and run.end > 328)):
            raise ProofError("djki_holder_ambiguous")
    left = _lines(runs, 2, 90, 205, goods_label.y - 2)
    right = _lines(runs, 2, 362, 600, goods_label.y - 2)
    _anchor(left, "Nomor Permohonan", 103, 779.6)
    _anchor(left, "Tanggal Pengajuan", 103, 755.6)
    received_two = _anchor(left, "Tanggal Penerimaan", 103, 733.6)
    holder_label = _anchor(right, "Nama dan Alamat Pemilik Merek:", 370, 779.6)
    consultant = _anchor(right, "Nama dan Alamat Konsultan HKI:", 369)
    etiket_two = _anchor(right, "Contoh Etiket:", 370)
    class_row = _anchor(left, r"Kelas \w{6}/\w{4}", 104)
    if not holder_label.y > consultant.y > etiket_two.y > goods_label.y:
        raise _unsupported()

    registration = _value(runs, 1, 244, 600, number_row, "djki_pending_application")
    if not REGISTRATION_RE.fullmatch(registration) or header.text != registration or footer.text != registration:
        raise ProofError("djki_pending_application")
    if sum(len(REGISTRATION_RE.findall(run.text)) for run in runs if run.page == 1) != 1:
        raise ProofError("djki_ambiguous_field")

    received = parse_date(_value(runs, 1, 244, 600, received_row, "djki_invalid_dates"))
    if parse_date(_value(runs, 2, 215, 300, received_two, "djki_invalid_dates")) != received:
        raise ProofError("djki_invalid_dates")
    sentence = " ".join(line.text for line in labels if protection.y - 30 < line.y <= protection.y)
    ends = re.findall(r"sejak tanggal penerimaan sampai dengan tanggal (.{1,40}?), dan jangka waktu perlindungan", sentence)
    if len(ends) != 1:
        raise ProofError("djki_invalid_dates")
    until = parse_date(ends[0])

    block_one = _lines(runs, 1, 244, 600, received_row.y + 2, name_row.y + 3)
    block_two = [line for line in _lines(runs, 2, 362, 600, consultant.y + 2, holder_label.y - 2)]
    for block, x, start in ((block_one, 248, name_row.y - 1.5), (block_two, 370, holder_label.y - 16.3)):
        if block and (any(abs(line.x - x) > 2 for line in block) or abs(block[0].y - start) > 3
                      or any(above.y - below.y > 18 for above, below in zip(block, block[1:]))):
            raise ProofError("djki_holder_ambiguous")
    category = None
    if category_label:
        prefix = category_label.lower() + ":"
        found = [line.text[len(prefix):].strip() for line in labels if line.text.lower().startswith(prefix)]
        if len(found) > 1:
            raise ProofError("djki_holder_ambiguous")
        category = found[0] if found else None
    holder = holder_name(block_one, block_two, category)

    class_text = _value(runs, 2, 215, 300, class_row, "djki_invalid_class")
    if not re.fullmatch(r"\d{1,2}", class_text) or not 1 <= int(class_text) <= 45:
        raise ProofError("djki_invalid_class")
    nice_class = class_text.zfill(2)
    below = _lines(runs, 2, 40, 600, 60, goods_label.y - 2)
    if len(below) < 2 or any(abs(line.x - 103) > 2 for line in below):
        raise ProofError("djki_missing_goods")
    stated = re.fullmatch(r"Kelas (\d{1,2}) ?:", below[0].text)
    if not stated:
        raise ProofError("djki_invalid_class")
    if stated.group(1).zfill(2) != nice_class:
        raise ProofError("djki_invalid_class")
    joined = " ".join(line.text for line in below[1:])
    if joined.count("===") != 2 or not joined.startswith("===") or not joined.endswith("==="):
        raise ProofError("djki_missing_goods")
    goods = joined[3:-3].strip()
    if not goods or len(goods) > MAX_GOODS:
        raise ProofError("djki_missing_goods")


    return {
        "holder_category": category,
        "fields": {
            "registration_number": registration,
            "trademark_class": nice_class,
            "goods_services": goods,
            "holder_display_name": holder,
            "protection_start": received,
            "protection_end": until,
        },
        "pictures": (
            _picture_in(images, 1, 232, protection.y + 8, etiket_row.y + 14),
            _picture_in(images, 2, 300, goods_label.y + 2, etiket_two.y),
        ),
    }


def _picture_in(images: list[Image], page: int, left: float, bottom: float, top: float) -> Image:
    """The one picture that lies inside a measured region, with nothing painted over it afterwards. A larger picture
    painted before it, such as a background, does not reach the choice."""
    inside = [image for image in images
              if image.page == page and image.left >= left and image.bottom >= bottom and image.top <= top + 2]
    if len(inside) != 1:
        raise ProofError("djki_picture_ambiguous")
    chosen = inside[0]
    covered = any(other.page == page and other.order > chosen.order and other.left < chosen.right
                  and other.right > chosen.left and other.bottom < chosen.top and other.top > chosen.bottom
                  for other in images)
    if covered or chosen.right - chosen.left < 10 or chosen.top - chosen.bottom < 10:
        raise ProofError("djki_picture_ambiguous")
    return chosen


# ------------------------------------------------------------------------------------------------------ pictures


def jpeg_frame(data: bytes) -> tuple[int, int, int]:
    """Width, height and components from the frame header, read before anything is decoded."""
    if data[:2] != b"\xff\xd8":
        raise ProofError("djki_picture_unreadable")
    at = 2
    while at + 4 <= len(data):
        if data[at] != 0xFF:
            break
        marker = data[at + 1]
        if marker == 0xFF:
            at += 1
            continue
        length = int.from_bytes(data[at + 2:at + 4], "big")
        if length < 2 or at + 2 + length > len(data):
            break
        if marker in (0xC0, 0xC1, 0xC2):
            if length < 8:
                break
            height, width, components = struct.unpack(">HHB", data[at + 5:at + 10])
            return width, height, components
        if marker == 0xDA:
            break
        at += 2 + length
    raise ProofError("djki_picture_unreadable")


def _encoded(stream: Any) -> tuple[bytes, int, int]:
    filt = stream.get("/Filter")
    if isinstance(filt, generic.ArrayObject) and len(filt) == 1:
        filt = filt[0]
    if (str(filt) != "/DCTDecode" or str(_resolve(stream.get("/ColorSpace"))) != "/DeviceRGB"
            or stream.get("/BitsPerComponent") != 8
            or any(key in stream for key in ("/SMask", "/Mask", "/Decode", "/DecodeParms", "/ImageMask"))):
        raise ProofError("djki_picture_unreadable")
    data = bytes(stream.encoded_data)
    width, height = stream.get("/Width"), stream.get("/Height")
    if not data or len(data) > MAX_PICTURE_BYTES or not isinstance(width, int) or not isinstance(height, int):
        raise ProofError("djki_picture_unreadable")
    width, height = int(width), int(height)
    if not (1 <= width <= MAX_PICTURE_SIDE and 1 <= height <= MAX_PICTURE_SIDE) or jpeg_frame(data) != (width, height, 3):
        raise ProofError("djki_picture_unreadable")
    return data, width, height


def encode_png(width: int, height: int, pixels: bytes) -> bytes:
    """Pixels only: header, data, end. No metadata of the original picture can follow."""

    def chunk(kind: bytes, body: bytes) -> bytes:
        return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body))

    stride = width * 3
    rows = b"".join(b"\x00" + pixels[at:at + stride] for at in range(0, stride * height, stride))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(rows, 6)) + chunk(b"IEND", b""))


Decoder = Callable[[bytes], "tuple[int, int, bytes]"]


def cleaned_picture(pictures: tuple[Image, Image], decoder: Decoder | None, budget: Budget) -> bytes:
    """The page-two picture, bounded, decoded and written again as pixels only. The page-one picture has to show the
    same pixels. Without a qualified decoder nothing is sent anywhere."""
    streams = [pictures[0].stream] if pictures[0].stream is pictures[1].stream else [image.stream for image in pictures]
    encoded = [_encoded(stream) for stream in streams]
    total = sum(width * height for _, width, height in encoded)
    if total > MAX_PICTURE_PIXELS or len({(width, height) for _, width, height in encoded}) != 1:
        raise ProofError("djki_picture_ambiguous" if total <= MAX_PICTURE_PIXELS else "djki_picture_unreadable")
    budget.charge(total * 3)
    if decoder is None:
        raise ProofError("verifier_trust_config_invalid")
    decoded = []
    for data, width, height in encoded:
        try:
            got_width, got_height, pixels = decoder(data)
        except Exception as exc:
            raise ProofError("djki_picture_unreadable") from exc
        if (got_width, got_height) != (width, height) or len(pixels) != width * height * 3:
            raise ProofError("djki_picture_unreadable")
        decoded.append(pixels)
    if len(set(decoded)) != 1:
        raise ProofError("djki_picture_ambiguous")
    png = encode_png(encoded[-1][1], encoded[-1][2], decoded[-1])
    if len(png) > MAX_CLEAN_PICTURE_BYTES:
        raise ProofError("djki_picture_unreadable")
    return png
