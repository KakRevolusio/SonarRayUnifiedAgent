'use strict';

/**
 * Converts label dimensions (default: 65.00 x 45.00 mm, Portrait, 0.00 mm margins @ 203 DPI)
 * into ZPL dots and builds standards-compliant ZPL + RFID commands for SONARAY SL-3240RZ.
 */

function mmToDots(mm, dpi = 203) {
  return Math.max(0, Math.round((Number(mm) * Number(dpi)) / 25.4));
}

function resolveLabelGeometry(labelCfg = {}) {
  const dpi = Number(labelCfg.dpi) || 203;
  const widthMm = Number(labelCfg.widthMm ?? 65);
  const heightMm = Number(labelCfg.heightMm ?? 45);
  const marginTopMm = Number(labelCfg.marginTopMm ?? 0);
  const marginRightMm = Number(labelCfg.marginRightMm ?? 0);
  const marginBottomMm = Number(labelCfg.marginBottomMm ?? 0);
  const marginLeftMm = Number(labelCfg.marginLeftMm ?? 0);
  const orientation = String(labelCfg.orientation || 'portrait').toLowerCase();
  const isLandscape = orientation.startsWith('land');

  const pw = mmToDots(widthMm, dpi);
  const ll = mmToDots(heightMm, dpi);
  const lhX = mmToDots(marginLeftMm, dpi);
  const lhY = mmToDots(marginTopMm, dpi);

  return {
    unit: 'mm',
    dpi,
    orientation: isLandscape ? 'landscape' : 'portrait',
    widthMm,
    heightMm,
    marginTopMm,
    marginRightMm,
    marginBottomMm,
    marginLeftMm,
    widthDots: pw,
    heightDots: ll,
    originXDots: lhX,
    originYDots: lhY,
    darkness: Number(labelCfg.darkness ?? 18),
    speed: Number(labelCfg.speed ?? 4),
    zplOrientation: isLandscape ? 'R' : 'N',
  };
}

function escapeZplText(str) {
  return String(str ?? '')
    .replace(/\^/g, ' ')
    .replace(/~/g, ' ')
    .replace(/[\r\n]+/g, ' ');
}

function buildLabelHeader(labelCfg) {
  const g = resolveLabelGeometry(labelCfg);
  const lines = [
    '^XA',
    '^CI28',
    `^PW${g.widthDots}`,
    `^LL${g.heightDots}`,
    `^LH${g.originXDots},${g.originYDots}`,
    '^LT0',
    '^LS0',
    `^FW${g.zplOrientation}`,
    `~SD${String(Math.min(30, Math.max(0, g.darkness))).padStart(2, '0')}`,
    `^PR${Math.min(12, Math.max(2, g.speed))}`,
  ];
  return lines.join('\n');
}

function buildTestLabelZpl(labelCfg, extra = {}) {
  const g = resolveLabelGeometry(labelCfg);
  const header = buildLabelHeader(labelCfg);
  const title = escapeZplText(extra.title || 'SONARAY SL-3240RZ TEST');
  const subtitle = escapeZplText(`${g.widthMm.toFixed(2)}x${g.heightMm.toFixed(2)}mm ${g.orientation.toUpperCase()} ${g.dpi}DPI`);
  const ts = escapeZplText(new Date().toISOString().replace('T', ' ').slice(0, 19));
  const rfidEpc = extra.epc ? String(extra.epc).replace(/[^0-9A-Fa-f]/g, '').toUpperCase() : '';
  const body = [
    `^FO16,16^GB${Math.max(40, g.widthDots - 32)},${Math.max(40, g.heightDots - 32)},2^FS`,
    `^FO32,36^A0N,30,28^FD${title}^FS`,
    `^FO32,80^A0N,22,20^FD${subtitle}^FS`,
    `^FO32,116^A0N,20,18^FD${ts}^FS`,
    `^FO32,156^BY2,2,70^BCN,70,Y,N,N^FD${escapeZplText(extra.barcode || 'SL3240RZ-OK')}^FS`,
    `^FO32,268^A0N,20,18^FDMargin: ${g.marginLeftMm}/${g.marginTopMm}/${g.marginRightMm}/${g.marginBottomMm} mm^FS`,
  ];
  if (rfidEpc) {
    body.push(`^RFW,H^FD${rfidEpc}^FS`);
    body.push(`^FO32,298^A0N,18,16^FDRFID EPC: ${rfidEpc}^FS`);
  }
  const copies = Math.max(1, Number(extra.copies || 1));
  return `${header}\n${body.join('\n')}\n^PQ${copies}\n^XZ\n`;
}

