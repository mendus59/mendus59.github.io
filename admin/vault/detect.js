// Finds important numbers in emails for the Documents vault: loyalty and membership numbers (airlines, car rental,
// hotels), Known Traveler / Global Entry / redress numbers, license plates and VINs, insurance policy numbers, and
// warranty or protection-plan emails. Shared by the vault page's "Scan Gmail" (browser) and the daily Gmail job (Node).
// Pure functions only: callers encrypt every finding before it is stored anywhere.

import { bodyText, parseFrom } from "../gmail/parse.js";

export const DETECT_VERSION = 1;

// kind: id | travel | loyalty | vehicle | insurance | warranty | other (see KINDS in vault.js)
// q:    Gmail search for this rule (each rule reads at most `take` of its newest matches per run)
// label: where the number is introduced; value: what the number looks like (checked just after the label)
const DIGIT = /\d/;
export const RULES = [
  // Trusted traveler
  { kind: "travel", program: "TSA PreCheck", field: "Known Traveler Number", q: '"known traveler number" OR "KTN" OR "precheck number"', take: 25, label: /known\s+traveler\s+(?:number|#|no\.?|id)|\bKTN\b|pre[✓-]?\s?check\s+(?:number|#)/i, value: /\b(?:TT[A-Z0-9]{7}|\d{9}|[A-Z0-9]{8,10})\b/ },
  { kind: "travel", program: "Global Entry", field: "PASSID", q: '"PASSID" OR "global entry" "membership number"', take: 20, label: /\bPASSID\b|global\s+entry\s+(?:membership\s+)?(?:number|#|no\.?)|membership\s+number/i, value: /\b\d{9}\b/, from: /cbp\.dhs\.gov|dhs\.gov|ttp\.cbp/i },
  { kind: "travel", program: "DHS Redress", field: "Redress number", q: '"redress number" OR "redress control number"', take: 10, label: /redress\s+(?:control\s+)?(?:number|#|no\.?)/i, value: /\b\d{7}\b/ },
  { kind: "travel", program: "CLEAR", field: "Member ID", q: 'from:clearme.com ("member id" OR "membership number")', take: 10, label: /member(?:ship)?\s+(?:id|number|#)/i, value: /\b[A-Z0-9]{6,12}\b/ },

  // Airlines
  { kind: "loyalty", program: "Delta SkyMiles", field: "SkyMiles number", q: '"SkyMiles"', take: 15, label: /SkyMiles\s*(?:member\s*)?(?:number|#|no\.?|account|id)?\s*[:#]?/i, value: /\b\d{10}\b/ },
  { kind: "loyalty", program: "American AAdvantage", field: "AAdvantage number", q: '"AAdvantage"', take: 15, label: /AAdvantage\s*(?:member\s*)?(?:number|#|no\.?|account|id)?\s*[:#]?/i, value: /\b(?=[A-Z0-9]*\d)[A-Z0-9]{7}\b/ },
  { kind: "loyalty", program: "United MileagePlus", field: "MileagePlus number", q: '"MileagePlus"', take: 15, label: /MileagePlus\s*(?:member\s*)?(?:number|#|no\.?|account|id)?\s*[:#]?/i, value: /\b[A-Z]{2,3}\d{5,6}\b/ },
  { kind: "loyalty", program: "Southwest Rapid Rewards", field: "Rapid Rewards number", q: '"Rapid Rewards"', take: 15, label: /Rapid\s+Rewards\s*(?:member\s*)?(?:number|#|no\.?|account)?\s*[:#]?/i, value: /\b\d{8,11}\b/ },
  { kind: "loyalty", program: "Alaska Mileage Plan", field: "Mileage Plan number", q: '"Mileage Plan" OR "Atmos Rewards"', take: 15, label: /(?:Mileage\s+Plan|Atmos\s+Rewards)\s*(?:member\s*)?(?:number|#|no\.?|account)?\s*[:#]?/i, value: /\b\d{8,9}\b/ },
  { kind: "loyalty", program: "JetBlue TrueBlue", field: "TrueBlue number", q: '"TrueBlue"', take: 15, label: /TrueBlue\s*(?:member\s*)?(?:number|#|no\.?|account)?\s*[:#]?/i, value: /\b\d{10}\b/ },
  { kind: "loyalty", program: "Hawaiian HawaiianMiles", field: "HawaiianMiles number", q: '"HawaiianMiles"', take: 10, label: /HawaiianMiles\s*(?:member\s*)?(?:number|#|no\.?|account)?\s*[:#]?/i, value: /\b\d{9}\b/ },
  { kind: "loyalty", program: "Amtrak Guest Rewards", field: "Member number", q: '"Guest Rewards" from:amtrak.com', take: 10, label: /(?:Guest\s+Rewards|member)\s*(?:number|#|no\.?)\s*[:#]?/i, value: /\b\d{10}\b/ },

  // Car rental
  { kind: "loyalty", program: "Hertz Gold Plus Rewards", field: "Member number", q: 'from:hertz.com ("Gold Plus" OR "member number" OR "member #")', take: 15, label: /(?:Gold\s+Plus\s+Rewards|member(?:ship)?)\s*(?:number|#|no\.?|id)\s*[:#]?/i, value: /\b\d{6,9}\b/ },
  { kind: "loyalty", program: "National Emerald Club", field: "Emerald Club number", q: '"Emerald Club"', take: 15, label: /(?:Emerald\s+Club|member)\s*(?:number|#|no\.?|id)?\s*[:#]?/i, value: /\b\d{9}\b/ },
  { kind: "loyalty", program: "Enterprise Plus", field: "Member number", q: '"Enterprise Plus"', take: 15, label: /(?:Enterprise\s+Plus|member)\s*(?:number|#|no\.?|id)?\s*[:#]?/i, value: /\b(?=[A-Z0-9]*\d)[A-Z0-9]{7,10}\b/ },
  { kind: "loyalty", program: "Avis Preferred", field: "Wizard number", q: '"Avis Preferred" OR "Wizard number"', take: 15, label: /(?:Avis\s+Preferred|Wizard)\s*(?:number|#|no\.?|id)?\s*[:#]?/i, value: /\b(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{6}\b/ },
  { kind: "loyalty", program: "Budget Fastbreak", field: "Fastbreak number", q: '"Fastbreak"', take: 10, label: /(?:Fastbreak|Wizard)\s*(?:number|#|no\.?|id)?\s*[:#]?/i, value: /\b(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{6}\b/ },
  { kind: "loyalty", program: "Sixt", field: "Member number", q: 'from:sixt.com ("member number" OR "loyalty number" OR "customer number")', take: 10, label: /(?:member|loyalty|customer)\s*(?:number|#|no\.?)\s*[:#]?/i, value: /\b\d{7,10}\b/ },
  { kind: "loyalty", program: "Turo", field: "Member ID", q: 'from:turo.com "member"', take: 5, label: /member\s*(?:id|number|#)\s*[:#]?/i, value: /\b\d{6,10}\b/ },

  // Hotels
  { kind: "loyalty", program: "Marriott Bonvoy", field: "Member number", q: '"Marriott Bonvoy"', take: 15, label: /(?:Bonvoy|member)\s*(?:number|#|no\.?|account)\s*[:#]?/i, value: /\b\d{9}\b/ },
  { kind: "loyalty", program: "Hilton Honors", field: "Hilton Honors number", q: '"Hilton Honors"', take: 15, label: /(?:Hilton\s+Honors|member)\s*(?:number|#|no\.?|account)\s*[:#]?/i, value: /\b\d{9,10}\b/ },
  { kind: "loyalty", program: "IHG One Rewards", field: "Member number", q: '"IHG One Rewards" OR "IHG Rewards"', take: 10, label: /(?:IHG(?:\s+One)?\s+Rewards|member)\s*(?:number|#|no\.?|account)\s*[:#]?/i, value: /\b\d{9}\b/ },
  { kind: "loyalty", program: "World of Hyatt", field: "Member number", q: '"World of Hyatt"', take: 10, label: /(?:World\s+of\s+Hyatt|member(?:ship)?)\s*(?:number|#|no\.?|account)\s*[:#]?/i, value: /\b\d{9}[A-Z]?\b/ },

  // Vehicles
  { kind: "vehicle", program: "License plate", field: "Plate", q: '"license plate" OR "plate number" OR "plate #" OR "vehicle registration"', take: 40, label: /(?:license\s+)?plate\s*(?:number|#|no\.?)?\s*:|(?:license|tag)\s+(?:plate\s+)?(?:number|#|no\.?)\s*:?/i, value: /\b(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{2,8}\b/ },
  { kind: "vehicle", program: "Vehicle", field: "VIN", q: '"VIN"', take: 40, label: /\bVIN\b\s*(?:number|#|no\.?)?\s*[:#]?/, value: /\b[A-HJ-NPR-Z0-9]{17}\b/ },

  // Insurance
  { kind: "insurance", program: "", field: "Policy number", q: '"policy number" OR "policy #" OR "policy no"', take: 40, label: /policy\s*(?:number|#|no\.?)\s*[:#]?/i, value: /\b(?=[A-Z0-9-]*\d)[A-Z0-9][A-Z0-9-]{5,19}\b/ },
  { kind: "insurance", program: "", field: "Member ID", q: '"member id" (insurance OR health OR dental OR vision)', take: 20, label: /member\s+id\s*(?:number|#)?\s*[:#]?/i, value: /\b(?=[A-Z0-9]*\d)[A-Z0-9]{6,15}\b/ },

  // Warranties and protection plans: the email itself is the record (attachments are offered too).
  { kind: "warranty", program: "", field: "Contract number", q: 'subject:(warranty OR "protection plan" OR "product registration" OR "registration confirmation" OR AppleCare OR "extended service") -category:promotions', take: 60, label: /(?:contract|agreement|plan|registration|policy|confirmation|warranty|claim)\s*(?:number|#|no\.?|id)\s*[:#]?/i, value: /\b(?=[A-Z0-9-]*\d)[A-Z0-9][A-Z0-9-]{5,24}\b/, keepWithout: true },
];

export const VAULT_QUERY_SUFFIX = "-in:sent -in:chats -in:drafts -in:spam -in:trash";

const MASKED = /[*•xX#]{3,}\s*$/; // "Account ****1234" style values are partial: skip them

// Looks for `rule.value` right after each `rule.label` match (same line, or the next line for table layouts).
function findValue(text, rule) {
  const re = new RegExp(rule.label.source, rule.label.flags.includes("g") ? rule.label.flags : rule.label.flags + "g");
  let m;
  while ((m = re.exec(text))) {
    if (!m[0]) {
      re.lastIndex++;
      continue;
    }
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 90);
    const window = after.split("\n").slice(0, 2).join(" ").replace(/\t/g, " ");
    const vm = window.match(new RegExp(rule.value.source, rule.value.flags.replace("g", "")));
    if (!vm || !DIGIT.test(vm[0])) continue;
    const before = window.slice(0, vm.index);
    if (MASKED.test(before) || /ending\s+in\s*$|last\s+\d\s+digits/i.test(before)) continue;
    // Too far from its label (more than a few words in between) is usually a different number.
    if (before.replace(/[\s:#.\-–—|]/g, "").length > 24) continue;
    return vm[0];
  }
  return "";
}

// Attachments worth offering (PDFs and images), described but not downloaded.
export function attachmentsOf(payload) {
  const out = [];
  const walk = (p) => {
    if (!p) return;
    if (p.filename && p.body?.attachmentId && /^(application\/pdf|image\/)/i.test(p.mimeType || "") && (p.body.size || 0) < 15e6)
      out.push({ att: p.body.attachmentId, name: p.filename.slice(0, 120), mime: p.mimeType, size: p.body.size || 0 });
    (p.parts || []).forEach(walk);
  };
  walk(payload);
  return out.slice(0, 6);
}

// One Gmail "full" message → findings [{ kind, program, field, value, title, msg, at, from, subject, atts }].
export function detect(msg, rule) {
  const h = {};
  for (const x of msg.payload?.headers || []) h[x.name.toLowerCase()] = x.value;
  const from = parseFrom(h.from);
  if (rule.from && !rule.from.test(from.email)) return null;
  const subject = String(h.subject || "").slice(0, 160);
  const text = `${subject}\n${bodyText(msg.payload).slice(0, 60000)}`;
  const value = findValue(text, rule);
  if (!value && !rule.keepWithout) return null;
  const program = rule.program || from.name || from.domain;
  const atts = rule.kind === "warranty" || rule.kind === "insurance" ? attachmentsOf(msg.payload) : [];
  return {
    kind: rule.kind,
    program,
    field: rule.field,
    value,
    title: rule.kind === "warranty" ? subject.replace(/^(?:re|fwd?):\s*/i, "") : program,
    msg: msg.id,
    at: +msg.internalDate || 0,
    from: from.email,
    subject,
    atts,
  };
}

// The same number from the same program is one finding, however many emails mention it.
export const findingKey = (f) => `${f.kind}|${(f.program || "").toLowerCase()}|${(f.value || f.msg).toUpperCase()}`;

// Runs every rule against a mailbox. `list(q, max)` returns message ids, `get(id)` a Gmail "full" message. Each email
// is read once, however many rules matched it, and emails already in `seen` (a Set of ids) are skipped and new ones
// added to it. Returns the findings (deduplicated) and counts. Shared by the page's scan and the daily job.
export async function scanMailbox({ list, get, seen, onProgress = () => {}, budgetMs = 6 * 60000, workers = 2 }) {
  const started = Date.now();
  const want = new Map(); // id → rules whose search matched it
  for (const rule of RULES) {
    let ids = [];
    try {
      ids = await list(`(${rule.q}) ${VAULT_QUERY_SUFFIX}`, rule.take);
    } catch (err) {
      if (err?.status === 401 || err?.status === 403) throw err;
    }
    for (const id of ids) if (!seen.has(id)) (want.get(id) || want.set(id, []).get(id)).push(rule);
    onProgress({ phase: "search", rule: rule.program || rule.field, queued: want.size });
  }
  const todo = [...want.keys()];
  const found = new Map();
  let read = 0,
    failed = 0,
    stopped = false;
  let next = 0;
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (next < todo.length) {
        if (Date.now() - started > budgetMs) {
          stopped = true;
          return;
        }
        const id = todo[next++];
        try {
          const msg = await get(id);
          for (const rule of want.get(id)) {
            const f = detect(msg, rule);
            if (f && !found.has(findingKey(f))) found.set(findingKey(f), f);
          }
          seen.add(id);
          read++;
        } catch (err) {
          if (err?.status === 401) throw err;
          failed++;
        }
        onProgress({ phase: "read", read, of: todo.length, found: found.size });
      }
    }),
  );
  return { findings: [...found.values()], read, failed, left: todo.length - read - failed, stopped };
}
