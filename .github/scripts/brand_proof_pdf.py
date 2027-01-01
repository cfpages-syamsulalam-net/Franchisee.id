"""Bounded reader of the vida-personal-v1 letter: four classic-xref revisions and nothing else.

The reader walks the file once from the first byte. Every byte belongs to the header, an object, a cross-reference
table, a trailer or an end marker; stream contents are skipped by their declared length and never read as syntax.
It then checks what each revision is allowed to change. pyHanko's strict reader must agree with the result on a
rebuilt view of the same objects. Signature verification always uses the original bytes.
"""

from __future__ import annotations

import hashlib
import io
import re
import zlib
from dataclasses import dataclass, field
from typing import Any

from asn1crypto import crl as asn1_crl, ocsp as asn1_ocsp, x509
from pyhanko.pdf_utils import generic
from pyhanko.pdf_utils.reader import PdfFileReader

import brand_proof_policy as policy
from brand_proof_policy import ProofError

WHITESPACE = b"\x00\t\n\x0c\r "
DELIMITERS = b"()<>[]{}/%"
MAX_GAP_WHITESPACE = 64
MAX_PARSED_REVISIONS = 8
MAX_IMAGE_SIDE = 2000
MAX_IMAGE_PIXELS = 2_000_000
MAX_CMAP_BYTES = 256 * 1024

_OBJ_HEADER = re.compile(rb"(\d{1,7})[\x00\t\n\x0c\r ]+(\d{1,5})[\x00\t\n\x0c\r ]+obj(?![A-Za-z0-9])")
_NUMBER = re.compile(rb"[+-]?(?:\d{1,20}(?:\.\d{0,20})?|\.\d{1,20})")
_REF_TAIL = re.compile(rb"[\x00\t\n\x0c\r ]+(\d{1,5})[\x00\t\n\x0c\r ]+R(?![A-Za-z0-9])")
_EOL = re.compile(rb"\r\n|\n|\r")
_SUBSECTION = re.compile(rb"(\d{1,7}) (\d{1,7}) ?(?:\r\n|\n|\r)")
_ENTRY = re.compile(rb"(\d{10}) (\d{5}) ([nf])(?: \n| \r|\r\n)")
_HEADER = re.compile(rb"%PDF-1\.[4-7](?:\r\n|\n|\r)(?:%[\x80-\xff]{2,16}(?:\r\n|\n|\r))?")
_UUID_NAME = re.compile(r"[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12,13}")
_VRI_NAME = re.compile(r"[0-9A-F]{40}")
_RESOURCE_NAME = re.compile(r"[A-Za-z0-9]{1,16}")
STAMP_FONT_NAME = "PlusJakartaSans-Regular"

# Helvetica advance widths (Adobe font metrics) for the printable ASCII range; other WinAnsi bytes use the widest.
_HELVETICA_ASCII = (
    278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
    556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
    1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
    667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
    333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
    556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
)


def helvetica_width(data: bytes, size: float) -> float:
    total = 0
    for byte in data:
        total += _HELVETICA_ASCII[byte - 32] if 32 <= byte <= 126 else 1015
    return total * size / 1000.0


# ---------------------------------------------------------------------------------------------------- values

class Name(str):
    __slots__ = ()


class Operator(str):
    __slots__ = ()


@dataclass(frozen=True)
class Ref:
    num: int
    gen: int


@dataclass(frozen=True)
class Text:
    """A literal or hexadecimal string; start and end are the token's position, delimiters included."""

    raw: bytes
    hexadecimal: bool
    start: int
    end: int

    @property
    def data(self) -> bytes:
        if not self.hexadecimal:
            return self.raw
        digits = bytes(b for b in self.raw if b not in WHITESPACE)
        if not re.fullmatch(rb"[0-9A-Fa-f]*", digits):
            raise ProofError("pdf_malformed")
        if len(digits) % 2:
            digits += b"0"
        return bytes.fromhex(digits.decode("ascii"))


class _Lexer:
    def __init__(self, data: bytes, position: int = 0) -> None:
        self.data = data
        self.pos = position
        self.tokens: list[bytes] | None = None

    def skip_whitespace(self) -> None:
        start = self.pos
        data = self.data
        while self.pos < len(data) and data[self.pos] in WHITESPACE:
            self.pos += 1
            if self.pos - start > MAX_GAP_WHITESPACE:
                raise ProofError("letter_unaccounted_content")

    def _record(self, start: int) -> None:
        if self.tokens is not None:
            self.tokens.append(self.data[start:self.pos])

    def _regular_end(self, start: int) -> int:
        data = self.data
        end = start
        while end < len(data) and data[end] not in WHITESPACE and data[end] not in DELIMITERS:
            end += 1
        return end

    def value(self, depth: int = 0, operators: bool = False) -> Any:
        if depth > policy.MAX_PDF_DEPTH:
            raise ProofError("pdf_too_deep")
        self.skip_whitespace()
        data = self.data
        start = self.pos
        if start >= len(data):
            raise ProofError("pdf_malformed")
        head = data[start:start + 1]
        if data.startswith(b"<<", start):
            self.pos += 2
            self._record(start)
            result: dict[str, Any] = {}
            while True:
                self.skip_whitespace()
                if data.startswith(b">>", self.pos):
                    close = self.pos
                    self.pos += 2
                    self._record(close)
                    return result
                key = self.value(depth + 1)
                if not isinstance(key, Name) or str(key) in result:
                    raise ProofError("pdf_malformed")
                result[str(key)] = self.value(depth + 1)
        if head == b"<":
            end = data.find(b">", start + 1)
            if end < 0:
                raise ProofError("pdf_malformed")
            self.pos = end + 1
            self._record(start)
            return Text(data[start + 1:end], True, start, end + 1)
        if head == b"[":
            self.pos += 1
            self._record(start)
            items: list[Any] = []
            while True:
                self.skip_whitespace()
                if data.startswith(b"]", self.pos):
                    close = self.pos
                    self.pos += 1
                    self._record(close)
                    return items
                items.append(self.value(depth + 1))
                if len(items) > 4096:
                    raise ProofError("pdf_too_many_objects")
        if head == b"/":
            end = self._regular_end(start + 1)
            raw = data[start + 1:end]
            self.pos = end
            self._record(start)
            if re.search(rb"#(?![0-9A-Fa-f]{2})", raw) or len(raw) > 127:
                raise ProofError("pdf_malformed")
            decoded = re.sub(rb"#([0-9A-Fa-f]{2})", lambda m: bytes([int(m.group(1), 16)]), raw)
            return Name(decoded.decode("latin-1"))
        if head == b"(":
            return self._literal(start)
        match = _NUMBER.match(data, start)
        if match:
            token = match.group(0)
            end = match.end()
            if end != self._regular_end(start):
                raise ProofError("pdf_malformed")
            self.pos = end
            if token.isdigit():
                tail = _REF_TAIL.match(data, end)
                if tail and not operators:
                    self.pos = tail.end()
                    if self.tokens is not None:
                        self.tokens.extend([token, tail.group(1), b"R"])
                    return Ref(int(token), int(tail.group(1)))
            self._record(start)
            return float(token) if b"." in token else int(token)
        end = self._regular_end(start)
        if operators and end == start:
            raise ProofError("pdf_malformed")
        word = data[start:end]
        self.pos = end
        self._record(start)
        if word == b"true":
            return True
        if word == b"false":
            return False
        if word == b"null":
            return None
        if operators and re.fullmatch(rb"[A-Za-z]{1,3}\*?|'|\"", word):
            return Operator(word.decode("ascii"))
        if head == b"%":
            raise ProofError("letter_unaccounted_content")
        raise ProofError("pdf_malformed")

    def _literal(self, start: int) -> Text:
        data = self.data
        position = start + 1
        depth = 1
        out = bytearray()
        escapes = {ord("n"): 10, ord("r"): 13, ord("t"): 9, ord("b"): 8, ord("f"): 12,
                   ord("("): 40, ord(")"): 41, ord("\\"): 92}
        while position < len(data):
            byte = data[position]
            if byte == 92 and position + 1 < len(data):
                following = data[position + 1]
                if following in escapes:
                    out.append(escapes[following])
                    position += 2
                    continue
                if 48 <= following <= 55:
                    octal = re.match(rb"[0-7]{1,3}", data[position + 1:position + 4]).group(0)
                    out.append(int(octal, 8) & 0xFF)
                    position += 1 + len(octal)
                    continue
                if following in (10, 13):
                    position += 3 if data.startswith(b"\r\n", position + 1) else 2
                    continue
                position += 1
                continue
            if byte == 40:
                depth += 1
                if depth > policy.MAX_PDF_DEPTH:
                    raise ProofError("pdf_too_deep")
            elif byte == 41:
                depth -= 1
                if depth == 0:
                    self.pos = position + 1
                    self._record(start)
                    return Text(bytes(out), False, start, position + 1)
            out.append(byte)
            position += 1
            if len(out) > 8192:
                raise ProofError("pdf_malformed")
        raise ProofError("pdf_malformed")


