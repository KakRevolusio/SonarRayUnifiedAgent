'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { execFileSync } = require('child_process');
const { buildLabelHeader, buildRfidWriteZpl, mmToDots } = require('./zpl');

/**
 * Decodes PDF input from DSTP2x WebPrtServer `web_LoadPdf` parameters:
 *   pdfFileSrcType: "0" = local file path, "1" = HTTP/HTTPS URL, "2" = base64 / data URI
 */
function fetchUrlBuffer(urlStr, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(urlStr);
    } catch (err) {
      return reject(new Error(`Invalid PDF URL: ${urlStr}`));
    }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.get(u, { timeout: timeoutMs }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return resolve(fetchUrlBuffer(new URL(res.headers.location, u).toString(), timeoutMs));
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        return reject(new Error(`PDF download failed: HTTP ${res.statusCode}`));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('timeout', () => req.destroy(new Error('PDF download timeout')));
    req.on('error', reject);
  });
}

async function resolvePdfBuffer(srcType, src) {
  const type = String(srcType ?? '2').trim();
  const input = String(src || '').trim();
  if (!input) throw new Error('pdfFileSrc is empty');

  if (type === '2' || input.startsWith('data:application/pdf') || input.startsWith('JVBERi0')) {
    const clean = input.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
    const buf = Buffer.from(clean, 'base64');
    if (buf.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new Error('Decoded base64 payload is not a valid PDF');
    }
    return buf;
  }
  if (type === '1' || /^https?:\/\//i.test(input)) {
    const buf = await fetchUrlBuffer(input);
    if (buf.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new Error('Downloaded file is not a valid PDF');
    }
    return buf;
  }
  if (!fs.existsSync(input)) {
    throw new Error(`PDF file not found: ${input}`);
  }
  return fs.readFileSync(input);
}

/**
 * Lightweight pure-JS PDF metadata parser (fallback when pdfinfo is absent).
 */
function inspectPdfMetadata(pdfBuf) {
  const text = pdfBuf.toString('latin1');
  const pageMatches = text.match(/\/Type\s*\/Page(?![sA-Za-z])/g);
  const pageCount = pageMatches ? pageMatches.length : 1;

  let widthMm = null;
  let heightMm = null;
  const mb = text.match(/\/MediaBox\s*\[\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s*\]/);
  if (mb) {
    const wPt = Math.abs(parseFloat(mb[3]) - parseFloat(mb[1]));
    const hPt = Math.abs(parseFloat(mb[4]) - parseFloat(mb[2]));
    if (wPt > 1 && hPt > 1) {
      widthMm = (wPt / 72) * 25.4;
      heightMm = (hPt / 72) * 25.4;
    }
  }
  return { pageCount: Math.max(1, pageCount), widthMm, heightMm };
}

/**
 * Parses an uncompressed Windows/macOS BMP (24-bit BGR or 32-bit BGRA/BI_BITFIELDS)
 * and composites alpha onto pure WHITE so transparent PDFs print crisp black-on-white.
 */
function parseBmpToGrayscale(bmpBuf) {
  if (bmpBuf.subarray(0, 2).toString('ascii') !== 'BM') {
    throw new Error('Not a BMP file');
  }
  const pixelOffset = bmpBuf.readUInt32LE(10);
  const dibSize = bmpBuf.readUInt32LE(14);
  const width = bmpBuf.readInt32LE(18);
  const rawHeight = bmpBuf.readInt32LE(22);
  const bpp = bmpBuf.readUInt16LE(28);
  const compression = bmpBuf.readUInt32LE(30);

  if (width <= 0 || rawHeight === 0 || (bpp !== 24 && bpp !== 32)) {
    throw new Error(`Unsupported BMP format: ${width}x${rawHeight} ${bpp}bpp comp=${compression}`);
  }
  const height = Math.abs(rawHeight);
  const topDown = rawHeight < 0;
  const bytesPerPixel = bpp / 8;
  const rowStride = Math.floor((bpp * width + 31) / 32) * 4;

  // Channel shift detection for 32-bit BI_BITFIELDS (e.g. macOS sips uses 0x00FF0000 R, 0x0000FF00 G, 0x000000FF B, 0xFF000000 A)
  let rShift = 16;
  let gShift = 8;
  let bShift = 0;
  let aShift = 24;
  let hasAlpha = bpp === 32;
  if (bpp === 32 && compression === 3 && dibSize >= 56) {
    const rMask = bmpBuf.readUInt32LE(54);
    const gMask = bmpBuf.readUInt32LE(58);
    const bMask = bmpBuf.readUInt32LE(62);
    const aMask = dibSize >= 70 ? bmpBuf.readUInt32LE(66) : 0;
    const shiftOf = (mask) => {
      if (!mask) return 0;
      let s = 0;
      while (((mask >>> s) & 1) === 0 && s < 32) s++;
      return s;
    };
    if (rMask) rShift = shiftOf(rMask);
    if (gMask) gShift = shiftOf(gMask);
    if (bMask) bShift = shiftOf(bMask);
    if (aMask) {
      aShift = shiftOf(aMask);
      hasAlpha = true;
    } else {
      hasAlpha = false;
    }
  }

  const gray = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const srcRow = topDown ? y : (height - 1 - y);
    const rowStart = pixelOffset + srcRow * rowStride;
    for (let x = 0; x < width; x++) {
      const p = rowStart + x * bytesPerPixel;
      let r; let g; let b; let a = 255;
      if (bpp === 24) {
        b = bmpBuf[p];
        g = bmpBuf[p + 1];
        r = bmpBuf[p + 2];
      } else {
        const px = bmpBuf.readUInt32LE(p);
        r = (px >>> rShift) & 0xff;
        g = (px >>> gShift) & 0xff;
        b = (px >>> bShift) & 0xff;
        a = hasAlpha ? ((px >>> aShift) & 0xff) : 255;
      }
      const alpha = a / 255;
      // Composite over pure white background
      const cr = r * alpha + 255 * (1 - alpha);
      const cg = g * alpha + 255 * (1 - alpha);
      const cb = b * alpha + 255 * (1 - alpha);
      gray[y * width + x] = Math.round(0.299 * cr + 0.587 * cg + 0.114 * cb);
    }
  }
  return { width, height, gray };
}

