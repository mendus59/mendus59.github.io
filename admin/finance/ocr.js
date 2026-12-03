// OCR for scanned tax forms and photos, run entirely in this browser with a vendored Tesseract (tesseract.js 5.1.1,
// Apache-2.0, English model in vendor/tesseract/lang). Nothing is uploaded; the model is cached by the browser after
// the first scan.

const base = new URL("./vendor/tesseract/", import.meta.url).href;
let worker;

async function getWorker(onStatus) {
  if (worker) return worker;
  const { createWorker } = (await import("./vendor/tesseract/tesseract.esm.min.js")).default;
  worker = await createWorker("eng", 1, {
    workerPath: `${base}worker.min.js`,
    corePath: `${base}core`,
    langPath: `${base}lang`,
    workerBlobURL: false,
    gzip: true,
    logger: (m) => m.status && onStatus?.(m.status === "recognizing text" ? `Reading the scan… ${Math.round((m.progress || 0) * 100)}%` : "Loading the text reader…"),
  });
  // Forms are boxes of short text, not paragraphs: find every piece of text wherever it is.
  await worker.setParameters({ tessedit_pageseg_mode: "11", preserve_interword_spaces: "1" });
  return worker;
}

// OCR digits: O→0, l/I→1, S→$ at the start, and "152.340,12" → "152,340.12".
export function fixNumber(t) {
  if (!/\d/.test(t) || !/^[$S(]?[\dOolI,.\s-]+\)?$/.test(t) || (t.match(/\d/g) || []).length < 2) return t;
  let v = t.replace(/^S/, "$").replace(/[Oo]/g, "0").replace(/[lI]/g, "1").replace(/\s+/g, "");
  const m = v.match(/^(.*?)[.,](\d{2})(\)?)$/);
  if (m) v = `${m[1].replace(/[.,]/g, ",")}.${m[2]}${m[3]}`;
  return v;
}

// Words on a canvas as text items in points (y up from the bottom, like a PDF). scale: canvas pixels per point,
// or null to guess it from the size of the text (photos).
export async function ocrCanvas(canvas, page, scale, onStatus) {
  const w = await getWorker(onStatus);
  const { data } = await w.recognize(canvas, {}, { blocks: true, text: false });
  const lines = [];
  for (const b of data.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) lines.push(l);
  if (!scale) {
    // Points from the size of the text (word boxes on form text measure about 4pt), kept near a letter page's scale.
    const page = Math.max(canvas.width, canvas.height) / 792;
    const hs = lines.flatMap((l) => l.words.filter((x) => /[a-z]{3}/i.test(x.text)).map((x) => x.bbox.y1 - x.bbox.y0)).sort((a, b) => a - b);
    scale = hs.length ? Math.min(page * 2.5, Math.max(page / 2.5, hs[Math.floor(hs.length / 2)] / 4)) : page;
  }
  const H = canvas.height;
  const items = [];
  for (const l of lines) {
    const words = [];
    for (const x of l.words) {
      const t = x.text.trim();
      if (!t || x.confidence < 30) continue;
      const prev = words.at(-1);
      // An amount OCR split in two ("168," "600.00", or "$" "1,234.00"): join it back.
      const gap = prev ? x.bbox.x0 - prev.x1 : Infinity;
      if (prev && gap < (x.bbox.y1 - x.bbox.y0) * 1.2 && (/^[$S]$|[\d,]$/.test(prev.t) && /^[\dOo]/.test(t) && /\d/.test(prev.t + t))) {
        prev.t += t;
        prev.x1 = x.bbox.x1;
      } else words.push({ t, x0: x.bbox.x0, x1: x.bbox.x1 });
    }
    // Every word on a line shares the line's bottom, so a line's pieces stay on one line.
    for (const w of words) items.push({ s: fixNumber(w.t), x: w.x0 / scale, y: (H - l.bbox.y1) / scale, w: (w.x1 - w.x0) / scale, page, ocr: true });
  }
  return items;
}