# ---------------------------------------------------------------------------------------------------- file

@dataclass
class PhysicalObject:
    num: int
    gen: int
    offset: int
    end: int
    value: Any
    stream: bytes | None
    tokens: list[bytes]


@dataclass
class Revision:
    objects: list[PhysicalObject]
    xref_offset: int
    subsections: list[tuple[int, int]]
    entries: list[tuple[int, int, int, str, int]]  # object, offset or next free, generation, kind, subsection
    trailer: dict[str, Any]
    startxref: int
    eof_marker_end: int
    end: int
    state: dict[int, PhysicalObject] = field(default_factory=dict)
    written: set[int] = field(default_factory=set)
    tolerated_page_duplicate: bool = False


def _eol(data: bytes, position: int) -> int:
    match = _EOL.match(data, position)
    if not match:
        raise ProofError("pdf_malformed")
    return match.end()


def _parse_object(data: bytes, position: int) -> tuple[PhysicalObject, int]:
    header = _OBJ_HEADER.match(data, position)
    if not header:
        raise ProofError("letter_unaccounted_content")
    lexer = _Lexer(data, header.end())
    lexer.tokens = []
    value = lexer.value()
    tokens = lexer.tokens
    lexer.tokens = None
    lexer.skip_whitespace()
    stream: bytes | None = None
    if data.startswith(b"stream", lexer.pos):
        if not isinstance(value, dict):
            raise ProofError("pdf_malformed")
        start = lexer.pos + 6
        if data.startswith(b"\r\n", start):
            start += 2
        elif data.startswith(b"\n", start):
            start += 1
        else:
            raise ProofError("pdf_malformed")
        length = value.get("Length")
        if type(length) is not int or length < 0 or start + length > len(data):
            raise ProofError("pdf_malformed")
        stream = data[start:start + length]
        position = start + length
        match = _EOL.match(data, position)
        if match:
            position = match.end()
        if not data.startswith(b"endstream", position):
            raise ProofError("pdf_malformed")
        lexer.pos = position + 9
        lexer.skip_whitespace()
        if value.get("Type") in ("ObjStm", "XRef"):
            raise ProofError("letter_pdf_profile")
    if not data.startswith(b"endobj", lexer.pos):
        raise ProofError("pdf_malformed")
    end = lexer.pos + 6
    return PhysicalObject(int(header.group(1)), int(header.group(2)), header.start(),
                          end, value, stream, tokens), end


def parse_revisions(data: bytes) -> list[Revision]:
    header = _HEADER.match(data)
    if not header:
        raise ProofError("pdf_bad_magic")
    position = header.end()
    revisions: list[Revision] = []
    total_objects = 0
    while position < len(data):
        if len(revisions) >= MAX_PARSED_REVISIONS:
            raise ProofError("letter_unsigned_revision")
        objects: list[PhysicalObject] = []
        while True:
            lexer = _Lexer(data, position)
            lexer.skip_whitespace()
            position = lexer.pos
            if data.startswith(b"xref", position):
                break
            if data.startswith(b"startxref", position):
                raise ProofError("letter_pdf_profile")
            if position >= len(data):
                raise ProofError("letter_unaccounted_content" if revisions and not objects else "pdf_malformed")
            obj, position = _parse_object(data, position)
            objects.append(obj)
            total_objects += 1
            if total_objects > policy.MAX_PDF_OBJECTS:
                raise ProofError("pdf_too_many_objects")
        xref_offset = position
        position = _eol(data, position + 4)
        subsections: list[tuple[int, int]] = []
        entries: list[tuple[int, int, int, str, int]] = []
        while True:
            section = _SUBSECTION.match(data, position)
            if not section:
                break
            first, count = int(section.group(1)), int(section.group(2))
            position = section.end()
            if count < 1 or len(entries) + count > policy.MAX_PDF_OBJECTS:
                raise ProofError("letter_xref_invalid")
            for index in range(count):
                entry = _ENTRY.match(data, position)
                if not entry or entry.end() - position != 20:
                    raise ProofError("letter_xref_invalid")
                entries.append((first + index, int(entry.group(1)), int(entry.group(2)),
                                entry.group(3).decode("ascii"), len(subsections)))
                position = entry.end()
            subsections.append((first, count))
        if not subsections or not data.startswith(b"trailer", position):
            raise ProofError("letter_xref_invalid")
        lexer = _Lexer(data, position + 7)
        trailer = lexer.value()
        lexer.skip_whitespace()
        if not isinstance(trailer, dict) or not data.startswith(b"startxref", lexer.pos):
            raise ProofError("letter_xref_invalid")
        position = _eol(data, lexer.pos + 9)
        number = re.compile(rb"\d{1,10}").match(data, position)
        if not number:
            raise ProofError("letter_xref_invalid")
        position = _eol(data, number.end())
        if not data.startswith(b"%%EOF", position):
            raise ProofError("pdf_malformed")
        marker_end = position + 5
        match = _EOL.match(data, marker_end)
        position = match.end() if match else marker_end
        revisions.append(Revision(objects, xref_offset, subsections, entries, trailer,
                                  int(number.group(0)), marker_end, position))
    if not revisions:
        raise ProofError("pdf_malformed")
    return revisions


def _page_reference(revision: Revision) -> Ref:
    """The single page of the original letter."""
    try:
        catalog = revision.state[revision.trailer["Root"].num].value
        pages = revision.state[catalog["Pages"].num].value
        kids = pages["Kids"]
        if len(kids) != 1 or not isinstance(kids[0], Ref):
            raise ProofError("letter_template_unsupported")
        return kids[0]
    except (KeyError, AttributeError, TypeError) as exc:
        raise ProofError("letter_template_unsupported") from exc


def resolve_xref(revisions: list[Revision]) -> None:
    """Fills each revision's object state, and refuses any table that disagrees with the physical objects."""
    state: dict[int, PhysicalObject] = {}
    highest = 0
    page: Ref | None = None
    first_trailer = revisions[0].trailer
    for index, revision in enumerate(revisions):
        trailer = revision.trailer
        if set(trailer) - {"Size", "Root", "Info", "ID", "Prev"}:
            raise ProofError("letter_pdf_profile")
        if revision.startxref != revision.xref_offset:
            raise ProofError("letter_xref_invalid")
        if index == 0:
            if "Prev" in trailer:
                raise ProofError("letter_xref_invalid")
        elif trailer.get("Prev") != revisions[index - 1].xref_offset:
            raise ProofError("letter_xref_invalid")
        if not isinstance(trailer.get("Root"), Ref) or trailer["Root"] != first_trailer.get("Root") \
                or trailer.get("Info") != first_trailer.get("Info"):
            raise ProofError("letter_xref_invalid")

        physical = {obj.offset: obj for obj in revision.objects}
        listed: dict[int, list[tuple[int, int]]] = {}
        for num, offset, gen, kind, section in revision.entries:
            if num == 0:
                if kind != "f" or gen != 65535 or offset != 0:
                    raise ProofError("letter_xref_invalid")
                continue
            obj = physical.get(offset)
            if kind != "n" or gen != 0 or obj is None or obj.num != num or obj.gen != 0:
                raise ProofError("letter_xref_invalid")
            listed.setdefault(num, []).append((offset, section))
        by_number: dict[int, list[PhysicalObject]] = {}
        for obj in revision.objects:
            by_number.setdefault(obj.num, []).append(obj)

        for num in set(listed) | set(by_number):
            entries = listed.get(num, [])
            definitions = by_number.get(num, [])
            if not entries:
                raise ProofError("letter_unaccounted_content")
            if len(entries) == 1 and len(definitions) == 1:
                continue
            # The one tolerated repetition: the page, twice, in the stamp revision only.
            if index != 1 or page is None or num != page.num or len(entries) > 2 or len(definitions) > 2:
                raise ProofError("letter_xref_duplicate" if len(entries) > 1 else "letter_unaccounted_content")
            if any(revision.subsections[section] != (num, 1) for _, section in entries) and len(entries) > 1:
                raise ProofError("letter_xref_duplicate")
            if any(obj.tokens != definitions[0].tokens or obj.value != definitions[0].value
                   or obj.stream is not None for obj in definitions):
                raise ProofError("letter_xref_conflict")
            revision.tolerated_page_duplicate = True

        state = dict(state)
        revision.written = set(listed)
        for num, entries in listed.items():
            state[num] = physical[entries[0][0]]
            highest = max(highest, num)
        revision.state = state
        if trailer.get("Size") != highest + 1:
            raise ProofError("letter_xref_invalid")
        if index == 0:
            page = _page_reference(revision)