/**
 * Parses binary PGM (P5) or PBM (P4) generated by Poppler `pdftoppm -gray` / `-mono`.
 */
function parsePnmToGrayscale(buf) {
  let pos = 0;
  const nextToken = () => {
    while (pos < buf.length) {
      const c = buf[pos];
      if (c === 35) { // '#'
        while (pos < buf.length && buf[pos] !== 10) pos++;
      } else if (c <= 32) {
        pos++;
      } else {
        break;
      }
    }
    const start = pos;
    while (pos < buf.length && buf[pos] > 32 && buf[pos] !== 35) pos++;
    return buf.subarray(start, pos).toString('ascii');
  };
  const magic = nextToken();
  const width = parseInt(nextToken(), 10);
  const height = parseInt(nextToken(), 10);
  if (magic === 'P5') {
    const maxVal = parseInt(nextToken(), 10) || 255;
    if (pos < buf.length && buf[pos] <= 32) pos++;
    const gray = new Uint8Array(width * height);
    for (let i = 0; i < width * height; i++) {
      const v = buf[pos + i] ?? 255;
      gray[i] = maxVal === 255 ? v : Math.round((v / maxVal) * 255);
    }
    return { width, height, gray };
  }
  if (magic === 'P4') {
    if (pos < buf.length && buf[pos] <= 32) pos++;
    const rowBytes = Math.ceil(width / 8);
    const gray = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const byte = buf[pos + y * rowBytes + (x >> 3)] || 0;
        const bit = (byte >> (7 - (x & 7))) & 1; // PBM: 1 = black, 0 = white
        gray[y * width + x] = bit ? 0 : 255;
      }
    }
    return { width, height, gray };
  }
  throw new Error(`Unsupported PNM format: ${magic}`);
}

function rotateGrayscale(img, angle) {
  const deg = (((Number(angle) || 0) % 360) + 360) % 360;
  if (deg === 0) return img;
  const { width: w, height: h, gray } = img;
  if (deg === 180) {
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        out[(h - 1 - y) * w + (w - 1 - x)] = gray[y * w + x];
      }
    }
    return { width: w, height: h, gray: out };
  }
  if (deg === 90) {
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        out[x * h + (h - 1 - y)] = gray[y * w + x];
      }
    }
    return { width: h, height: w, gray: out };
  }
  if (deg === 270) {
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        out[(w - 1 - x) * h + y] = gray[y * w + x];
      }
    }
    return { width: h, height: w, gray: out };
  }
  return img;
}

/**
 * Converts grayscale pixel buffer into ZPL `^GFA` uncompressed ASCII hex graphic field.
 */
function grayscaleToZplGfa(img, { threshold = 165 } = {}) {
  const { width, height, gray } = img;
  const bytesPerRow = Math.ceil(width / 8);
  const totalBytes = bytesPerRow * height;
  const hexChars = '0123456789ABCDEF';
  const out = [];

  for (let y = 0; y < height; y++) {
    for (let bx = 0; bx < bytesPerRow; bx++) {
      let byte = 0;
      for (let bit = 0; bit < 8; bit++) {
        const x = bx * 8 + bit;
        if (x < width) {
          const lum = gray[y * width + x];
          if (lum < threshold) {
            byte |= 1 << (7 - bit);
          }
        }
      }
      out.push(hexChars[(byte >> 4) & 0xf], hexChars[byte & 0xf]);
    }
    out.push('\n');
  }

  return {
    width,
    height,
    bytesPerRow,
    totalBytes,
    field: `^FO0,0^GFA,${totalBytes},${totalBytes},${bytesPerRow},\n${out.join('')}^FS`,
  };
}

/**
 * Multi-scenario PDF page rasterizer:
 *   1. macOS `sips` -> BMP (zero dependencies, built into macOS)
 *   2. Poppler `pdftoppm` -> PGM/PBM (Linux / macOS Homebrew / Windows)
 *   3. Ghostscript `gs` -> BMP16m (fallback)
 */