function buildZplFromElements(labelCfg, elements = [], rfid = null, copies = 1) {
  const header = buildLabelHeader(labelCfg);
  const g = resolveLabelGeometry(labelCfg);
  const body = [];
  for (const el of elements) {
    const x = el.unit === 'mm' ? mmToDots(el.x || 0, g.dpi) : Math.round(el.x || 0);
    const y = el.unit === 'mm' ? mmToDots(el.y || 0, g.dpi) : Math.round(el.y || 0);
    if (el.type === 'text') {
      const h = el.fontSize || 24;
      const w = el.fontWidth || Math.round(h * 0.9);
      body.push(`^FO${x},${y}^A0N,${h},${w}^FD${escapeZplText(el.text || el.data || '')}^FS`);
    } else if (el.type === 'barcode') {
      const bh = el.height || 60;
      const modW = el.moduleWidth || 2;
      body.push(`^FO${x},${y}^BY${modW},2,${bh}^BCN,${bh},Y,N,N^FD${escapeZplText(el.data || el.text || '')}^FS`);
    } else if (el.type === 'qr') {
      const mag = el.magnification || 4;
      body.push(`^FO${x},${y}^BQN,2,${mag}^FDQA,${escapeZplText(el.data || el.text || '')}^FS`);
    } else if (el.type === 'line' || el.type === 'box') {
      const lw = el.unit === 'mm' ? mmToDots(el.width || 10, g.dpi) : Math.round(el.width || 100);
      const lh = el.unit === 'mm' ? mmToDots(el.height || 1, g.dpi) : Math.round(el.height || 2);
      const thick = Math.max(1, Math.round(el.thickness || 2));
      body.push(`^FO${x},${y}^GB${lw},${lh},${thick}^FS`);
    }
  }
  if (rfid && (rfid.epc || rfid.data)) {
    body.push(...buildRfidWriteZpl(rfid));
  }
  if (rfid && rfid.readOnly) {
    body.push('^RFR,H,0,12,2^FN1^FS');
  }
  return `${header}\n${body.join('\n')}\n^PQ${Math.max(1, Number(copies || 1))}\n^XZ\n`;
}

function buildRfidWriteZpl(rfid) {
  if (!rfid) return [];
  const raw = rfid.data || rfid.epc || '';
  if (!raw) return [];

  const isAscii = rfid.dataMode === 'ascii' || String(rfid.dataFmt || '') === '0' || String(rfid.dataFmt || '') === '1';
  const rgn = String(rfid.rgnType ?? '1');
  // In ZPL ^RFW,f,p,n,m: m=1 is EPC bank, m=3 is USER bank, m=0 is RESERVED bank.
  const bank = rgn === '2' ? 3 : (rgn === '0' ? 0 : 1);

  if (isAscii) {
    const clean = String(raw).replace(/[\^~]/g, '');
    if (!clean) return [];
    if (bank === 1 && rfid.updatePcBits !== false) {
      const paddedBytes = clean.length % 2 === 0 ? clean.length : clean.length + 1;
      const words = Math.ceil(paddedBytes / 2);
      const pcHex = (words << 11).toString(16).toUpperCase().padStart(4, '0');
      return [
        `^RFW,H,1,2,1^FD${pcHex}^FS`,
        `^RFW,A,2,${clean.length},1^FD${clean}^FS`,
      ];
    }
    return [`^RFW,A^FD${clean}^FS`];
  }

  let hex = String(raw).replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
  if (!hex) return [];

  // Pad to a full 16-bit word boundary (multiple of 4 hex chars) only if needed.
  if (hex.length % 4 !== 0) {
    const targetLen = Math.ceil(hex.length / 4) * 4;
    hex = hex.padEnd(targetLen, '0');
  }
  const byteLen = hex.length / 2;
  const words = byteLen / 2;

  if (bank === 1 && rfid.updatePcBits !== false && words >= 1 && words <= 31) {
    // Update UHF Gen2 Protocol Control (PC) word (bank 1, word 1, 2 bytes)
    // so RFID readers return the exact EPC length without trailing factory zeros.
    const pcHex = (words << 11).toString(16).toUpperCase().padStart(4, '0');
    return [
      `^RFW,H,1,2,1^FD${pcHex}^FS`,
      `^RFW,H,2,${byteLen},1^FD${hex}^FS`,
    ];
  }

  if (bank === 3) {
    return [`^RFW,H,0,${byteLen},3^FD${hex}^FS`];
  }
  return [`^RFW,H^FD${hex}^FS`];
}

function buildRfidReadZpl(rfidType = 'EPC', wordCount = 6) {
  const bankMap = {
    RESERVED: 0,
    EPC: 2,
    TID: 2,
    USER: 3,
  };
  const bank = bankMap[String(rfidType || 'EPC').toUpperCase()] ?? 2;
  const startWord = String(rfidType || '').toUpperCase() === 'EPC' ? 2 : 0;
  return `^XA\n^RFR,H,${startWord},${Math.max(2, Number(wordCount) || 6)},${bank}^FN1^FS\n^HV1,64,EPC:,;,L^FS\n^XZ\n`;
}

module.exports = {
  mmToDots,
  resolveLabelGeometry,
  escapeZplText,
  buildLabelHeader,
  buildTestLabelZpl,
  buildZplFromElements,
  buildRfidWriteZpl,
  buildRfidReadZpl,
};