# ------------------------------------------------------------------------------------- independent reading

def _canonical(value: Any) -> Any:
    if isinstance(value, dict):
        return ("dict", tuple(sorted((key, _canonical(item)) for key, item in value.items())))
    if isinstance(value, list):
        return ("list", tuple(_canonical(item) for item in value))
    if isinstance(value, Name):
        return ("name", str(value))
    if isinstance(value, Text):
        return ("text", value.data)
    if isinstance(value, Ref):
        return ("ref", value.num, value.gen)
    if isinstance(value, bool):
        return ("bool", value)
    if isinstance(value, (int, float)):
        return ("number", float(value))
    return ("null",)


def _canonical_object(obj: PhysicalObject) -> Any:
    if obj.stream is None:
        return _canonical(obj.value)
    return ("stream", _canonical({k: v for k, v in obj.value.items() if k != "Length"}), obj.stream)


def _canonical_pyhanko(value: Any, depth: int = 0) -> Any:
    if depth > policy.MAX_PDF_DEPTH:
        raise ProofError("pdf_too_deep")
    if isinstance(value, generic.IndirectObject):
        return ("ref", value.idnum, value.generation)
    if isinstance(value, generic.DictionaryObject):
        items = tuple(sorted(
            (str(key)[1:], _canonical_pyhanko(value.raw_get(key), depth + 1))
            for key in value.keys()
            if not (isinstance(value, generic.StreamObject) and str(key) == "/Length")
        ))
        if isinstance(value, generic.StreamObject):
            return ("stream", ("dict", items), bytes(value.encoded_data))
        return ("dict", items)
    if isinstance(value, generic.ArrayObject):
        return ("list", tuple(_canonical_pyhanko(item, depth + 1) for item in list.__iter__(value)))
    if isinstance(value, generic.NameObject):
        return ("name", str(value)[1:])
    if isinstance(value, (generic.TextStringObject, generic.ByteStringObject)):
        return ("text", bytes(value.original_bytes))
    if isinstance(value, generic.BooleanObject):
        return ("bool", bool(value.value))
    if isinstance(value, generic.NullObject):
        return ("null",)
    return ("number", float(value))


def _reading_view(data: bytes, revisions: list[Revision]) -> bytes:
    """The same objects, byte for byte, with one unambiguous table entry per object in each revision."""
    out = bytearray(data[:_HEADER.match(data).end()])
    previous: int | None = None
    for revision in revisions:
        offsets: dict[int, int] = {}
        for num in sorted(revision.written, key=lambda n: revision.state[n].offset):
            obj = revision.state[num]
            offsets[num] = len(out)
            out += data[obj.offset:obj.end] + b"\n"
        table_at = len(out)
        numbers = sorted(offsets)
        out += b"xref\n0 1\n0000000000 65535 f \n"
        position = 0
        while position < len(numbers):
            run = position
            while run + 1 < len(numbers) and numbers[run + 1] == numbers[run] + 1:
                run += 1
            out += b"%d %d\n" % (numbers[position], run - position + 1)
            for num in numbers[position:run + 1]:
                out += b"%010d 00000 n \n" % offsets[num]
            position = run + 1
        trailer = revision.trailer
        out += b"trailer\n<< /Size %d /Root %d %d R" % (trailer["Size"], trailer["Root"].num, trailer["Root"].gen)
        if isinstance(trailer.get("Info"), Ref):
            out += b" /Info %d %d R" % (trailer["Info"].num, trailer["Info"].gen)
        if previous is not None:
            out += b" /Prev %d" % previous
        out += b" >>\nstartxref\n%d\n%%%%EOF\n" % table_at
        previous = table_at
    return bytes(out)


def require_strict_reader_agreement(data: bytes, revisions: list[Revision]) -> None:
    try:
        reader = PdfFileReader(io.BytesIO(_reading_view(data, revisions)), strict=True)
        if reader.xrefs.total_revisions != len(revisions):
            raise ProofError("letter_parser_disagreement")
        for index, revision in enumerate(revisions):
            for num in revision.written:
                seen = reader.get_object(generic.Reference(num, 0, reader), revision=index)
                if _canonical_pyhanko(seen) != _canonical_object(revision.state[num]):
                    raise ProofError("letter_parser_disagreement")
    except ProofError:
        raise
    except Exception as exc:
        raise ProofError("letter_parser_disagreement") from exc


# ---------------------------------------------------------------------------------------------- helpers

def _get(state: dict[int, PhysicalObject], value: Any, code: str) -> Any:
    """The direct value behind at most one level of reference."""
    if isinstance(value, Ref):
        obj = state.get(value.num)
        if obj is None or value.gen != 0 or obj.stream is not None:
            raise ProofError(code)
        value = obj.value
        if isinstance(value, Ref):
            raise ProofError(code)
    return value


def _dictionary(state: dict[int, PhysicalObject], value: Any, code: str) -> dict[str, Any]:
    value = _get(state, value, code)
    if not isinstance(value, dict):
        raise ProofError(code)
    return value


def _array(state: dict[int, PhysicalObject], value: Any, code: str) -> list[Any]:
    value = _get(state, value, code)
    if not isinstance(value, list):
        raise ProofError(code)
    return value


def _stream_object(state: dict[int, PhysicalObject], value: Any, code: str) -> PhysicalObject:
    obj = state.get(value.num) if isinstance(value, Ref) and value.gen == 0 else None
    if obj is None or obj.stream is None:
        raise ProofError(code)
    return obj


class Budget:
    """Cumulative decoded bytes across the whole letter."""

    def __init__(self) -> None:
        self.left = policy.MAX_DECODED_BYTES

    def decode(self, obj: PhysicalObject) -> bytes:
        name = obj.value.get("Filter")
        if name is None:
            out = obj.stream
        elif isinstance(name, Name) and str(name) == "FlateDecode":
            try:
                engine = zlib.decompressobj()
                out = engine.decompress(obj.stream, self.left + 1)
                if len(out) > self.left or engine.unconsumed_tail:
                    raise ProofError("pdf_decoded_limit_exceeded")
                if not engine.eof or engine.unused_data:
                    raise ProofError("pdf_malformed")
            except zlib.error as exc:
                raise ProofError("pdf_malformed") from exc
        else:
            raise ProofError("letter_pdf_profile")
        if len(out) > self.left:
            raise ProofError("pdf_decoded_limit_exceeded")
        self.left -= len(out)
        return out


def _keys(value: dict[str, Any], required: set[str], optional: set[str], code: str) -> None:
    if not required <= set(value) <= required | optional:
        raise ProofError(code)


def _is_name(value: Any, expected: str) -> bool:
    return isinstance(value, Name) and str(value) == expected


def _numbers(value: Any, count: int, code: str) -> list[float]:
    if not isinstance(value, list) or len(value) != count \
            or any(type(item) not in (int, float) or not -10000 <= item <= 10000 for item in value):
        raise ProofError(code)
    return [float(item) for item in value]


def _rect_matches(found: list[float], expected: tuple[float, ...]) -> bool:
    return all(abs(a - b) <= policy.RECT_TOLERANCE for a, b in zip(found, expected))


def content_operations(data: bytes, code: str) -> list[tuple[str, list[Any]]]:
    lexer = _Lexer(data)
    operations: list[tuple[str, list[Any]]] = []
    operands: list[Any] = []
    try:
        while True:
            while lexer.pos < len(data) and data[lexer.pos] in WHITESPACE:
                lexer.pos += 1
            if lexer.pos >= len(data):
                break
            item = lexer.value(operators=True)
            if isinstance(item, Operator):
                operations.append((str(item), operands))
                operands = []
            else:
                operands.append(item)
                if len(operands) > 8:
                    raise ProofError(code)
            if len(operations) > 2000:
                raise ProofError(code)
    except ProofError as exc:
        if exc.code.startswith("pdf_too"):
            raise
        raise ProofError(code) from exc
    if operands:
        raise ProofError(code)
    return operations


# ------------------------------------------------------------------------------------- the original letter