function rasterizePdfPageToGrayscale(pdfPath, pageNo = 1, { widthDots = 519, heightDots = 360, dpi = 203 } = {}) {
  const tmpBase = path.join(os.tmpdir(), `sonaray-pdf-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const errors = [];

  // Scenario A: macOS built-in sips (PDF -> BMP)
  if (process.platform === 'darwin') {
    const bmpPath = `${tmpBase}.bmp`;
    try {
      execFileSync('sips', [
        '-s', 'format', 'bmp',
        '-z', String(heightDots), String(widthDots),
        pdfPath,
        '--out', bmpPath,
      ], { timeout: 15000, stdio: ['ignore', 'ignore', 'pipe'] });
      const bmp = fs.readFileSync(bmpPath);
      return { engine: 'macos-sips', ...parseBmpToGrayscale(bmp) };
    } catch (err) {
      errors.push(`sips: ${err.message}`);
    } finally {
      try { fs.unlinkSync(bmpPath); } catch (_err) { /* ignore */ }
    }
  }

  // Scenario B: Poppler pdftoppm -> PGM (gray)
  try {
    execFileSync('pdftoppm', [
      '-gray',
      '-r', String(dpi),
      '-f', String(pageNo),
      '-l', String(pageNo),
      '-singlefile',
      pdfPath,
      tmpBase,
    ], { timeout: 15000, stdio: ['ignore', 'ignore', 'pipe'] });
    const pgmPath = `${tmpBase}.pgm`;
    if (fs.existsSync(pgmPath)) {
      const pnm = fs.readFileSync(pgmPath);
      try { fs.unlinkSync(pgmPath); } catch (_err) { /* ignore */ }
      return { engine: 'pdftoppm', ...parsePnmToGrayscale(pnm) };
    }
  } catch (err) {
    errors.push(`pdftoppm: ${err.message}`);
  }

  // Scenario C: Ghostscript -> BMP16m
  const gsBin = process.platform === 'win32' ? 'gswin64c.exe' : 'gs';
  const gsBmp = `${tmpBase}-gs.bmp`;
  try {
    execFileSync(gsBin, [
      '-dSAFER', '-dBATCH', '-dNOPAUSE',
      '-sDEVICE=bmp16m',
      `-r${dpi}`,
      `-dFirstPage=${pageNo}`,
      `-dLastPage=${pageNo}`,
      `-sOutputFile=${gsBmp}`,
      pdfPath,
    ], { timeout: 20000, stdio: ['ignore', 'ignore', 'pipe'] });
    const bmp = fs.readFileSync(gsBmp);
    return { engine: 'ghostscript', ...parseBmpToGrayscale(bmp) };
  } catch (err) {
    errors.push(`gs: ${err.message}`);
  } finally {
    try { fs.unlinkSync(gsBmp); } catch (_err) { /* ignore */ }
  }

  throw new Error(`No PDF rasterizer succeeded (${errors.join(' | ')})`);
}

/**
 * Renders a loaded PDF page into a complete ZPL label command (with optional RFID write).
 */
function renderPdfPageToZpl(pdfPath, labelCfg, options = {}) {
  const dpi = Number(labelCfg.dpi) || 203;
  const widthMm = Number(options.widthMm || labelCfg.widthMm || 65);
  const heightMm = Number(options.heightMm || labelCfg.heightMm || 45);
  const widthDots = mmToDots(widthMm, dpi);
  const heightDots = mmToDots(heightMm, dpi);
  const pageNo = Math.max(1, Number(options.pageNo || 1));

  let img = rasterizePdfPageToGrayscale(pdfPath, pageNo, { widthDots, heightDots, dpi });
  const engine = img.engine;
  if (options.rotateAngle) {
    img = rotateGrayscale(img, options.rotateAngle);
  }
  const threshold = Number(options.threshold || 165);
  const gfa = grayscaleToZplGfa(img, { threshold });

  const header = buildLabelHeader({
    ...labelCfg,
    widthMm,
    heightMm,
    dpi,
  });

  const extra = [];
  if (options.rfid && (options.rfid.data || options.rfid.epc)) {
    const rfidLines = buildRfidWriteZpl(options.rfid);
    extra.push(...rfidLines);
  }

  const copies = Math.max(1, Number(options.copies || 1));
  const zpl = `${header}\n${gfa.field}\n${extra.join('\n')}${extra.length ? '\n' : ''}^PQ${copies}\n^XZ\n`;
  return {
    zpl,
    engine,
    widthDots: gfa.width,
    heightDots: gfa.height,
    totalBytes: gfa.totalBytes,
  };
}

module.exports = {
  resolvePdfBuffer,
  inspectPdfMetadata,
  parseBmpToGrayscale,
  parsePnmToGrayscale,
  rotateGrayscale,
  grayscaleToZplGfa,
  rasterizePdfPageToGrayscale,
  renderPdfPageToZpl,
};
