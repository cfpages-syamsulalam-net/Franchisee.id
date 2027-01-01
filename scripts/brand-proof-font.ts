// A small, valid TrueType font made from nothing, for the synthetic certificate. Glyph IDs and advance widths are the
// caller's, so the PDF's CID font, its /W widths and the font program agree. The shapes are blocks on a 5 by 7 grid:
// plainly not a real typeface, and readable when a page is rendered.
export type FontGlyph = { gid: number; char: string; width: number };

// Seven rows from the top, five columns each, written as one number from 0 to 31 per row. Lower case uses the capital's
// shape, shorter. A character without a shape is drawn as a hollow box.
const SHAPES: Record<string, number[]> = {
  A: [14, 17, 17, 31, 17, 17, 17], B: [30, 17, 17, 30, 17, 17, 30], C: [14, 17, 16, 16, 16, 17, 14], D: [30, 17, 17, 17, 17, 17, 30],
  E: [31, 16, 16, 30, 16, 16, 31], F: [31, 16, 16, 30, 16, 16, 16], G: [14, 17, 16, 23, 17, 17, 14], H: [17, 17, 17, 31, 17, 17, 17],
  I: [14, 4, 4, 4, 4, 4, 14], J: [7, 2, 2, 2, 2, 18, 12], K: [17, 18, 20, 24, 20, 18, 17], L: [16, 16, 16, 16, 16, 16, 31],
  M: [17, 27, 21, 21, 17, 17, 17], N: [17, 25, 21, 19, 17, 17, 17], O: [14, 17, 17, 17, 17, 17, 14], P: [30, 17, 17, 30, 16, 16, 16],
  Q: [14, 17, 17, 17, 21, 18, 13], R: [30, 17, 17, 30, 20, 18, 17], S: [15, 16, 16, 14, 1, 1, 30], T: [31, 4, 4, 4, 4, 4, 4],
  U: [17, 17, 17, 17, 17, 17, 14], V: [17, 17, 17, 17, 17, 10, 4], W: [17, 17, 17, 21, 21, 21, 10], X: [17, 17, 10, 4, 10, 17, 17],
  Y: [17, 17, 10, 4, 4, 4, 4], Z: [31, 1, 2, 4, 8, 16, 31],
  0: [14, 17, 19, 21, 25, 17, 14], 1: [4, 12, 4, 4, 4, 4, 14], 2: [14, 17, 1, 2, 4, 8, 31], 3: [30, 1, 1, 14, 1, 1, 30],
  4: [2, 6, 10, 18, 31, 2, 2], 5: [31, 16, 30, 1, 1, 17, 14], 6: [6, 8, 16, 30, 17, 17, 14], 7: [31, 1, 2, 4, 8, 8, 8],
  8: [14, 17, 17, 14, 17, 17, 14], 9: [14, 17, 17, 15, 1, 2, 12],
  ".": [0, 0, 0, 0, 0, 12, 12], ",": [0, 0, 0, 0, 12, 4, 8], ":": [0, 12, 12, 0, 12, 12, 0], "-": [0, 0, 0, 31, 0, 0, 0],
  "(": [2, 4, 8, 8, 8, 4, 2], ")": [8, 4, 2, 2, 2, 4, 8], "/": [0, 1, 2, 4, 8, 16, 0], "'": [4, 4, 8, 0, 0, 0, 0],
  "=": [0, 0, 31, 0, 31, 0, 0], "é": [2, 4, 14, 17, 31, 16, 14],
};
const BOX = [31, 17, 17, 17, 17, 17, 31];

const u16 = (...values: number[]) => values.flatMap((v) => [(v >> 8) & 0xff, v & 0xff]);
const u32 = (...values: number[]) => values.flatMap((v) => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
const pad4 = (bytes: number[]) => { while (bytes.length % 4) bytes.push(0); return bytes; };

export function tableChecksum(bytes: Uint8Array) {
  let sum = 0;
  for (let i = 0; i < bytes.length; i += 4) {
    sum = (sum + (((bytes[i] << 24) | ((bytes[i + 1] || 0) << 16) | ((bytes[i + 2] || 0) << 8) | (bytes[i + 3] || 0)) >>> 0)) >>> 0;
  }
  return sum;
}

// One rectangle contour for every lit cell, clockwise as TrueType draws an outer contour.
function outline(char: string, width: number): { bytes: number[]; points: number; contours: number } {
  if (char === " ") return { bytes: [], points: 0, contours: 0 };
  const lower = char !== char.toUpperCase() && !SHAPES[char];
  const shape = SHAPES[char] || SHAPES[char.toUpperCase()] || BOX;
  const cellX = Math.max(1, Math.floor((width * 0.8) / 5));
  const cellY = lower ? 75 : 100;
  const left = Math.floor(width * 0.1);
  const points: [number, number][] = [];
  shape.forEach((row, r) => {
    for (let c = 0; c < 5; c += 1) {
      if (!(row & (16 >> c))) continue;
      const x = left + c * cellX, y = (6 - r) * cellY;
      points.push([x, y], [x, y + cellY], [x + cellX, y + cellY], [x + cellX, y]);
    }
  });
  const contours = points.length / 4;
  const xs = points.map((p) => p[0]), ys = points.map((p) => p[1]);
  const deltas = (values: number[]) => values.flatMap((v, i) => u16(v - (i ? values[i - 1] : 0)));
  const bytes = [
    ...u16(contours, Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)),
    ...Array.from({ length: contours }, (_, i) => u16(4 * i + 3)).flat(),
    ...u16(0), // no hinting instructions
    ...points.map(() => 1), // on the curve, both coordinates as two bytes
    ...deltas(xs), ...deltas(ys),
  ];
  return { bytes: pad4(bytes), points: points.length, contours };
}

