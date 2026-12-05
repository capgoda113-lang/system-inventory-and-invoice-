"use strict";
// Reads text from invoice photos and PDFs in the browser (Tesseract OCR + PDF.js), then guesses
// the invoice fields. Everything it finds is only a suggestion: a person checks it before saving.

const ocr = { worker: null, loading: null, pdf: null };

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error("Could not load the text reader. Check the internet connection."));
    document.head.appendChild(s);
  });
}

async function ocrWorker(onProgress) {
  if (ocr.worker) return ocr.worker;
  if (!ocr.loading) {
    ocr.loading = (async () => {
      if (!window.Tesseract) await loadScript("/vendor/tesseract/tesseract.min.js");
      ocr.worker = await Tesseract.createWorker("eng", 1, {
        workerPath: "/vendor/tesseract/worker.min.js",
        corePath: "/vendor/tesseract-core",
        langPath: "/vendor/lang",
        gzip: true,
        logger: (m) => ocr.onProgress?.(m),
      });
      return ocr.worker;
    })().catch((e) => {
      ocr.loading = null;
      throw e;
    });
  }
  ocr.onProgress = onProgress;
  return ocr.loading;
}

async function pdfLib() {
  if (!ocr.pdf) {
    ocr.pdf = await import("/vendor/pdfjs/pdf.min.mjs");
    ocr.pdf.GlobalWorkerOptions.workerSrc = "/vendor/pdfjs/pdf.worker.min.mjs";
  }
  return ocr.pdf;
}

const isImage = (file) => /^image\//.test(file.type) && !/hei[cf]/.test(file.type);
const isPdf = (file) => file.type === "application/pdf" || /\.pdf$/i.test(file.name);

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("This photo format can't be read here. Try JPG or PNG."));
    img.src = URL.createObjectURL(file);
  });
}

/** Resize (max 2000px), rotate and optionally boost contrast. Returns { blob, canvas }. */
async function prepareImage(file, { rotate = 0, enhance = false, maxSize = 2000 } = {}) {
  const img = await loadImage(file);
  const scale = Math.min(1, maxSize / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.round(img.naturalWidth * scale);
  const h = Math.round(img.naturalHeight * scale);
  const turned = rotate % 180 !== 0;
  const canvas = document.createElement("canvas");
  canvas.width = turned ? h : w;
  canvas.height = turned ? w : h;
  const ctx = canvas.getContext("2d");
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((rotate * Math.PI) / 180);
  ctx.drawImage(img, -w / 2, -h / 2, w, h);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (enhance) {
    // Greyscale + contrast stretch: helps faded thermal receipts.
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const px = data.data;
    let lo = 255, hi = 0;
    for (let i = 0; i < px.length; i += 4) {
      const g = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
      px[i] = px[i + 1] = px[i + 2] = g;
      if (g < lo) lo = g;
      if (g > hi) hi = g;
    }
    const range = Math.max(1, hi - lo);
    for (let i = 0; i < px.length; i += 4) {
      let v = ((px[i] - lo) / range) * 255;
      v = v < 128 ? v * 0.8 : Math.min(255, v * 1.15);
      px[i] = px[i + 1] = px[i + 2] = v;
    }
    ctx.putImageData(data, 0, 0);
  }
  URL.revokeObjectURL(img.src);
  const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.85));
  return { blob, canvas };
}

/** Returns { text, confidence (0-100), lines: [{ text, confidence }], source } */
async function readDocumentText(file, { canvas, onProgress } = {}) {
  if (isPdf(file)) {
    const pdfjs = await pdfLib();
    const doc = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
    const lines = [];
    for (let p = 1; p <= Math.min(doc.numPages, 5); p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      // Group text pieces into lines by their vertical position.
      const rows = new Map();
      for (const it of content.items) {
        if (!it.str.trim()) continue;
        const y = Math.round(it.transform[5] / 3);
        if (!rows.has(y)) rows.set(y, []);
        rows.get(y).push(it);
      }
      [...rows.entries()]
        .sort((a, b) => b[0] - a[0])
        .forEach(([, parts]) => lines.push({ text: parts.sort((a, b) => a.transform[4] - b.transform[4]).map((x) => x.str).join("  ").replace(/\s{3,}/g, "  "), confidence: 99 }));
    }
    if (lines.map((l) => l.text).join("").length > 40) {
      return { text: lines.map((l) => l.text).join("\n"), confidence: 99, lines, source: "pdf-text" };
    }
    // Scanned PDF: render the first pages and run OCR on them.
    const all = { text: "", lines: [], confs: [] };
    for (let p = 1; p <= Math.min(doc.numPages, 3); p++) {
      const page = await doc.getPage(p);
      const vp = page.getViewport({ scale: 2 });
      const c = document.createElement("canvas");
      c.width = vp.width;
      c.height = vp.height;
      await page.render({ canvasContext: c.getContext("2d"), viewport: vp }).promise;
      const r = await ocrCanvas(c, onProgress);
      all.text += r.text + "\n";
      all.lines.push(...r.lines);
      all.confs.push(r.confidence);
    }
    return { text: all.text, lines: all.lines, confidence: Math.round(all.confs.reduce((a, b) => a + b, 0) / (all.confs.length || 1)), source: "pdf-ocr" };
  }
  if (!canvas) canvas = (await prepareImage(file, { enhance: true })).canvas;
  return { ...(await ocrCanvas(canvas, onProgress)), source: "image-ocr" };
}