def _check_letter_text(content: bytes) -> None:
    band_low, band_high = policy.SIGNING_BAND
    size = None
    origin = None
    in_text = False
    for operator, operands in content_operations(content, "letter_template_unsupported"):
        if operator == "BT" and not operands and not in_text:
            in_text, origin = True, None
        elif operator == "ET" and not operands and in_text:
            in_text = False
        elif operator == "Tf" and in_text and len(operands) == 2 and _is_name(operands[0], "F1") \
                and type(operands[1]) in (int, float) and 6 <= operands[1] <= 24:
            size = float(operands[1])
        elif operator == "Tm" and in_text:
            matrix = _numbers(operands, 6, "letter_template_unsupported")
            if matrix[:4] != [1.0, 0.0, 0.0, 1.0]:
                raise ProofError("letter_template_unsupported")
            origin = (matrix[4], matrix[5])
        elif operator == "Tj" and in_text and size and origin and len(operands) == 1 and isinstance(operands[0], Text):
            x, y = origin
            top = y + policy.HELVETICA_ASCENT * size
            bottom = y - policy.HELVETICA_DESCENT * size
            if top >= band_low and bottom <= band_high:
                raise ProofError("letter_signing_area_occupied")
            if x < 0 or x + helvetica_width(operands[0].data, size) > policy.PAGE_WIDTH \
                    or bottom < 0 or top > policy.PAGE_HEIGHT:
                raise ProofError("letter_template_unsupported")
            origin = None
        else:
            raise ProofError("letter_template_unsupported")
    if in_text:
        raise ProofError("letter_template_unsupported")


def _check_template(revision: Revision, budget: Budget) -> None:
    code = "letter_template_unsupported"
    state = revision.state
    root = revision.trailer["Root"]
    catalog = _dictionary(state, root, code)
    _keys(catalog, {"Type", "Pages"}, set(), code)
    pages = _dictionary(state, catalog["Pages"], code)
    _keys(pages, {"Type", "Count", "Kids"}, set(), code)
    page_ref = _page_reference(revision)
    page = _dictionary(state, page_ref, code)
    _keys(page, {"Type", "MediaBox", "Resources", "Contents", "Parent"}, set(), code)
    if not (_is_name(catalog["Type"], "Catalog") and _is_name(pages["Type"], "Pages") and pages["Count"] == 1
            and _is_name(page["Type"], "Page") and page["Parent"] == catalog["Pages"]
            and _numbers(page["MediaBox"], 4, code) == [0.0, 0.0, policy.PAGE_WIDTH, policy.PAGE_HEIGHT]):
        raise ProofError(code)
    resources = _dictionary(state, page["Resources"], code)
    _keys(resources, {"Font"}, set(), code)
    fonts = _dictionary(state, resources["Font"], code)
    _keys(fonts, {"F1"}, set(), code)
    font = _dictionary(state, fonts["F1"], code)
    _keys(font, {"Type", "Subtype", "BaseFont", "Encoding"}, set(), code)
    if not (_is_name(font["Type"], "Font") and _is_name(font["Subtype"], "Type1")
            and _is_name(font["BaseFont"], "Helvetica") and _is_name(font["Encoding"], "WinAnsiEncoding")):
        raise ProofError(code)
    content = _stream_object(state, page["Contents"], code)
    _keys(content.value, {"Length"}, set(), code)
    known = {root.num, catalog["Pages"].num, page_ref.num, fonts["F1"].num, page["Contents"].num}
    info = revision.trailer.get("Info")
    if info is not None:
        record = _dictionary(state, info, code)
        _keys(record, set(), {"Producer", "ModDate", "CreationDate", "Title"}, code)
        if any(not isinstance(item, Text) for item in record.values()):
            raise ProofError(code)
        known.add(info.num)
    if set(revision.written) != known:
        raise ProofError(code)
    _check_letter_text(budget.decode(content))


def check_base_template(base: bytes) -> None:
    """The stored original letter is one revision of the generator's own shape, with an empty signing band."""
    try:
        PdfFileReader(io.BytesIO(base), strict=True).root  # noqa: B018 - parsing is the check
    except Exception as exc:
        raise ProofError("pdf_malformed") from exc
    revisions = parse_revisions(base)
    if len(revisions) != 1:
        raise ProofError("letter_template_unsupported")
    resolve_xref(revisions)
    _check_template(revisions[0], Budget())


# ----------------------------------------------------------------------------------------- R1: the stamp

def _rewrites(revisions: list[Revision], index: int) -> tuple[set[int], set[int]]:
    before = set(revisions[index - 1].state)
    return revisions[index].written & before, revisions[index].written - before


def _require_closed(state: dict[int, PhysicalObject], roots: list[Any], new: set[int], allowed: set[Ref],
                    code: str) -> None:
    """Every new object is reachable from the roots, and nothing reachable points at older objects."""
    seen: set[int] = set()
    pending = list(roots)
    steps = 0
    while pending:
        steps += 1
        if steps > 20000:
            raise ProofError("pdf_too_many_objects")
        value = pending.pop()
        if isinstance(value, Ref):
            if value in allowed or value.num in seen:
                continue
            if value.num not in new or value.gen != 0:
                raise ProofError(code)
            seen.add(value.num)
            pending.append(state[value.num].value)
        elif isinstance(value, dict):
            pending.extend(value.values())
        elif isinstance(value, list):
            pending.extend(value)
    if seen != new:
        raise ProofError(code)


def _check_stamp_font(state: dict[int, PhysicalObject], reference: Any, trust: policy.TrustBundle,
                      budget: Budget) -> list[float]:
    """The one approved font resource. Returns ascent, descent, default width and the width table."""
    code = "letter_appearance_unsupported"
    font = _dictionary(state, reference, code)
    _keys(font, {"Type", "BaseFont", "Subtype", "Encoding", "DescendantFonts", "ToUnicode"}, set(), code)
    if not (_is_name(font["Type"], "Font") and _is_name(font["Subtype"], "Type0")
            and _is_name(font["BaseFont"], STAMP_FONT_NAME) and _is_name(font["Encoding"], "Identity-H")):
        raise ProofError(code)
    descendants = _array(state, font["DescendantFonts"], code)
    if len(descendants) != 1:
        raise ProofError(code)
    child = _dictionary(state, descendants[0], code)
    _keys(child, {"Type", "Subtype", "BaseFont", "CIDSystemInfo", "FontDescriptor", "W"},
          {"DW", "CIDToGIDMap"}, code)
    if not (_is_name(child["Type"], "Font") and _is_name(child["Subtype"], "CIDFontType2")
            and _is_name(child["BaseFont"], STAMP_FONT_NAME)):
        raise ProofError(code)
    if "CIDToGIDMap" in child and not _is_name(child["CIDToGIDMap"], "Identity"):
        raise ProofError(code)
    system = _dictionary(state, child["CIDSystemInfo"], code)
    _keys(system, {"Registry", "Ordering", "Supplement"}, set(), code)
    if not isinstance(system["Registry"], Text) or system["Registry"].data != b"Adobe" \
            or not isinstance(system["Ordering"], Text) or system["Ordering"].data != b"Identity" \
            or system["Supplement"] != 0:
        raise ProofError(code)
    descriptor = _dictionary(state, child["FontDescriptor"], code)
    _keys(descriptor, {"Type", "FontName", "Flags", "FontBBox", "Ascent", "Descent", "FontFile2"},
          {"FontWeight", "ItalicAngle", "CapHeight", "XHeight", "StemV"}, code)
    if not (_is_name(descriptor["Type"], "FontDescriptor") and _is_name(descriptor["FontName"], STAMP_FONT_NAME)):
        raise ProofError(code)
    program = _stream_object(state, descriptor["FontFile2"], code)
    _keys(program.value, {"Length", "Filter", "Length1"}, set(), code)
    decoded = budget.decode(program)
    if program.value["Length1"] != len(decoded):
        raise ProofError(code)
    # A name is not evidence: the font program itself must be one the qualification run approved.
    if not trust.stamp_font_sha256:
        raise ProofError("verifier_trust_config_invalid")
    if hashlib.sha256(decoded).hexdigest() not in trust.stamp_font_sha256:
        raise ProofError(code)
    to_unicode = _stream_object(state, font["ToUnicode"], code)
    _keys(to_unicode.value, {"Length"}, {"Filter"}, code)
    _check_cmap(budget.decode(to_unicode), code)
    ascent = descriptor["Ascent"]
    descent = descriptor["Descent"]
    default = child.get("DW", 1000)
    if type(ascent) not in (int, float) or type(descent) not in (int, float) or type(default) not in (int, float) \
            or not 0 < ascent <= 2000 or not -1000 <= descent <= 0 or not 0 <= default <= 4000:
        raise ProofError(code)
    widths = _widths(_array(state, child["W"], code), code)
    return [float(ascent), float(descent), float(default), widths]