// The tables a PDF reader needs (glyf, head, hhea, hmtx, loca, maxp) and those a system font loader also wants.
// `padTo` adds a private table of repeating bytes until the file is at least that long.
export function buildSyntheticTrueType(glyphs: FontGlyph[], options: { defaultWidth?: number; padTo?: number } = {}): Uint8Array {
  const defaultWidth = options.defaultWidth ?? 1000;
  const byGid = new Map(glyphs.map((g) => [g.gid, g]));
  const count = Math.max(0, ...byGid.keys()) + 1;
  const glyf: number[] = [], loca: number[] = [], hmtx: number[] = [];
  let maxPoints = 0, maxContours = 0;
  for (let gid = 0; gid < count; gid += 1) {
    const glyph = byGid.get(gid);
    const width = glyph?.width ?? defaultWidth;
    const shape = gid === 0 ? outline("\u0000", width) : glyph ? outline(glyph.char, width) : outline(" ", width);
    loca.push(...u32(glyf.length));
    hmtx.push(...u16(width, shape.contours ? Math.floor(width * 0.1) : 0));
    glyf.push(...shape.bytes);
    maxPoints = Math.max(maxPoints, shape.points);
    maxContours = Math.max(maxContours, shape.contours);
  }
  loca.push(...u32(glyf.length));
  const widest = Math.max(defaultWidth, ...glyphs.map((g) => g.width));

  // cmap: Windows Unicode, format 4, one segment for each character and the closing one.
  const mapped = glyphs.filter((g) => g.gid).sort((a, b) => a.char.charCodeAt(0) - b.char.charCodeAt(0));
  const codes = mapped.map((g) => g.char.charCodeAt(0));
  const segments = mapped.length + 1;
  const power = 2 ** Math.floor(Math.log2(segments));
  const format4 = [
    ...u16(4, 16 + 8 * segments, 0, segments * 2, power * 2, Math.log2(power), (segments - power) * 2),
    ...u16(...codes, 0xffff), ...u16(0),
    ...u16(...codes, 0xffff),
    ...u16(...mapped.map((g) => (g.gid - g.char.charCodeAt(0)) & 0xffff), 1),
    ...u16(...Array<number>(segments).fill(0)),
  ];
  const cmap = [...u16(0, 1, 3, 1), ...u32(12), ...format4];

  const names: [number, string][] = [[1, "Synthetic Blocks"], [2, "Regular"], [3, "Synthetic Blocks 1"], [4, "Synthetic Blocks"], [5, "Version 1.0"], [6, "SyntheticBlocks"]];
  const utf16 = (text: string) => [...text].flatMap((c) => u16(c.charCodeAt(0)));
  let at = 0;
  const name = [
    ...u16(0, names.length, 6 + 12 * names.length),
    ...names.flatMap(([id, text]) => { const record = u16(3, 1, 0x409, id, text.length * 2, at); at += text.length * 2; return record; }),
    ...names.flatMap(([, text]) => utf16(text)),
  ];

  const tables: Record<string, number[]> = {
    "OS/2": [
      ...u16(3, 500, 400, 5, 0, 650, 700, 0, 140, 650, 700, 0, 480, 50, 250, 0), ...Array<number>(10).fill(0),
      ...u32(3, 0, 0, 0), ...[..."SYNT"].map((c) => c.charCodeAt(0)), ...u16(0x40, 32, 0xffff, 800, -200 & 0xffff, 0, 800, 200),
      ...u32(1, 0), ...u16(500, 700, 0, 32, 1),
    ],
    cmap,
    glyf,
    head: [
      ...u32(0x00010000, 0x00010000, 0, 0x5f0f3cf5), ...u16(0x000b, 1000), ...u32(0, 0, 0, 0), ...u16(0, -200 & 0xffff, widest, 800),
      ...u16(0, 8, 2, 1, 0),
    ],
    hhea: [...u32(0x00010000), ...u16(800, -200 & 0xffff, 0, widest, 0, 0, widest, 1, 0, 0, 0, 0, 0, 0, 0, count)],
    hmtx,
    loca,
    maxp: [...u32(0x00010000), ...u16(count, maxPoints, maxContours, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0)],
    name,
    post: [...u32(0x00030000, 0), ...u16(-100 & 0xffff, 50), ...u32(0, 0, 0, 0, 0)],
  };
  const assemble = () => {
    const tags = Object.keys(tables).sort();
    const top = 2 ** Math.floor(Math.log2(tags.length));
    const header = [...u32(0x00010000), ...u16(tags.length, top * 16, Math.log2(top), tags.length * 16 - top * 16)];
    let offset = header.length + 16 * tags.length;
    const directory: number[] = [], body: number[] = [], offsets: Record<string, number> = {};
    for (const tag of tags) {
      const data = tables[tag];
      directory.push(...[...tag].map((c) => c.charCodeAt(0)), ...u32(tableChecksum(Uint8Array.from(data)), offset, data.length));
      offsets[tag] = offset;
      const padded = pad4([...data]);
      for (const byte of padded) body.push(byte);
      offset += padded.length;
    }
    const font = new Uint8Array(header.length + directory.length + body.length);
    font.set(header);
    font.set(directory, header.length);
    font.set(body, header.length + directory.length);
    return { font, offsets };
  };
  let built = assemble();
  if (options.padTo && built.font.length < options.padTo) {
    tables.zpad = Array.from({ length: options.padTo - built.font.length }, (_, i) => i % 251);
    built = assemble();
  }
  // The whole file's checksum is folded into head, computed with that field still zero.
  const adjustment = (0xb1b0afba - tableChecksum(built.font)) >>> 0;
  built.font.set(u32(adjustment), built.offsets.head + 8);
  return built.font;
}