async function ocrCanvas(canvas, onProgress) {
  const worker = await ocrWorker(onProgress);
  const { data } = await worker.recognize(canvas);
  const lines = (data.lines || []).map((l) => ({ text: l.text.replace(/\n/g, " ").trim(), confidence: Math.round(l.confidence) })).filter((l) => l.text);
  return { text: data.text, confidence: Math.round(data.confidence), lines: lines.length ? lines : data.text.split("\n").map((t) => ({ text: t, confidence: data.confidence })) };
}

// ---------- field extraction ----------

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12, mac: 3, mei: 5, ogo: 8, ogos: 8, okt: 10, dis: 12 };

function toIsoDate(y, m, d) {
  y = Number(y);
  if (y < 100) y += 2000;
  m = Number(m);
  d = Number(d);
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31 && y >= 2000 && y <= 2100)) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function findDates(s) {
  const out = [];
  let m;
  const numeric = /\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})\b/g; // Malaysia: day first
  while ((m = numeric.exec(s))) out.push({ i: m.index, v: toIsoDate(m[3], m[2], m[1]) });
  const iso = /\b(20\d{2})[\/\-.](\d{1,2})[\/\-.](\d{1,2})\b/g;
  while ((m = iso.exec(s))) out.push({ i: m.index, v: toIsoDate(m[1], m[2], m[3]) });
  const named = /\b(\d{1,2})(?:st|nd|rd|th)?[\s\-]*([A-Za-z]{3,9})[\s\-,]*(\d{2,4})\b/g;
  while ((m = named.exec(s))) {
    const mon = MONTHS[m[2].slice(0, 3).toLowerCase()] || MONTHS[m[2].toLowerCase()];
    if (mon) out.push({ i: m.index, v: toIsoDate(m[3], mon, m[1]) });
  }
  const us = /\b([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})\b/g;
  while ((m = us.exec(s))) {
    const mon = MONTHS[m[1].slice(0, 3).toLowerCase()];
    if (mon) out.push({ i: m.index, v: toIsoDate(m[3], mon, m[2]) });
  }
  return out.filter((d) => d.v).sort((a, b) => a.i - b.i);
}

const AMOUNT_RE = /(?:RM|MYR)?\s*(-?\d{1,3}(?:[,\s]\d{3})*(?:\.\d{2})|-?\d+\.\d{2})\b/g;
function amountsIn(s) {
  const out = [];
  let m;
  AMOUNT_RE.lastIndex = 0;
  while ((m = AMOUNT_RE.exec(s))) out.push(Number(m[1].replace(/[,\s]/g, "")));
  return out;
}