def _widths(array: list[Any], code: str) -> dict[int, float]:
    widths: dict[int, float] = {}
    position = 0

    def add(cid: int, width: Any) -> None:
        if type(width) not in (int, float) or not 0 <= width <= 4000 or not 0 <= cid <= 0xFFFF:
            raise ProofError(code)
        widths[cid] = float(width)

    while position < len(array):
        first = array[position]
        if type(first) is not int or position + 1 >= len(array):
            raise ProofError(code)
        second = array[position + 1]
        if isinstance(second, list):
            for offset, width in enumerate(second):
                add(first + offset, width)
            position += 2
        elif type(second) is int and position + 2 < len(array) and 0 <= second - first <= 0xFFFF:
            for cid in range(first, second + 1):
                add(cid, array[position + 2])
                if len(widths) > 0x10000:
                    raise ProofError(code)
            position += 3
        else:
            raise ProofError(code)
    return widths


_CMAP_WORDS = frozenset({
    "findresource", "begin", "end", "dict", "def", "begincmap", "endcmap", "begincodespacerange",
    "endcodespacerange", "beginbfchar", "endbfchar", "beginbfrange", "endbfrange", "currentdict",
    "defineresource", "pop", "CMapName",
})


def _check_cmap(data: bytes, code: str) -> None:
    """A character map made of the standard operators only; nothing in it can name another resource."""
    if len(data) > MAX_CMAP_BYTES:
        raise ProofError(code)
    body = re.sub(rb"%[^\r\n]*", b" ", data)
    token = re.compile(rb"<<|>>|<[0-9A-Fa-f\s]*>|\((?:\\.|[^\\()])*\)|/[A-Za-z0-9_.-]+|-?\d+|[A-Za-z]+|\[|\]|\s+")
    position = 0
    while position < len(body):
        match = token.match(body, position)
        if not match:
            raise ProofError(code)
        word = match.group(0)
        if re.fullmatch(rb"[A-Za-z]+", word) and word.decode("ascii") not in _CMAP_WORDS:
            raise ProofError(code)
        position = match.end()


def _check_stamp_appearance(content: bytes, box: list[float], font_name: str, metrics: list[Any]) -> None:
    code = "letter_appearance_unsupported"
    bounds = "letter_appearance_bounds"
    ascent, descent, default, widths = metrics
    x0, y0, x1, y1 = box
    eps = 0.000001

    def numbers(operands: list[Any], count: int) -> list[float]:
        values = _numbers(operands, count, code)
        if any(abs(v) > 2000 for v in values):
            raise ProofError(bounds)
        return values

    stack: list[tuple[float, float, float, float, str]] = []
    shift = (0.0, 0.0)
    size = 0.0
    leading = 0.0
    fill_space = "DeviceGray"
    text_matrix: list[float] | None = None  # scale x, scale y, line x, line y
    cursor = 0.0
    clipped = False  # terminal: only final glyph of one ordinary Tj run may clip
    saw_text = False
    for operator, operands in content_operations(content, code):
        in_text = text_matrix is not None
        if operator == "q" and not operands and not in_text:
            if clipped:
                # only necessary closing Qs are allowed after clipped glyph; q is not
                raise ProofError(bounds)
            stack.append((shift[0], shift[1], size, leading, fill_space))
            if len(stack) > 8:
                raise ProofError(code)
        elif operator == "Q" and not operands and not in_text and stack:
            shift_x, shift_y, size, leading, fill_space = stack.pop()
            shift = (shift_x, shift_y)
        elif operator == "cm" and not in_text:
            if clipped:
                raise ProofError(bounds)
            matrix = numbers(operands, 6)
            if matrix[:4] != [1.0, 0.0, 0.0, 1.0]:
                raise ProofError(code)
            shift = (shift[0] + matrix[4], shift[1] + matrix[5])
        elif operator == "cs" and len(operands) == 1 and _is_name(operands[0], "DeviceRGB"):
            if clipped:
                raise ProofError(bounds)
            fill_space = "DeviceRGB"
        elif operator == "sc":
            if clipped:
                raise ProofError(bounds)
            if fill_space != "DeviceRGB":
                raise ProofError(code)
            if any(not 0 <= v <= 1 for v in numbers(operands, 3)):
                raise ProofError(code)
        elif operator == "rg":
            if clipped:
                raise ProofError(bounds)
            fill_space = "DeviceRGB"
            if any(not 0 <= v <= 1 for v in numbers(operands, 3)):
                raise ProofError(code)
        elif operator == "RG":
            if clipped:
                raise ProofError(bounds)
            if any(not 0 <= v <= 1 for v in numbers(operands, 3)):
                raise ProofError(code)
        elif operator == "g":
            if clipped:
                raise ProofError(bounds)
            fill_space = "DeviceGray"
            if any(not 0 <= v <= 1 for v in numbers(operands, 1)):
                raise ProofError(code)
        elif operator == "G":
            if clipped:
                raise ProofError(bounds)
            if any(not 0 <= v <= 1 for v in numbers(operands, 1)):
                raise ProofError(code)
        elif operator == "k":
            if clipped:
                raise ProofError(bounds)
            fill_space = "DeviceCMYK"
            if any(not 0 <= v <= 1 for v in numbers(operands, 4)):
                raise ProofError(code)
        elif operator == "K":
            if clipped:
                raise ProofError(bounds)
            if any(not 0 <= v <= 1 for v in numbers(operands, 4)):
                raise ProofError(code)
        elif operator == "BT" and not operands and not in_text:
            if clipped:
                raise ProofError(bounds)
            text_matrix, cursor = [1.0, 1.0, 0.0, 0.0], 0.0
        elif operator == "ET" and not operands and in_text:
            text_matrix = None
        elif operator == "Tf" and len(operands) == 2 and _is_name(operands[0], font_name) \
                and type(operands[1]) in (int, float):
            if clipped:
                raise ProofError(bounds)
            if not 0 < operands[1] <= 24:
                raise ProofError(bounds)
            size = float(operands[1])
        elif operator == "TL":
            if clipped:
                raise ProofError(bounds)
            leading = numbers(operands, 1)[0]
        elif operator == "Tm" and in_text:
            if clipped:
                raise ProofError(bounds)
            matrix = numbers(operands, 6)
            if matrix[1] != 0 or matrix[2] != 0 or not 0 < matrix[0] <= 4 or not 0 < matrix[3] <= 4:
                raise ProofError(code)
            text_matrix, cursor = [matrix[0], matrix[3], matrix[4], matrix[5]], 0.0
        elif operator in ("Td", "TD") and in_text:
            if clipped:
                raise ProofError(bounds)
            dx, dy = numbers(operands, 2)
            if operator == "TD":
                leading = -dy
            text_matrix[2] += dx * text_matrix[0]
            text_matrix[3] += dy * text_matrix[1]
            cursor = 0.0
        elif operator == "T*" and not operands and in_text:
            if clipped:
                raise ProofError(bounds)
            text_matrix[3] -= leading * text_matrix[1]
            cursor = 0.0
        elif operator in ("Tj", "TJ") and in_text and len(operands) == 1 and size > 0:
            if clipped:
                raise ProofError(bounds)
            parts = operands[0] if operator == "TJ" and isinstance(operands[0], list) else operands
            if operator == "TJ" and not isinstance(operands[0], list):
                raise ProofError(code)
            scale_x, scale_y, line_x, line_y = text_matrix
            has_adjustment = any(type(part) in (int, float) for part in parts) if operator == "TJ" else False
            for part in parts:
                if type(part) in (int, float) and operator == "TJ":
                    cursor -= part * size / 1000.0
                    continue
                if not isinstance(part, Text) or len(part.data) % 2:
                    raise ProofError(code)
                raw = part.data
                for index in range(0, len(raw), 2):
                    width = widths.get(int.from_bytes(raw[index:index + 2], "big"), default) * size / 1000.0
                    left = line_x + shift[0] + cursor * scale_x
                    right = left + width * scale_x
                    bottom = line_y + shift[1] + descent * size / 1000.0 * scale_y
                    top = line_y + shift[1] + ascent * size / 1000.0 * scale_y
                    if left < x0 - eps or bottom < y0 - eps or top > y1 + eps:
                        raise ProofError(bounds)
                    if right > x1 + eps:
                        over = right - x1
                        # Only final glyph of a single ordinary Tj run starting at form's left edge.
                        is_last_glyph = (index + 2 == len(raw)) and (part is parts[-1])
                        if (over > 3.0 + eps or not is_last_glyph or operator != "Tj"
                                or saw_text or len(parts) != 1 or has_adjustment
                                or abs((line_x + shift[0]) - x0) > eps or not (x0 - eps <= left < x1)):
                            raise ProofError(bounds)
                        clipped = True
                    elif clipped:
                        raise ProofError(bounds)
                    cursor += width
                saw_text = True
        else:
            raise ProofError(code)
    if stack or text_matrix is not None:
        raise ProofError(code)


def _rect_in_reserved(rect: list[float], code: str) -> list[float]:
    x0, y0, x1, y1 = rect
    rx0, ry0, rx1, ry1 = policy.RESERVED_AREA
    if not (rx0 <= x0 < x1 <= rx1 and ry0 <= y0 < y1 <= ry1):
        raise ProofError(code)
    return rect


