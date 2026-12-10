import { deflateSync, inflateSync } from "node:zlib";

export interface PngInspection {
  width: number;
  height: number;
  colorType: number;
  meanRgb: [number, number, number];
  maxChannel: number;
}

export interface DecodedPng {
  width: number;
  height: number;
  colorType: number;
  rgb: Buffer;
}

export function decodePng(buffer: Buffer): DecodedPng {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(signature)) {
    throw new Error("PNG signature mismatch.");
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat: Buffer[] = [];
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buffer.length) throw new Error("PNG chunk truncated.");
    const data = buffer.subarray(dataStart, dataEnd);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8] ?? 0;
      colorType = data[9] ?? 0;
      interlace = data[12] ?? 0;
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }
  if (width < 1 || height < 1) throw new Error("PNG has no image dimensions.");
  const MAX_PNG_DIM = 8192;
  const MAX_PNG_PIXELS = 16_777_216;
  if (width > MAX_PNG_DIM || height > MAX_PNG_DIM || width * height > MAX_PNG_PIXELS) {
    throw new Error(`PNG dimensions ${width}x${height} exceed decoder safety bounds.`);
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`Unsupported PNG format bitDepth=${bitDepth} colorType=${colorType}.`);
  }
  if (interlace !== 0) throw new Error("Interlaced PNG is not accepted.");
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const inflated = inflateSync(Buffer.concat(idat), { maxOutputLength: expected });
  if (inflated.length < expected) throw new Error("PNG image data is short.");
  const rgb = Buffer.alloc(width * height * 3);
  let src = 0;
  let previous: Buffer | undefined;
  for (let y = 0; y < height; y += 1) {
    const filter = inflated[src] ?? 0;
    src += 1;
    const raw = Buffer.from(inflated.subarray(src, src + stride));
    src += stride;
    const row = unfilter(filter, raw, previous, bpp);
    previous = row;
    for (let x = 0; x < width; x += 1) {
      const from = x * bpp;
      const to = (y * width + x) * 3;
      rgb[to] = row[from] ?? 0;
      rgb[to + 1] = row[from + 1] ?? 0;
      rgb[to + 2] = row[from + 2] ?? 0;
    }
  }
  return { width, height, colorType, rgb };
}

export function inspectPng(buffer: Buffer): PngInspection {
  const decoded = decodePng(buffer);
  let red = 0;
  let green = 0;
  let blue = 0;
  let maxChannel = 0;
  const pixels = decoded.width * decoded.height;
  for (let i = 0; i < pixels; i += 1) {
    const o = i * 3;
    const r = decoded.rgb[o] ?? 0;
    const g = decoded.rgb[o + 1] ?? 0;
    const b = decoded.rgb[o + 2] ?? 0;
    red += r;
    green += g;
    blue += b;
    if (r > maxChannel) maxChannel = r;
    if (g > maxChannel) maxChannel = g;
    if (b > maxChannel) maxChannel = b;
  }
  return {
    width: decoded.width,
    height: decoded.height,
    colorType: decoded.colorType,
    meanRgb: pixels > 0 ? [red / pixels, green / pixels, blue / pixels] : [0, 0, 0],
    maxChannel,
  };
}

export interface PngDiffReport {
  same_dimensions: boolean;
  left_dimensions: { width: number; height: number };
  right_dimensions: { width: number; height: number };
  differing_pixel_fraction: number;
  mean_channel_delta: number | null;
  max_channel_delta: number | null;
  channel_threshold: number;
}

