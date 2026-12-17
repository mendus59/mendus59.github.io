// Read and fill one worksheet of an .xlsx file by editing its XML in place, so the template's formatting, merged
// cells, print area and formulas all survive untouched. Only the cells we write change.

import { readZip, writeZip } from "./zip.js";

const NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

export const colNum = (col) => [...col.toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
export function colName(n) {
  let s = "";
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}
export function splitRef(ref) {
  const m = /^([A-Z]+)(\d+)$/i.exec(String(ref).trim());
  if (!m) throw new Error(`"${ref}" isn't a cell reference like E5.`);
  return { col: m[1].toUpperCase(), row: +m[2] };
}

// Excel day numbers (1900 date system) ↔ "YYYY-MM-DD".
const EPOCH = Date.UTC(1899, 11, 30);
export const isoToSerial = (iso) => Math.round((Date.parse(iso + "T00:00:00Z") - EPOCH) / 86400000);
export const serialToIso = (n, date1904 = false) =>
  new Date(EPOCH + (Math.floor(n) + (date1904 ? 1462 : 0)) * 86400000).toISOString().slice(0, 10);

const parse = (bytes) => new DOMParser().parseFromString(new TextDecoder().decode(bytes), "application/xml");
const DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n';
const serialize = (doc) => new TextEncoder().encode(DECL + new XMLSerializer().serializeToString(doc).replace(/^<\?xml[^>]*\?>\s*/, ""));

export class Workbook {
  static async open(bytes) {
    const wb = new Workbook();
    wb.files = await readZip(bytes);
    const file = (name) => wb.files.find((f) => f.name === name);
    const book = parse(file("xl/workbook.xml")?.data ?? new Uint8Array());
    if (!book.getElementsByTagNameNS(NS, "workbook").length) throw new Error("This doesn't look like an Excel workbook.");
    wb.book = book;
    wb.date1904 = book.getElementsByTagNameNS(NS, "workbookPr")[0]?.getAttribute("date1904") === "1";
    const first = book.getElementsByTagNameNS(NS, "sheet")[0];
    wb.sheetName = first?.getAttribute("name") || "Sheet1";
    const rid = first?.getAttributeNS(REL_NS, "id") || first?.getAttribute("r:id");
    const rels = parse(file("xl/_rels/workbook.xml.rels").data);
    const rel = [...rels.getElementsByTagName("Relationship")].find((r) => r.getAttribute("Id") === rid);
    let target = rel?.getAttribute("Target") || "worksheets/sheet1.xml";
    target = target.startsWith("/") ? target.slice(1) : "xl/" + target;
    wb.sheetPath = target;
    wb.sheet = parse(file(target).data);
    wb.data = wb.sheet.getElementsByTagNameNS(NS, "sheetData")[0];
    const ss = file("xl/sharedStrings.xml");
    wb.strings = ss
      ? [...parse(ss.data).getElementsByTagNameNS(NS, "si")].map((si) =>
          [...si.getElementsByTagNameNS(NS, "t")].map((t) => t.textContent).join(""),
        )
      : [];
    return wb;
  }

  row(r, create = false) {
    for (const el of this.data.children) {
      const n = +el.getAttribute("r");
      if (n === r) return el;
      if (n > r) {
        if (!create) return null;
        const row = this.sheet.createElementNS(NS, "row");
        row.setAttribute("r", r);
        this.data.insertBefore(row, el);
        return row;
      }
    }
    if (!create) return null;
    const row = this.sheet.createElementNS(NS, "row");
    row.setAttribute("r", r);
    this.data.appendChild(row);
    return row;
  }

  cell(ref, create = false) {
    const { col, row: r } = splitRef(ref);
    const row = this.row(r, create);
    if (!row) return null;
    const want = colNum(col);
    let before = null;
    let nearest = null;
    for (const c of row.children) {
      const n = colNum(splitRef(c.getAttribute("r")).col);
      if (n === want) return c;
      if (n > want) {
        before = c;
        break;
      }
      nearest = c;
    }
    if (!create) return null;
    const c = this.sheet.createElementNS(NS, "c");
    c.setAttribute("r", col + r);
    // A new cell borrows the style of its left-hand neighbour (or right, if it's first) so borders/formats match.
    const style = (nearest || before)?.getAttribute("s");
    if (style) c.setAttribute("s", style);
    row.insertBefore(c, before);
    return c;
  }

  // The cell's value: a number, a string, or null. Formulas give their cached value.
  get(ref) {
    const c = this.cell(ref);
    if (!c) return null;
    const t = c.getAttribute("t");
    if (t === "inlineStr") return c.getElementsByTagNameNS(NS, "t")[0]?.textContent ?? "";
    const v = c.getElementsByTagNameNS(NS, "v")[0]?.textContent;
    if (v == null) return null;
    if (t === "s") return this.strings[+v] ?? "";
    if (t === "str" || t === "e") return v;
    if (t === "b") return v === "1";
    const n = Number(v);
    return Number.isFinite(n) ? n : v;
  }
  // The cell's formula text, "" for a cell that shares another cell's formula, or null when it has none.
  formula(ref) {
    return this.cell(ref)?.getElementsByTagNameNS(NS, "f")[0]?.textContent ?? null;
  }

  // Merges a range like "E7:G7" unless it overlaps a merge already there. Returns true when added.
  merge(range) {
    const [a, b = a] = range.toUpperCase().split(":");
    const box = (x, y) => {
      const p = splitRef(x);
      const q = splitRef(y);
      return [colNum(p.col), p.row, colNum(q.col), q.row];
    };
    const want = box(a, b);
    const root = this.sheet.documentElement;
    let group = root.getElementsByTagNameNS(NS, "mergeCells")[0];
    for (const m of group ? group.getElementsByTagNameNS(NS, "mergeCell") : []) {
      const [x, y = x] = m.getAttribute("ref").split(":");
      const h = box(x, y);
      if (h[0] <= want[2] && want[0] <= h[2] && h[1] <= want[3] && want[1] <= h[3]) return false;
    }
    if (!group) {
      group = this.sheet.createElementNS(NS, "mergeCells");
      const before = ["sheetData", "sheetCalcPr", "sheetProtection", "protectedRanges", "scenarios", "autoFilter", "sortState", "dataConsolidate", "customSheetViews"];
      let anchor = null;
      for (const el of root.children) if (before.includes(el.localName)) anchor = el;
      root.insertBefore(group, anchor?.nextSibling ?? null);
    }
    const m = this.sheet.createElementNS(NS, "mergeCell");
    m.setAttribute("ref", `${a}:${b}`);
    group.appendChild(m);
    group.setAttribute("count", String(group.getElementsByTagNameNS(NS, "mergeCell").length));
    return true;
  }
  getDate(ref) {
    const v = this.get(ref);
    return typeof v === "number" && v > 0 ? serialToIso(v, this.date1904) : null;
  }

  #reset(c) {
    while (c.firstChild) c.removeChild(c.firstChild);
    c.removeAttribute("t");
  }
  setNumber(ref, n) {
    const c = this.cell(ref, true);
    this.#reset(c);
    const v = this.sheet.createElementNS(NS, "v");
    v.textContent = String(n);
    c.appendChild(v);
  }
  setDate(ref, iso) {
    this.setNumber(ref, isoToSerial(iso));
  }
  setString(ref, s) {
    const c = this.cell(ref, true);
    this.#reset(c);
    c.setAttribute("t", "inlineStr");
    const is = this.sheet.createElementNS(NS, "is");
    const t = this.sheet.createElementNS(NS, "t");
    t.setAttributeNS("http://www.w3.org/XML/1998/namespace", "xml:space", "preserve");
    t.textContent = s;
    is.appendChild(t);
    c.appendChild(is);
  }
  setFormula(ref, f) {
    const c = this.cell(ref, true);
    this.#reset(c);
    const el = this.sheet.createElementNS(NS, "f");
    el.textContent = f;
    c.appendChild(el);
  }
  // Gives the cell a built-in number format (2 = "0.00") on a copy of its current style, so borders and fonts stay.
  setNumberFormat(ref, numFmtId) {
    const c = this.cell(ref, true);
    if (!this.styles) {
      const f = this.files.find((x) => x.name === "xl/styles.xml");
      if (!f) return;
      this.styles = parse(f.data);
      this.xfCache = new Map();
    }
    const xfs = this.styles.getElementsByTagNameNS(NS, "cellXfs")[0];
    if (!xfs) return;
    const from = +(c.getAttribute("s") || 0);
    const key = `${from}:${numFmtId}`;
    if (!this.xfCache.has(key)) {
      const list = xfs.getElementsByTagNameNS(NS, "xf");
      const base = list[from];
      if (base && base.getAttribute("numFmtId") === String(numFmtId)) this.xfCache.set(key, from);
      else {
        const xf = base ? base.cloneNode(true) : this.styles.createElementNS(NS, "xf");
        xf.setAttribute("numFmtId", String(numFmtId));
        xf.setAttribute("applyNumberFormat", "1");
        xfs.appendChild(xf);
        xfs.setAttribute("count", String(xfs.getElementsByTagNameNS(NS, "xf").length));
        this.xfCache.set(key, list.length - 1);
      }
    }
    c.setAttribute("s", String(this.xfCache.get(key)));
  }

  clear(ref) {
    const c = this.cell(ref);
    if (c) this.#reset(c);
  }

  // Stores each formula's result next to it. Excel recalculates on open anyway, but a file opened in Protected View
  // (every downloaded file), a preview pane or a phone viewer shows only these stored results, so without them every
  // total looks empty. SUM over a range and a plain cell reference (all the timesheet uses) are worked out here; any other formula keeps no stale
  // result and is left to Excel.
  #cacheFormulas() {
    const cells = [...this.sheet.getElementsByTagNameNS(NS, "f")].map((f) => f.parentNode);
    const sums = new Map();
    for (const c of cells) {
      const text = c.getElementsByTagNameNS(NS, "f")[0].textContent.replace(/\$/g, "").trim();
      const m = /^SUM\(([A-Z]+)(\d+):([A-Z]+)(\d+)\)$/i.exec(text);
      const old = c.getElementsByTagNameNS(NS, "v")[0];
      if (old) c.removeChild(old);
      const one = /^([A-Z]+)(\d+)$/i.exec(text); // a plain reference like =Z24
      if (m) sums.set(c.getAttribute("r"), [colNum(m[1]), +m[2], colNum(m[3]), +m[4]]);
      else if (one) sums.set(c.getAttribute("r"), [colNum(one[1]), +one[2], colNum(one[1]), +one[2]]);
    }
    const values = new Map();
    const valueOf = (ref) => {
      if (values.has(ref)) return values.get(ref);
      if (sums.has(ref)) return null; // not worked out yet
      const v = this.get(ref);
      return typeof v === "number" ? v : 0;
    };
    // Totals of totals need more than one pass; stop when nothing new resolves.
    for (let pass = 0; pass < 10 && values.size < sums.size; pass++) {
      let progress = false;
      for (const [ref, [c1, r1, c2, r2]] of sums) {
        if (values.has(ref)) continue;
        let total = 0;
        let ready = true;
        for (let r = r1; r <= r2 && ready; r++)
          for (let c = c1; c <= c2; c++) {
            const v = valueOf(colName(c) + r);
            if (v == null) {
              ready = false;
              break;
            }
            total += v;
          }
        if (ready) {
          values.set(ref, Math.round(total * 1e6) / 1e6);
          progress = true;
        }
      }
      if (!progress) break;
    }
    for (const [ref, v] of values) {
      const c = this.cell(ref);
      c.removeAttribute("t");
      const el = this.sheet.createElementNS(NS, "v");
      el.textContent = String(v);
      c.appendChild(el);
    }
  }

  // Writes the edited sheet back and returns the .xlsx bytes. Excel recalculates every formula on open, and the
  // calculation chain (a cache Excel rebuilds) is dropped so it can't point at cells that changed.
  async save() {
    this.#cacheFormulas();
    let calc = this.book.getElementsByTagNameNS(NS, "calcPr")[0];
    if (!calc) {
      calc = this.book.createElementNS(NS, "calcPr");
      const root = this.book.documentElement;
      const after = root.getElementsByTagNameNS(NS, "definedNames")[0] || root.getElementsByTagNameNS(NS, "sheets")[0];
      root.insertBefore(calc, after?.nextSibling ?? null);
    }
    calc.setAttribute("fullCalcOnLoad", "1");
    const out = [];
    for (const f of this.files) {
      if (f.name === "xl/calcChain.xml") continue;
      if (f.name === this.sheetPath) out.push({ name: f.name, data: serialize(this.sheet) });
      else if (f.name === "xl/styles.xml" && this.styles) out.push({ name: f.name, data: serialize(this.styles) });
      else if (f.name === "xl/workbook.xml") out.push({ name: f.name, data: serialize(this.book) });
      else if (f.name === "[Content_Types].xml" || f.name === "xl/_rels/workbook.xml.rels") {
        const doc = parse(f.data);
        for (const el of [...doc.documentElement.children]) {
          const key = el.getAttribute("PartName") || el.getAttribute("Target") || "";
          if (/calcChain\.xml$/.test(key)) el.parentNode.removeChild(el);
        }
        out.push({ name: f.name, data: serialize(doc) });
      } else out.push(f);
    }
    return writeZip(out);
  }
}