def _rects_separated(a: list[float], b: list[float], gap: float) -> bool:
    ax0, ay0, ax1, ay1 = a
    bx0, by0, bx1, by1 = b
    # Positive gap means separated by at least gap in any axis; overlap/too-close => False.
    return max(bx0 - ax1, ax0 - bx1, by0 - ay1, ay0 - by1) >= gap


def _check_stamp_revision(revisions: list[Revision], trust: policy.TrustBundle, budget: Budget) -> Ref:
    base, revision = revisions[0], revisions[1]
    state = revision.state
    root = base.trailer["Root"]
    pages_ref = base.state[root.num].value["Pages"]
    page_ref = _page_reference(base)
    rewritten, new = _rewrites(revisions, 1)
    if rewritten - {root.num, pages_ref.num, page_ref.num}:
        raise ProofError("letter_base_modified")
    for num in (root.num, pages_ref.num):
        if _canonical_object(state[num]) != _canonical_object(base.state[num]):
            raise ProofError("letter_base_modified")
    if state[page_ref.num].stream is not None or not isinstance(state[page_ref.num].value, dict):
        raise ProofError("letter_base_modified")
    before = base.state[page_ref.num].value
    after = state[page_ref.num].value
    if set(after) != set(before) | {"Annots"} \
            or any(_canonical(after[key]) != _canonical(before[key]) for key in before):
        raise ProofError("letter_base_modified" if "Annots" in after else "letter_revision_profile")
    annots = _array(state, after["Annots"], "letter_stamp_profile")
    if len(annots) != 1:
        raise ProofError("letter_annotation_forbidden")
    stamp_ref = annots[0]
    if not isinstance(stamp_ref, Ref) or stamp_ref.num not in new:
        raise ProofError("letter_stamp_profile")
    stamp = _dictionary(state, stamp_ref, "letter_stamp_profile")
    if _is_name(stamp.get("Subtype"), "Widget"):
        raise ProofError("letter_revision_profile")
    if {"A", "AA", "Action"} & set(stamp):
        raise ProofError("letter_annotation_forbidden")
    _keys(stamp, {"Type", "Subtype", "F", "AP", "IT", "Rect"}, set(), "letter_stamp_profile")
    if not (_is_name(stamp["Type"], "Annot") and _is_name(stamp["Subtype"], "Stamp") and stamp["F"] == 708
            and isinstance(stamp["IT"], Name) and _UUID_NAME.fullmatch(stamp["IT"])):
        raise ProofError("letter_stamp_profile")
    rect = _rect_in_reserved(_numbers(stamp["Rect"], 4, "letter_stamp_profile"), "letter_stamp_overlap")
    stamp_rect = rect

    normal = _dictionary(state, stamp["AP"], "letter_appearance_unsupported")
    _keys(normal, {"N"}, set(), "letter_appearance_unsupported")
    form = _stream_object(state, normal["N"], "letter_appearance_unsupported")
    _keys(form.value, {"Type", "Subtype", "BBox", "Resources", "Length"}, {"Filter", "FormType"},
          "letter_appearance_unsupported")
    if not (_is_name(form.value["Type"], "XObject") and _is_name(form.value["Subtype"], "Form")
            and form.value.get("FormType", 1) == 1):
        raise ProofError("letter_appearance_unsupported")
    box = _numbers(form.value["BBox"], 4, "letter_appearance_bounds")
    if not _rect_matches(box, tuple(rect)):
        raise ProofError("letter_appearance_bounds")
    resources = _dictionary(state, form.value["Resources"], "letter_appearance_unsupported")
    _keys(resources, {"Font"}, set(), "letter_appearance_unsupported")
    fonts = _dictionary(state, resources["Font"], "letter_appearance_unsupported")
    if len(fonts) != 1:
        raise ProofError("letter_appearance_unsupported")
    (font_name, font_ref), = fonts.items()
    if not _RESOURCE_NAME.fullmatch(font_name):
        raise ProofError("letter_appearance_unsupported")
    # No reference into the original letter; checked before the font is read.
    _require_closed(state, [stamp_ref], new, set(), "letter_resource_invalid")
    content = budget.decode(form)
    metrics = _check_stamp_font(state, font_ref, trust, budget)
    # stamp BBox must match actual stamp rect; stamp text/box move together as stored.
    if not _rect_matches(box, tuple(rect)):
        raise ProofError("letter_appearance_bounds")
    _check_stamp_appearance(content, box, font_name, metrics)
    return stamp_ref


# --------------------------------------------------------------------------------------- R2: the signature

def _image(state: dict[int, PhysicalObject], reference: Any, colors: int, budget: Budget,
           size: tuple[int, int] | None) -> tuple[PhysicalObject, int, int]:
    code = "letter_appearance_unsupported"
    obj = _stream_object(state, reference, code)
    optional = {"DecodeParms"} | ({"SMask"} if colors == 3 else set())
    _keys(obj.value, {"Type", "Subtype", "Width", "Height", "ColorSpace", "BitsPerComponent", "Filter", "Length"},
          optional, code)
    width, height = obj.value["Width"], obj.value["Height"]
    if not (_is_name(obj.value["Type"], "XObject") and _is_name(obj.value["Subtype"], "Image")
            and _is_name(obj.value["ColorSpace"], "DeviceRGB" if colors == 3 else "DeviceGray")
            and obj.value["BitsPerComponent"] == 8 and _is_name(obj.value["Filter"], "FlateDecode")):
        raise ProofError(code)
    if type(width) is not int or type(height) is not int or not 0 < width <= MAX_IMAGE_SIDE \
            or not 0 < height <= MAX_IMAGE_SIDE or width * height > MAX_IMAGE_PIXELS \
            or (size is not None and (width, height) != size):
        raise ProofError(code)
    predictor = False
    if "DecodeParms" in obj.value:
        parms = _dictionary(state, obj.value["DecodeParms"], code)
        _keys(parms, {"Predictor", "Columns"}, {"Colors", "BitsPerComponent"}, code)
        if type(parms["Predictor"]) is not int or not 10 <= parms["Predictor"] <= 15 or parms["Columns"] != width \
                or parms.get("Colors", 1) != colors or parms.get("BitsPerComponent", 8) != 8:
            raise ProofError(code)
        predictor = True
    row = width * colors + (1 if predictor else 0)
    # The expected size is known before anything is inflated.
    if row * height > budget.left:
        raise ProofError("pdf_decoded_limit_exceeded")
    decoded = budget.decode(obj)
    if len(decoded) != row * height:
        raise ProofError(code)
    if predictor and any(decoded[index * row] > 4 for index in range(height)):
        raise ProofError(code)
    return obj, width, height


def _check_signature_revision(revisions: list[Revision], stamp_ref: Ref, budget: Budget) -> dict[str, Any]:
    before, revision = revisions[1], revisions[2]
    state = revision.state
    root = revision.trailer["Root"]
    page_ref = _page_reference(revisions[0])
    rewritten, new = _rewrites(revisions, 2)
    if rewritten - {root.num, page_ref.num}:
        raise ProofError("letter_base_modified")

    old_catalog = before.state[root.num].value
    catalog = _dictionary(state, root, "letter_base_modified")
    if "Perms" in catalog:
        raise ProofError("letter_signature_profile")
    if any(key not in catalog or _canonical(catalog[key]) != _canonical(old_catalog[key]) for key in old_catalog) \
            or set(catalog) - set(old_catalog) - {"AcroForm"}:
        raise ProofError("letter_base_modified")
    if "AcroForm" not in catalog:
        raise ProofError("pdf_unsigned")
    form = _dictionary(state, catalog["AcroForm"], "letter_signature_profile")
    _keys(form, {"Fields", "SigFlags"}, set(), "letter_signature_profile")
    fields = _array(state, form["Fields"], "letter_signature_profile")
    if not fields:
        raise ProofError("pdf_unsigned")
    if len(fields) != 1:
        raise ProofError("letter_multiple_signatures")
    if form["SigFlags"] != 3:
        raise ProofError("letter_signature_profile")
    widget_ref = fields[0]
    if not isinstance(widget_ref, Ref) or widget_ref.num not in new:
        raise ProofError("letter_widget_invalid")

    old_page = before.state[page_ref.num].value
    page = _dictionary(state, page_ref, "letter_base_modified")
    if set(page) != set(old_page) \
            or any(_canonical(page[key]) != _canonical(old_page[key]) for key in old_page if key != "Annots"):
        raise ProofError("letter_base_modified")
    annots = _array(state, page["Annots"], "letter_widget_invalid")
    if len(annots) > 2:
        raise ProofError("letter_annotation_forbidden")
    if not annots or annots[0] != stamp_ref:
        raise ProofError("letter_base_modified")
    if len(annots) != 2 or annots[1] != widget_ref:
        raise ProofError("letter_widget_invalid")
    stamp_obj = _dictionary(state, stamp_ref, "letter_stamp_profile")
    stamp_rect = _rect_in_reserved(_numbers(stamp_obj.get("Rect"), 4, "letter_stamp_profile"), "letter_stamp_overlap")
    return _check_signature_widget(state, root, page_ref, widget_ref, rect_expected=policy.WIDGET_RECT, new=new, budget=budget, other_rect=stamp_rect)