/** Compare two PNG buffers pixel-by-pixel across RGB channels. */
export function comparePngs(left: Buffer, right: Buffer, channelSumThreshold = 24): PngDiffReport {
  const a = decodePng(left);
  const b = decodePng(right);
  const leftDimensions = { width: a.width, height: a.height };
  const rightDimensions = { width: b.width, height: b.height };
  if (a.width !== b.width || a.height !== b.height) {
    return {
      same_dimensions: false,
      left_dimensions: leftDimensions,
      right_dimensions: rightDimensions,
      differing_pixel_fraction: 1,
      mean_channel_delta: null,
      max_channel_delta: null,
      channel_threshold: channelSumThreshold,
    };
  }
  const pixels = a.width * a.height;
  if (pixels === 0) {
    return {
      same_dimensions: true,
      left_dimensions: leftDimensions,
      right_dimensions: rightDimensions,
      differing_pixel_fraction: 1,
      mean_channel_delta: 0,
      max_channel_delta: 0,
      channel_threshold: channelSumThreshold,
    };
  }
  let differ = 0;
  let totalDelta = 0;
  let maxChannelDelta = 0;
  for (let i = 0; i < pixels; i += 1) {
    const o = i * 3;
    const dr = Math.abs((a.rgb[o] ?? 0) - (b.rgb[o] ?? 0));
    const dg = Math.abs((a.rgb[o + 1] ?? 0) - (b.rgb[o + 1] ?? 0));
    const db = Math.abs((a.rgb[o + 2] ?? 0) - (b.rgb[o + 2] ?? 0));
    const sum = dr + dg + db;
    if (sum > channelSumThreshold) differ += 1;
    totalDelta += sum;
    if (dr > maxChannelDelta) maxChannelDelta = dr;
    if (dg > maxChannelDelta) maxChannelDelta = dg;
    if (db > maxChannelDelta) maxChannelDelta = db;
  }
  return {
    same_dimensions: true,
    left_dimensions: leftDimensions,
    right_dimensions: rightDimensions,
    differing_pixel_fraction: differ / pixels,
    mean_channel_delta: totalDelta / (pixels * 3),
    max_channel_delta: maxChannelDelta,
    channel_threshold: channelSumThreshold,
  };
}

/** Fraction of pixels whose channel deltas sum above the threshold. Mismatched sizes count as fully different. */
export function differingPixelFraction(left: Buffer, right: Buffer, channelSumThreshold = 24): number {
  return comparePngs(left, right, channelSumThreshold).differing_pixel_fraction;
}

function unfilter(filter: number, raw: Buffer, prev: Buffer | undefined, bpp: number): Buffer {
  const out = Buffer.alloc(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    const left = i >= bpp ? (out[i - bpp] ?? 0) : 0;
    const up = prev ? (prev[i] ?? 0) : 0;
    const upLeft = prev && i >= bpp ? (prev[i - bpp] ?? 0) : 0;
    const value = raw[i] ?? 0;
    let decoded = value;
    if (filter === 1) decoded = value + left;
    else if (filter === 2) decoded = value + up;
    else if (filter === 3) decoded = value + Math.floor((left + up) / 2);
    else if (filter === 4) decoded = value + paeth(left, up, upLeft);
    else if (filter !== 0) throw new Error(`Unsupported PNG filter ${filter}.`);
    out[i] = decoded & 0xff;
  }
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function isNonblank(image: PngInspection, minimumMean = 15): boolean {
  const [r, g, b] = image.meanRgb;
  return (r + g + b) / 3 > minimumMean;
}

export function isBlack(image: PngInspection, maxMean = 0.5): boolean {
  const [r, g, b] = image.meanRgb;
  return r <= maxMean && g <= maxMean && b <= maxMean;
}

export function maxChannelValue(buffer: Buffer): number {
  const decoded = decodePng(buffer);
  let maxVal = 0;
  for (let i = 0; i < decoded.rgb.length; i += 1) {
    const v = decoded.rgb[i] ?? 0;
    if (v > maxVal) maxVal = v;
  }
  return maxVal;
}

/** Tiny encoder used to test the decoder. Not used for Godot captures. */
export function encodeSolidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const { crc32 } = pngCrc();
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y += 1) {
    const row = y * (1 + width * 3);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const i = row + 1 + x * 3;
      raw[i] = rgb[0];
      raw[i + 1] = rgb[1];
      raw[i + 2] = rgb[2];
    }
  }
  const compressed = deflateSync(raw);
  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr, crc32),
    chunk("IDAT", compressed, crc32),
    chunk("IEND", Buffer.alloc(0), crc32),
  ]);
}

function chunk(type: string, data: Buffer, crc32: (buf: Buffer) => number): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  out.writeUInt32BE(crc >>> 0, 8 + data.length);
  return out;
}

function pngCrc(): { crc32: (buf: Buffer) => number } {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return {
    crc32(buf: Buffer): number {
      let c = 0xffffffff;
      for (const byte of buf) c = table[(c ^ byte) & 0xff]! ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    },
  };
}