function parseInvoiceText(result, suppliers = []) {
  const lines = (result.lines || []).filter((l) => l.text.trim());
  const text = lines.map((l) => l.text).join("\n");
  const lower = text.toLowerCase();
  const fields = {};
  const set = (key, value, conf, line) => {
    if (value == null || value === "" || fields[key]) return;
    fields[key] = { value, confidence: Math.round(conf ?? result.confidence ?? 0), line: line?.slice(0, 120) };
  };

  // Supplier: a known supplier name in the text, else a company-looking line near the top.
  const known = suppliers.filter((s) => s.name && lower.includes(s.name.toLowerCase())).sort((a, b) => b.name.length - a.name.length)[0];
  if (known) {
    set("supplier_id", known.id, 95);
    set("supplier_name", known.name, 95);
  } else {
    const company = lines.slice(0, 12).find((l) => /\b(sdn\.?\s*bhd|bhd|enterprise|trading|plt|resources|marketing|supplies|food|industries|co\.)\b/i.test(l.text));
    const first = company || lines.slice(0, 5).find((l) => /[a-z]{3,}/i.test(l.text) && !/invoice|receipt|bill|tax/i.test(l.text));
    if (first) set("supplier_name", first.text.replace(/\s*\(.*?\)\s*/g, " ").replace(/[^\w&.,'\- ]/g, "").trim().slice(0, 100), company ? first.confidence : Math.min(first.confidence, 55), first.text);
  }

  for (const l of lines) {
    const t = l.text;
    const tl = t.toLowerCase();
    // Invoice number
    const inv = t.match(/(?:invoice|inv|bill|receipt|resit|doc(?:ument)?|ref)\s*(?:no\.?|number|num|#)\s*[:.#]?\s*([A-Z0-9][A-Z0-9\-\/]{2,24})/i)
      || t.match(/\b(?:no\.?|#)\s*[:.]?\s*([A-Z]{0,4}[\-\/]?\d{3,}[A-Z0-9\-\/]*)/i);
    if (inv && !/date|tarikh/i.test(inv[1])) set("invoice_no", inv[1], l.confidence, t);
    // PO reference
    const po = t.match(/\b(?:p\.?o\.?|purchase order)\s*(?:no\.?|#)?\s*[:.]?\s*([A-Z0-9][A-Z0-9\-\/]{2,})/i);
    if (po) set("po_ref", po[1], l.confidence, t);
    // Tax identifiers
    const tax = t.match(/\b(?:sst|gst|tin|tax)\s*(?:reg(?:istration)?\.?)?\s*(?:no\.?|id)?\s*[:.]?\s*([A-Z0-9][A-Z0-9\-]{5,})/i);
    if (tax) set("tax_no", tax[1], l.confidence, t);
    // Dates
    const dates = findDates(t);
    if (dates.length) {
      if (/due|tarikh akhir|payment by/.test(tl)) set("due_date", dates[0].v, l.confidence, t);
      else if (/date|tarikh|dated/.test(tl)) set("invoice_date", dates[0].v, l.confidence, t);
    }
    // Payment terms
    const terms = t.match(/(?:terms?|credit)\s*[:.]?\s*(\d{1,3})\s*days?/i) || t.match(/\bnet\s*(\d{1,3})\b/i);
    if (terms) set("terms_days", Number(terms[1]), l.confidence, t);
  }
  if (!fields.invoice_date) {
    const all = findDates(text);
    if (all.length) set("invoice_date", all[0].v, Math.min(result.confidence ?? 60, 60));
  }

  // Money: look for labelled totals, last amount on the line wins.
  const labelled = (re) => {
    const hits = lines.filter((l) => re.test(l.text.toLowerCase()) && amountsIn(l.text).length);
    if (!hits.length) return null;
    const l = hits[hits.length - 1];
    const a = amountsIn(l.text);
    return { value: Math.abs(a[a.length - 1]), conf: l.confidence, line: l.text };
  };
  const total =
    labelled(/grand\s*total|total\s*(amount\s*)?(due|payable)|amount\s*(due|payable)|jumlah\s*(besar|keseluruhan)|net\s*total|total\s*\(?rm|nett/) ||
    labelled(/\btotal\b|jumlah/);
  const subtotal = labelled(/sub[\s-]*total|jumlah\s*kecil/);
  const taxAmt = labelled(/\b(sst|gst|service\s*tax|sales\s*tax|tax|cukai)\b(?!.*(no|reg|id)\b)/);
  const disc = labelled(/discount|diskaun|less/);
  const round = labelled(/rounding|pembundaran/);
  if (total) set("total", total.value, total.conf, total.line);
  else {
    const all = amountsIn(text);
    if (all.length) set("total", Math.max(...all.map(Math.abs)), Math.min(result.confidence ?? 50, 45));
  }
  if (subtotal && (!total || subtotal.value <= total.value)) set("subtotal", subtotal.value, subtotal.conf, subtotal.line);
  if (taxAmt && (!total || taxAmt.value < total.value)) set("tax", taxAmt.value, taxAmt.conf, taxAmt.line);
  if (disc && (!total || disc.value < total.value)) set("discount", disc.value, disc.conf, disc.line);
  if (round) set("rounding", round.value, round.conf, round.line);

  // Line items: "description  qty  [unit]  unit price  amount"
  const items = [];
  const skip = /total|subtotal|tax|sst|gst|discount|rounding|balance|change|cash|tender|amount due|jumlah|deposit/i;
  for (const l of lines) {
    if (skip.test(l.text)) continue;
    const m =
      l.text.match(/^\s*(?:\d{1,3}[.)]?\s+)?(.+?)\s+(\d+(?:\.\d{1,3})?)\s*(pcs|pc|kg|g|ctn|carton|pkt|pack|btl|bottle|unit|units|box|tin|bag|tray|ltr|l|ml|x)?\s+(?:RM\s*)?(\d{1,3}(?:,\d{3})*\.\d{2,4})\s+(?:RM\s*)?(\d{1,3}(?:,\d{3})*\.\d{2})\s*$/i);
    if (m) {
      const qty = Number(m[2]);
      const price = Number(m[4].replace(/,/g, ""));
      const amount = Number(m[5].replace(/,/g, ""));
      if (qty > 0 && qty < 10000 && /[a-z]{2,}/i.test(m[1])) {
        items.push({ description: m[1].trim().slice(0, 200), qty, unit: m[3] || "", unit_price: price, line_total: amount, confidence: l.confidence, check: Math.abs(qty * price - amount) > 0.05 });
      }
      continue;
    }
    const m2 = l.text.match(/^\s*(?:\d{1,3}[.)]?\s+)?(.+?[a-z].+?)\s+(\d+(?:\.\d{1,3})?)\s*(?:x|@)\s*(?:RM\s*)?(\d+\.\d{2})\s+(?:RM\s*)?(\d+\.\d{2})\s*$/i);
    if (m2) {
      items.push({ description: m2[1].trim(), qty: Number(m2[2]), unit: "", unit_price: Number(m2[3]), line_total: Number(m2[4]), confidence: l.confidence });
    }
  }
  return { fields, items, text, confidence: result.confidence, source: result.source };
}