def _check_signature_revision_no_stamp(revisions: list[Revision], budget: Budget) -> dict[str, Any]:
    before, revision = revisions[0], revisions[1]
    state = revision.state
    root = revision.trailer["Root"]
    page_ref = _page_reference(revisions[0])
    rewritten, new = _rewrites(revisions, 1)
    if rewritten - {root.num, page_ref.num}:
        raise ProofError("letter_base_modified")

    old_catalog = before.state[root.num].value
    catalog = _dictionary(state, root, "letter_base_modified")
    if "Perms" in catalog:
        raise ProofError("letter_signature_profile")
    if any(key not in catalog or _canonical(catalog[key]) != _canonical(old_catalog[key]) for key in old_catalog) \
            or set(catalog) - set(old_catalog) - {"AcroForm"}:
        raise ProofError("letter_base_modified")
    if "AcroForm" not in catalog:
        raise ProofError("pdf_unsigned")
    form = _dictionary(state, catalog["AcroForm"], "letter_signature_profile")
    _keys(form, {"Fields", "SigFlags"}, set(), "letter_signature_profile")
    fields = _array(state, form["Fields"], "letter_signature_profile")
    if not fields:
        raise ProofError("pdf_unsigned")
    if len(fields) != 1:
        raise ProofError("letter_multiple_signatures")
    if form["SigFlags"] != 3:
        raise ProofError("letter_signature_profile")
    widget_ref = fields[0]
    if not isinstance(widget_ref, Ref) or widget_ref.num not in new:
        raise ProofError("letter_widget_invalid")

    old_page = before.state[page_ref.num].value
    page = _dictionary(state, page_ref, "letter_base_modified")
    if set(page) - set(old_page) - {"Annots"} or set(old_page) - set(page):
        raise ProofError("letter_base_modified")
    if any(_canonical(page[key]) != _canonical(old_page[key]) for key in old_page if key != "Annots"):
        raise ProofError("letter_base_modified")
    annots = _array(state, page.get("Annots"), "letter_widget_invalid") if "Annots" in page else None
    if annots is None or len(annots) != 1 or annots[0] != widget_ref:
        raise ProofError("letter_widget_invalid")
    return _check_signature_widget(state, root, page_ref, widget_ref, rect_expected=policy.WIDGET_RECT, new=new, budget=budget, other_rect=None)


def _check_signature_widget(state: dict[int, PhysicalObject], root: Ref, page_ref: Ref, widget_ref: Ref, *,
                            rect_expected: tuple[float, float, float, float], new: set[int], budget: Budget,
                            other_rect: list[float] | None = None) -> dict[str, Any]:

    widget = _dictionary(state, widget_ref, "letter_widget_invalid")
    if "V" not in widget:
        raise ProofError("pdf_unsigned")
    _keys(widget, {"FT", "Type", "Subtype", "F", "T", "V", "P", "Rect", "AP"}, set(), "letter_widget_invalid")
    if not (_is_name(widget["FT"], "Sig") and _is_name(widget["Type"], "Annot")
            and _is_name(widget["Subtype"], "Widget") and widget["F"] == 132 and widget["P"] == page_ref
            and isinstance(widget["T"], Text) and 0 < len(widget["T"].data) <= 64):
        raise ProofError("letter_widget_invalid")
    rect = _rect_in_reserved(_numbers(widget["Rect"], 4, "letter_widget_invalid"), "letter_stamp_overlap")
    if other_rect is not None and not _rects_separated(rect, other_rect, policy.ANNOTATION_GAP_PT):
        raise ProofError("letter_stamp_overlap")

    signature_ref = widget["V"]
    if not isinstance(signature_ref, Ref) or signature_ref.num not in new:
        raise ProofError("letter_widget_invalid")
    signature = _dictionary(state, signature_ref, "letter_signature_profile")
    _keys(signature, {"Type", "Filter", "SubFilter", "ByteRange", "Contents"}, {"M"}, "letter_signature_profile")
    if not (_is_name(signature["Type"], "Sig") and _is_name(signature["Filter"], "Adobe.PPKLite")
            and _is_name(signature["SubFilter"], "adbe.pkcs7.detached")):
        raise ProofError("letter_signature_profile")

    code = "letter_appearance_unsupported"
    normal = _dictionary(state, widget["AP"], code)
    _keys(normal, {"N"}, set(), code)
    appearance = _stream_object(state, normal["N"], code)
    _keys(appearance.value, {"Type", "Subtype", "BBox", "Resources", "Length"}, {"Filter", "FormType"}, code)
    if not (_is_name(appearance.value["Type"], "XObject") and _is_name(appearance.value["Subtype"], "Form")
            and appearance.value.get("FormType", 1) == 1):
        raise ProofError(code)
    box = _numbers(appearance.value["BBox"], 4, code)
    width, height = rect[2] - rect[0], rect[3] - rect[1]
    if not _rect_matches(box, (0.0, 0.0, width, height)):
        raise ProofError(code)
    resources = _dictionary(state, appearance.value["Resources"], code)
    _keys(resources, {"XObject"}, set(), code)
    images = _dictionary(state, resources["XObject"], code)
    if len(images) != 1:
        raise ProofError(code)
    (image_name, image_ref), = images.items()
    operations = content_operations(budget.decode(appearance), code)
    op_names = [operator for operator, _ in operations]
    matrix = None
    if op_names == ["q", "cm", "Do", "Q"] and not operations[0][1] and not operations[3][1] \
            and operations[2][1] == [Name(image_name)] and _is_name(operations[2][1][0], image_name):
        matrix = _numbers(operations[1][1], 6, code)
    elif op_names == ["re", "q", "q", "cm", "Do", "Q", "Q"] and not operations[1][1] and not operations[2][1] \
            and not operations[5][1] and not operations[6][1] and operations[4][1] == [Name(image_name)] \
            and _is_name(operations[4][1][0], image_name):
        re_box = _numbers(operations[0][1], 4, code)
        if not _rect_matches(tuple(re_box), (0.0, 0.0, width, height)):
            raise ProofError(code)
        matrix = _numbers(operations[3][1], 6, code)
    else:
        raise ProofError(code)
    if matrix[1] != 0 or matrix[2] != 0 or matrix[0] <= 0 or matrix[3] <= 0:
        raise ProofError(code)
    if matrix[4] < box[0] - 0.5 or matrix[5] < box[1] - 0.5 or matrix[4] + matrix[0] > box[2] + 0.5 \
            or matrix[5] + matrix[3] > box[3] + 0.5:
        raise ProofError("letter_appearance_bounds")
    # Accounting first: nothing may hang off the widget but its own appearance, signature and page.
    _require_closed(state, [widget_ref], new, {page_ref}, "letter_resource_invalid")
    image, image_width, image_height = _image(state, image_ref, 3, budget, None)
    if "SMask" in image.value:
        _image(state, image.value["SMask"], 1, budget, (image_width, image_height))
    return signature


def _check_byte_range(data: bytes, signature: dict[str, Any], revisions: list[Revision], *, sig_i: int, dss_i: int) -> dict[str, Any]:
    ranges = signature["ByteRange"]
    if not isinstance(ranges, list) or len(ranges) != 4 or any(type(v) is not int or v < 0 for v in ranges):
        raise ProofError("pdf_bad_byterange")
    zero, first, second, length = ranges
    if zero != 0 or not 0 < first < second or length <= 0 or second + length > len(data):
        raise ProofError("pdf_bad_byterange")
    contents = signature["Contents"]
    if not isinstance(contents, Text) or not contents.hexadecimal:
        raise ProofError("pdf_contents_bad_hex")
    if contents.start != first or contents.end != second:
        raise ProofError("pdf_contents_gap_mismatch")
    if not contents.raw or len(contents.raw) % 2 or len(contents.raw) > 2 * policy.MAX_CMS_BYTES \
            or not re.fullmatch(rb"[0-9A-Fa-f]+", contents.raw):
        raise ProofError("pdf_contents_bad_hex")
    covered = second + length
    signing = revisions[sig_i]
    if covered < signing.eof_marker_end:
        raise ProofError("letter_signed_revision_incomplete")
    if covered > signing.end:
        raise ProofError("pdf_bad_byterange")
    following = revisions[dss_i].objects[0].offset if revisions[dss_i].objects else len(data)
    if data[covered:following] not in (b"", b"\n", b"\r", b"\r\n"):
        raise ProofError("letter_unsigned_gap")
    raw = bytes.fromhex(contents.raw.decode("ascii"))
    # Letter profile: allow BER indefinite-length SEQUENCE (observed VIDA shape), but only for the
    # outer envelope and only when the full structure is well-nested with zero padding after it.
    allow_ber = raw.startswith(b"\x30\x80")
    cms_der = policy.slice_der_prefix_zero_padded(raw, allow_ber_indefinite=allow_ber)
    if not allow_ber:
        policy.require_canonical_der(cms_der, "pdf_contents_bad_der")
    return {
        "byte_range": list(ranges),
        "cms_der": cms_der,
        "signed_data": data[:first] + data[second:covered],
    }


# ------------------------------------------------------------------------------------------ R3: evidence

def _check_dss_revision(revisions: list[Revision], budget: Budget, *, index: int) -> dict[str, list[bytes]]:
    # DSS is always the final revision.
    before, revision = revisions[index - 1], revisions[index]
    state = revision.state
    root = revision.trailer["Root"]
    rewritten, new = _rewrites(revisions, index)
    if rewritten - {root.num}:
        raise ProofError("letter_postsign_modified")
    old_catalog = before.state[root.num].value
    catalog = _dictionary(state, root, "letter_dss_catalog_invalid")
    if any(key not in catalog or _canonical(catalog[key]) != _canonical(old_catalog[key]) for key in old_catalog):
        raise ProofError("letter_postsign_modified")
    added = set(catalog) - set(old_catalog)
    if "DSS" not in added:
        raise ProofError("letter_dss_missing")
    if added - {"DSS", "Version", "Extensions"}:
        raise ProofError("letter_dss_catalog_invalid")
    if "Version" in added and not _is_name(catalog["Version"], "1.7"):
        raise ProofError("letter_dss_catalog_invalid")
    if "Extensions" in added:
        extensions = _dictionary(state, catalog["Extensions"], "letter_dss_catalog_invalid")
        _keys(extensions, {"ADBE"}, set(), "letter_dss_catalog_invalid")
        adobe = _dictionary(state, extensions["ADBE"], "letter_dss_catalog_invalid")
        _keys(adobe, {"BaseVersion", "ExtensionLevel"}, set(), "letter_dss_catalog_invalid")
        if not _is_name(adobe["BaseVersion"], "1.7") or adobe["ExtensionLevel"] != 5:
            raise ProofError("letter_dss_catalog_invalid")

    code = "letter_dss_invalid"
    dss = _dictionary(state, catalog["DSS"], code)
    _keys(dss, set(), {"Type", "VRI", "Certs", "OCSPs", "CRLs"}, code)
    found: dict[str, list[Ref]] = {"certs": [], "crls": [], "ocsps": []}

    def collect(container: dict[str, Any], names: dict[str, str]) -> None:
        for key, kind in names.items():
            if key not in container:
                continue
            items = _array(state, container[key], code)
            if len(items) > 64 or len(found[kind]) + len(items) > 256:
                raise ProofError("letter_dss_limit")
            for item in items:
                _stream_object(state, item, code)
                found[kind].append(item)

    collect(dss, {"Certs": "certs", "CRLs": "crls", "OCSPs": "ocsps"})
    if "VRI" in dss:
        mapping = _dictionary(state, dss["VRI"], code)
        if len(mapping) > 32:
            raise ProofError("letter_dss_limit")
        for name, value in mapping.items():
            if not _VRI_NAME.fullmatch(name):
                raise ProofError(code)
            entry = _dictionary(state, value, code)
            _keys(entry, set(), {"Type", "Cert", "CRL", "OCSP", "TU"}, code)
            collect(entry, {"Cert": "certs", "CRL": "crls", "OCSP": "ocsps"})
    _require_closed(state, [catalog["DSS"]], new, set(), code)

    loaders = {
        "certs": x509.Certificate,
        "crls": asn1_crl.CertificateList,
        "ocsps": asn1_ocsp.OCSPResponse,
    }
    limits = {"certs": policy.MAX_CERT_OBJECTS, "crls": policy.MAX_CRLS, "ocsps": policy.MAX_OCSPS}
    result: dict[str, list[bytes]] = {}
    decoded: dict[int, bytes] = {}
    for kind, references in found.items():
        unique: dict[bytes, bytes] = {}
        for reference in references:
            if reference.num not in decoded:
                obj = state[reference.num]
                _keys(obj.value, {"Length"}, {"Filter"}, code)
                decoded[reference.num] = budget.decode(obj)
            der = decoded[reference.num]
            try:
                loaders[kind].load(der, strict=True).native  # noqa: B018 - full parse is the check
            except Exception as exc:
                raise ProofError("letter_dss_evidence_invalid") from exc
            unique[hashlib.sha256(der).digest()] = der
        if len(unique) > limits[kind]:
            raise ProofError("letter_dss_limit")
        result[kind] = list(unique.values())
    return result


# ------------------------------------------------------------------------------------------------- entry

def _plan_revisions(revisions: list[Revision]) -> tuple[bool, int, int]:
    """Classify update 1 from actual catalog/annotations. Returns (has_stamp, sig_i, dss_i)."""
    base, revision = revisions[0], revisions[1]
    state = revision.state
    root = base.trailer["Root"]
    old_catalog = base.state[root.num].value
    catalog = state.get(root.num).value if root.num in state else old_catalog
    old_page = base.state[_page_reference(base).num].value
    new_page = state.get(_page_reference(base).num).value if _page_reference(base).num in state else old_page

    has_acroform = isinstance(catalog, dict) and "AcroForm" in catalog and "AcroForm" not in (old_catalog if isinstance(old_catalog, dict) else {})
    annots = new_page.get("Annots") if isinstance(new_page, dict) else None
    stamp_like = False
    widget_like = False
    if isinstance(annots, list):
        for ref in annots:
            if isinstance(ref, Ref) and ref.num in state:
                obj = state[ref.num].value
                if isinstance(obj, dict):
                    if _is_name(obj.get("Subtype"), "Stamp"):
                        stamp_like = True
                    if _is_name(obj.get("Subtype"), "Widget") or _is_name(obj.get("FT"), "Sig"):
                        widget_like = True
    has_stamp = stamp_like and not has_acroform and not widget_like
    has_signature = has_acroform and not stamp_like
    if has_stamp:
        return True, 2, 3
    if has_signature:
        return False, 1, 2
    # Ambiguous mixture (stamp+acroform/widget, or neither recognizable) - refuse deterministically.
    raise ProofError("letter_revision_profile")


def inspect_signed_letter(signed: bytes, base_length: int, trust: policy.TrustBundle) -> dict[str, Any]:
    """Structure, permitted changes and exact signed bytes of an upload that already starts with the base."""
    revisions = parse_revisions(signed)
    if revisions[0].end != base_length:
        raise ProofError("letter_revision_profile")
    if len(revisions) == 1:
        raise ProofError("pdf_unsigned")
    resolve_xref(revisions)
    budget = Budget()
    has_stamp, sig_i, dss_i = _plan_revisions(revisions)
    for i, rev in enumerate(revisions):
        if rev.tolerated_page_duplicate and (not has_stamp or i != 1):
            raise ProofError("letter_xref_duplicate")

    # Bad hex in signature contents must be a typed contents error, not parser disagreement.
    if len(revisions) > sig_i:
        for obj in revisions[sig_i].objects:
            contents = obj.value.get("Contents") if isinstance(obj.value, dict) else None
            if isinstance(contents, Text) and contents.hexadecimal and not re.fullmatch(rb"[0-9A-Fa-f]*", contents.raw):
                raise ProofError("pdf_contents_bad_hex")
    require_strict_reader_agreement(signed, revisions)

    if has_stamp:
        stamp_ref = _check_stamp_revision(revisions, trust, budget)
        if len(revisions) <= sig_i:
            raise ProofError("pdf_unsigned")
        signature = _check_signature_revision(revisions, stamp_ref, budget)
    else:
        if len(revisions) <= sig_i:
            raise ProofError("pdf_unsigned")
        signature = _check_signature_revision_no_stamp(revisions, budget)

    if len(revisions) <= dss_i:
        raise ProofError("letter_dss_missing")
    if len(revisions) > dss_i + 1:
        raise ProofError("letter_unsigned_revision")
    result = _check_byte_range(signed, signature, revisions, sig_i=sig_i, dss_i=dss_i)
    result.update(_check_dss_revision(revisions, budget, index=dss_i))
    return result
