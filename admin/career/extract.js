// Reading job postings without AI: which skills a posting asks for (required vs nice-to-have), years of experience,
// seniority, role family, where it is and the pay it states. Plain functions with no dependencies, shared by the daily
// job sync (scripts/career/sync.mjs, Node) and the Professional Development page (browser).

// ---------- skills ----------

// id: [label, category, regex source (case-insensitive, matched on word-ish boundaries), learning hint]
export const SKILLS = {
  python: ["Python", "lang", "python"],
  django: ["Django", "web", "django"],
  drf: ["Django REST Framework", "web", "django rest framework|\\bdrf\\b"],
  flask: ["Flask / FastAPI", "web", "flask|fastapi"],
  js: ["JavaScript", "lang", "javascript|\\bes6\\b"],
  ts: ["TypeScript", "lang", "typescript"],
  node: ["Node.js", "web", "node\\.?js|\\bnode\\b"],
  react: ["React", "web", "react(?:\\.js|js)?\\b(?! native)"],
  go: ["Go", "lang", "\\bgolang\\b|\\bgo\\b(?=[ ,/)]+(?:and|or|python|java|rust|c\\+\\+|programming|language|developer|services|lang))|(?:python|java|rust|c\\+\\+|kotlin|ruby)[, /]+(?:or |and )?go\\b"],
  java: ["Java", "lang", "\\bjava\\b(?!script)"],
  kotlin: ["Kotlin", "lang", "kotlin"],
  csharp: ["C# / .NET", "lang", "c#|\\.net\\b|dotnet"],
  cpp: ["C / C++", "lang", "c\\+\\+|\\bc/c\\+\\+"],
  rust: ["Rust", "lang", "\\brust\\b"],
  ruby: ["Ruby / Rails", "lang", "\\bruby\\b|rails"],
  scala: ["Scala", "lang", "\\bscala\\b"],
  sql: ["SQL", "data", "\\bsql\\b|postgres|mysql|relational database"],
  nosql: ["NoSQL (MongoDB, DynamoDB)", "data", "nosql|mongodb|dynamodb|cassandra"],
  redis: ["Redis", "data", "\\bredis\\b"],
  kafka: ["Kafka / streaming", "data", "kafka|kinesis|pub/sub|event streaming"],
  spark: ["Spark / big data", "data", "\\bspark\\b|hadoop|databricks"],
  airflow: ["Airflow / dbt", "data", "airflow|\\bdbt\\b"],
  snowflake: ["Snowflake / warehouse", "data", "snowflake|bigquery|redshift"],
  rest: ["REST API design", "web", "rest(?:ful)?\\s*api|\\brest\\b|api design"],
  graphql: ["GraphQL", "web", "graphql"],
  grpc: ["gRPC / protobuf", "web", "grpc|protobuf|protocol buffers"],
  micro: ["Microservices", "arch", "micro-?services"],
  dist: ["Distributed systems", "arch", "distributed systems?|large[- ]scale systems|high[- ]availability|scalable systems"],
  aws: ["AWS", "cloud", "\\baws\\b|amazon web services"],
  azure: ["Azure", "cloud", "\\bazure\\b(?! ad| active)"],
  gcp: ["Google Cloud", "cloud", "\\bgcp\\b|google cloud"],
  k8s: ["Kubernetes", "cloud", "kubernetes|\\bk8s\\b|\\beks\\b|\\bgke\\b"],
  docker: ["Docker / containers", "cloud", "docker|containeri[sz]|containers?\\b"],
  terraform: ["Terraform / IaC", "cloud", "terraform|infrastructure as code|\\biac\\b|cloudformation|pulumi"],
  ansible: ["Ansible / config mgmt", "cloud", "ansible|chef|puppet"],
  cicd: ["CI/CD", "cloud", "ci/cd|continuous integration|continuous delivery|continuous deployment|jenkins|github actions|gitlab ci"],
  linux: ["Linux", "cloud", "\\blinux\\b|unix"],
  shell: ["Bash / scripting", "lang", "\\bbash\\b|shell scripting|powershell"],
  observ: ["Observability (Datadog, Grafana)", "cloud", "observability|datadog|grafana|prometheus|new relic|opentelemetry"],
  sre: ["SRE / on-call", "cloud", "\\bsre\\b|site reliability|on-?call|incident management"],
  // identity and security
  iam: ["Identity & access management", "id", "identity and access management|identity & access management|\\biam\\b|identity management|access management|identity platform|identity security"],
  saml: ["SAML", "id", "\\bsaml\\b"],
  oidc: ["OAuth / OIDC", "id", "oauth|openid|\\boidc\\b"],
  scim: ["SCIM / provisioning", "id", "\\bscim\\b|(?:user|identity|account|access) (?:provisioning|lifecycle)|joiner[- ]mover[- ]leaver|de-?provisioning"],
  sso: ["SSO / federation", "id", "single sign-on|\\bsso\\b|federation"],
  mfa: ["MFA / passwordless (FIDO2)", "id", "\\bmfa\\b|multi-factor|2fa|fido2?|webauthn|passkeys?|passwordless"],
  ldap: ["LDAP / Active Directory", "id", "\\bldap\\b|active directory(?! federation)|\\bad\\b(?= |,|/)"],
  entra: ["Entra ID (Azure AD)", "id", "entra|azure ad\\b|azure active directory"],
  okta: ["Okta", "id", "\\bokta\\b"],
  ping: ["Ping Identity", "id", "ping ?identity|pingfederate|pingone|\\bping\\b(?= federate| access| directory|,)"],
  auth0: ["Auth0", "id", "auth0"],
  keycloak: ["Keycloak", "id", "keycloak"],
  forgerock: ["ForgeRock", "id", "forgerock"],
  sailpoint: ["SailPoint", "id", "sailpoint|identitynow|identityiq"],
  saviynt: ["Saviynt", "id", "saviynt"],
  sgnl: ["SGNL", "id", "\\bsgnl\\b"],
  iga: ["Identity governance (IGA)", "id", "identity governance|\\biga\\b|access reviews?|access certification"],
  pam: ["Privileged access (PAM)", "id", "privileged access|\\bpam\\b|cyberark|beyondtrust|delinea|hashicorp vault|secrets management"],
  authz: ["Authorization (RBAC/ABAC, policy)", "id", "authori[sz]ation|\\brbac\\b|\\babac\\b|\\bopa\\b|open policy agent|policy[- ]as[- ]code|cedar|zanzibar|fine-grained access"],
  zt: ["Zero Trust", "id", "zero[- ]trust|\\bztna\\b"],
  pki: ["PKI / cryptography", "sec", "\\bpki\\b|certificates?|cryptograph|encryption|\\btls\\b|\\bkms\\b|\\bhsm\\b"],
  kerberos: ["Kerberos", "id", "kerberos"],
  appsec: ["Application security", "sec", "application security|appsec|secure coding|owasp|threat model|penetration test|vulnerabilit"],
  cloudsec: ["Cloud security", "sec", "cloud security|\\bcspm\\b|cnapp|aws security|security architecture"],
  detect: ["Detection & response (SIEM)", "sec", "\\bsiem\\b|detection engineering|incident response|threat detection|\\bsoar\\b|\\bsoc\\b|\\bedr\\b|\\bxdr\\b"],
  splunk: ["Splunk", "sec", "splunk"],
  compliance: ["Compliance (SOC 2, NIST, FedRAMP)", "sec", "soc ?2\\b|\\bnist\\b|iso ?27001|fedramp|pci[- ]dss|hipaa|sox compliance|compliance frameworks?"],
  cissp: ["Security certification (CISSP, Security+)", "sec", "cissp|security\\+|\\bcism\\b|\\bcisa\\b|\\bccsp\\b|\\boscp\\b|giac"],
  // enterprise platforms
  servicenow: ["ServiceNow", "ent", "servicenow"],
  workday: ["Workday", "ent", "\\bworkday\\b(?! is)"],
  salesforce: ["Salesforce", "ent", "salesforce"],
  integ: ["Enterprise integrations / iPaaS", "ent", "integration platform|\\bipaas\\b|mulesoft|boomi|workato|enterprise integration|system integration|api integration|integrations? engineer"],
  // ai/ml
  ml: ["Machine learning", "ai", "machine learning|\\bml\\b|pytorch|tensorflow|scikit"],
  llm: ["LLMs / generative AI", "ai", "\\bllms?\\b|large language model|generative ai|genai|\\brag\\b|prompt engineering|ai agents?|agentic"],
  // ways of working
  agile: ["Agile / Scrum", "work", "agile|scrum|kanban"],
  lead: ["Technical leadership / mentoring", "work", "mentor|technical lead|tech lead|lead (?:a |the )?(?:team|engineers)|technical leadership|led teams"],
  mgmt: ["People management", "work", "people manager|managing (?:a )?team|direct reports|manage (?:a )?team of|people management|hiring and developing"],
  design: ["System design / architecture", "arch", "system design|software architecture|architect(?:ing|ure) (?:of )?(?:large|scalable|distributed)|design reviews"],
};

// What to study for each skill, shown next to the skills that would open better-paid jobs.
export const LEARN = {
  go: "A Tour of Go, then rewrite one of your Python services in Go",
  java: "Refresh modern Java (records, streams, Spring Boot)",
  ts: "TypeScript handbook; convert one JS project to TS",
  react: "React docs (react.dev) tutorial, then add a React front end to a Django API",
  aws: "AWS Solutions Architect Associate, then AWS Security Specialty",
  azure: "AZ-104, then SC-300 (Identity and Access Administrator)",
  gcp: "Google Cloud Associate Cloud Engineer",
  k8s: "CKAD or CKA (Kubernetes) with a home-lab cluster",
  docker: "Containerize your Django apps and run them with Docker Compose",
  terraform: "HashiCorp Terraform Associate; manage your Okta/AWS config as code",
  cicd: "GitHub Actions pipelines with tests and deploys for your own repos",
  dist: "Designing Data-Intensive Applications (Kleppmann)",
  design: "System design interview prep (ByteByteGo, Grokking) plus writing design docs at work",
  micro: "Split a Django monolith into services; read Building Microservices (Newman)",
  kafka: "Confluent Kafka fundamentals course",
  entra: "Microsoft SC-300 (Identity and Access Administrator)",
  sailpoint: "SailPoint IdentityNow Engineer certification",
  saviynt: "Saviynt IGA L100/L200 certification",
  iga: "IGA concepts: access reviews, joiner-mover-leaver, SoD (SailPoint or Saviynt training)",
  pam: "CyberArk Defender/Sentry or HashiCorp Vault Associate",
  authz: "OPA/Rego or AWS Cedar; read Google's Zanzibar paper; try OpenFGA",
  zt: "NIST SP 800-207 (Zero Trust Architecture); BeyondCorp papers",
  mfa: "FIDO2/WebAuthn spec and a passkey demo app",
  pki: "PKI and TLS fundamentals; build a small CA with step-ca",
  ldap: "Active Directory and LDAP fundamentals (AZ-800 identity modules)",
  forgerock: "ForgeRock (Ping) Identity Cloud training",
  auth0: "Auth0 developer docs; integrate Auth0 into a side project",
  keycloak: "Run Keycloak locally and federate it with Okta",
  okta: "Okta Certified Professional, then Okta Certified Consultant",
  ping: "Ping Identity certified professional (PingFederate)",
  appsec: "OWASP Top 10 and threat modeling; PortSwigger Web Security Academy",
  cloudsec: "AWS Security Specialty or CCSP",
  detect: "Splunk Core Certified Power User; detection engineering labs",
  splunk: "Splunk Core Certified Power User",
  compliance: "SOC 2 and NIST 800-53 basics",
  cissp: "CISSP (you meet the experience requirement) or Security+ first",
  ml: "fast.ai Practical Deep Learning or Andrew Ng's ML specialization",
  llm: "Build a RAG or agent tool with an LLM API; Hugging Face LLM course",
  lead: "Lead a cross-team project and mentor someone; write it up for your review",
  mgmt: "The Manager's Path (Fournier); ask to lead a small team",
  graphql: "GraphQL docs; add a GraphQL layer (Graphene) to a Django app",
  rust: "The Rust Book",
  kotlin: "Kotlin Koans",
  csharp: "Microsoft Learn C# path",
  sql: "Advanced SQL (window functions, query plans) on Postgres",
  nosql: "DynamoDB single-table design (Alex DeBrie)",
  spark: "Databricks Lakehouse fundamentals",
  snowflake: "Snowflake SnowPro Core",
  airflow: "Astronomer Airflow fundamentals",
  observ: "OpenTelemetry docs; instrument a service end to end",
  sre: "Google SRE book (free online)",
  linux: "Linux Foundation LFCS",
  integ: "MuleSoft or Workato certification",
  workday: "Workday integrations (EIB, Studio) training",
  servicenow: "ServiceNow Certified System Administrator",
  salesforce: "Salesforce Platform Developer I",
};

const SKILL_RES = Object.entries(SKILLS).map(([id, [, , src]]) => [id, new RegExp(`(?:^|[^a-z0-9+#])(?:${src})`, "i")]);
export const skillLabel = (id) => SKILLS[id]?.[0] || id;

export function skillsIn(text) {
  const out = [];
  if (!text) return out;
  for (const [id, re] of SKILL_RES) if (re.test(text)) out.push(id);
  return out;
}

// ---------- text ----------

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', bull: "•", hellip: "…" };
export function decodeEntities(s) {
  return String(s || "").replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENT[e.toLowerCase()] ?? m;
  });
}

// HTML (possibly entity-escaped, like Greenhouse's) to plain text with one line per block.
export function htmlToText(html) {
  let s = String(html || "");
  if (/&lt;\/?[a-z]/i.test(s)) s = decodeEntities(s);
  s = s
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\s*(br|\/p|\/div|\/li|\/h[1-6]|\/ul|\/ol|\/tr)\s*\/?>/gi, "\n")
    .replace(/<\s*li[^>]*>/gi, "\n• ")
    .replace(/<\s*h[1-6][^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  return decodeEntities(s)
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

// Split a description into required and preferred parts by its headings.
const REQ_H = /^(?:•\s*)?(?:what you(?:'|’)ll need|what you need|what we(?:'|’)re looking for|what you bring|you (?:have|bring|might be a fit)|who you are|about you|requirements|required|minimum|basic qualifications|qualifications|must have|skills|experience|you(?:'|’)ll thrive|ideal candidate|your background|what makes you)/i;
const PREF_H = /^(?:•\s*)?(?:preferred|nice to have|nice-to-have|bonus|pluses|plus if|extra credit|even better|ideally|desired|it(?:'|’)s a plus|additional (?:qualifications|skills))/i;
const OTHER_H = /^(?:•\s*)?(?:benefits|perks|what we offer|compensation|pay|salary|about (?:us|the company|the team)|our (?:benefits|culture)|why join|equal (?:employment|opportunity)|location|the team|responsibilities|what you(?:'|’)ll do|in this role|your impact|the role|about the role|how you(?:'|’)ll)/i;

export function sections(text) {
  const req = [],
    pref = [],
    other = [];
  let cur = other,
    sawReq = false;
  for (const line of String(text || "").split("\n")) {
    const l = line.trim();
    if (!l) continue;
    const short = l.length < 90;
    if (short && PREF_H.test(l)) cur = pref;
    else if (short && REQ_H.test(l) && !/^•/.test(l)) {
      cur = req;
      sawReq = true;
    } else if (short && OTHER_H.test(l) && !/^•/.test(l)) cur = other;
    // Inline "Bonus points if you have X" / "Nice to have: X" lines.
    if (/^(?:•\s*)?(?:bonus|nice to have|preferred|a plus|plus:)/i.test(l) || /\b(?:is|are|would be) a (?:big )?plus\b|\bnice to have\b|\bpreferred\b/i.test(l)) pref.push(l);
    else cur.push(l);
  }
  return { req: req.join("\n"), pref: pref.join("\n"), other: other.join("\n"), sawReq };
}

// Years of experience asked for in the required part (the largest "N+ years" that's about experience).
export function yearsAsked(text) {
  let best = null;
  const re = /(\d{1,2})\s*(?:\+|plus)?\s*(?:(?:-|–|to)\s*(\d{1,2})\s*)?\+?\s*(?:years?|yrs?)\b([^.\n]{0,80})/gi;
  for (const m of String(text || "").matchAll(re)) {
    const n = +m[1];
    if (n < 1 || n > 20) continue;
    if (!/experience|exp\b|working|professional|industry|building|developing|engineering|software|security|identity|in (?:a|an|the)/i.test(m[3] + m[0])) continue;
    if (best === null || n > best) best = n;
  }
  return best;
}

// ---------- title ----------

export const LEVELS = ["Entry", "Mid", "Senior", "Staff / Lead", "Principal", "Manager", "Director+"];

export function levelOf(title) {
  const t = String(title || "").toLowerCase();
  if (/\b(?:vp|vice president|head of|chief|director)\b/.test(t)) return 6;
  if (/\bmanager\b|\bmgr\b/.test(t) && !/product manager|program manager|account manager|manager,? (?:identity|access)/.test(t)) return 5;
  if (/\b(?:principal|distinguished|fellow)\b/.test(t)) return 4;
  if (/\b(?:staff|lead|architect|iv|sr\.? staff)\b/.test(t)) return 3;
  if (/\b(?:senior|sr\.?|iii)\b/.test(t)) return 2;
  if (/\b(?:intern|internship|junior|jr\.?|entry|graduate|new grad|associate|apprentice|i)\b/.test(t) && !/\bii\b/.test(t)) return 0;
  return 1;
}

// Role family from the title. Only these families are kept; null = not an engineering role for this profile.
export const FAMILIES = {
  identity: "Identity & access",
  security: "Security engineering",
  integration: "Integrations / solutions",
  software: "Software engineering",
  platform: "Platform / SRE / DevOps",
  data: "Data / ML engineering",
};

export function familyOf(title) {
  const t = String(title || "").toLowerCase();
  if (/\b(?:recruit|sales|account executive|marketing|counsel|attorney|accountant|designer|product manager|program manager|project manager|analyst, (?:finance|business)|customer success|support specialist|technician|writer|teacher|nurse|driver|mechanic|warehouse|business development|partner manager|copywriter)\b/.test(t)) return null;
  if (/\b(?:intern|internship)\b/.test(t)) return null;
  const eng = /engineer|developer|architect|\bsde\b|\bswe\b|programmer|scientist|specialist|consultant|analyst|administrator/.test(t);
  if (!eng) return null;
  if (/identity|\biam\b|access management|\biga\b|\bpam\b|authentication|\bsso\b|directory services|privileged access|authn|authz|authorization|okta|sailpoint|cyberark|entra/.test(t)) return "identity";
  if (/security|appsec|detection|threat|cyber|\bsoc\b|vulnerab|incident response|red team|pentest|trust & safety|infosec|cryptograph/.test(t)) return "security";
  if (/integration|solutions? (?:engineer|architect)|implementation|forward deployed|customer engineer|sales engineer|technical consultant/.test(t)) return "integration";
  if (/\b(?:sre|site reliability|devops|platform|infrastructure|cloud|systems engineer|production engineer|reliability|network)\b/.test(t)) return "platform";
  if (/\b(?:data|machine learning|\bml\b|ai\b|analytics engineer|research engineer|scientist)\b/.test(t)) return "data";
  if (/software|backend|back-end|back end|full[- ]?stack|frontend|front-end|developer|\bsde\b|\bswe\b|python|django|api|engineer/.test(t)) return /analyst|administrator|technician|specialist/.test(t) ? null : "software";
  return null;
}

// ---------- location ----------

const FOREIGN = /\b(?:canada|toronto|vancouver|montreal|ontario|british columbia|uk\b|united kingdom|london|england|scotland|ireland|dublin|germany|berlin|munich|france|paris|spain|madrid|barcelona|portugal|lisbon|netherlands|amsterdam|poland|warsaw|krakow|romania|ukraine|czech|prague|sweden|stockholm|denmark|copenhagen|norway|finland|switzerland|zurich|austria|italy|israel|tel aviv|india|bangalore|bengaluru|hyderabad|pune|chennai|delhi|gurgaon|noida|mumbai|japan|tokyo|china|beijing|shanghai|hong kong|taiwan|singapore|korea|seoul|australia|sydney|melbourne|new zealand|brazil|são paulo|sao paulo|mexico|argentina|colombia|bogota|chile|costa rica|philippines|manila|vietnam|indonesia|malaysia|thailand|uae|dubai|saudi|south africa|nigeria|kenya|egypt|emea|apac|latam|europe|serbia|belgrade|bulgaria|greece|hungary|turkey|estonia|lithuania|latvia)\b/i;
const US = /\b(?:united states|usa|u\.s\.|us\b|us-|americas|north america|remote,? us|al|ak|az|ar|ca|co|ct|de|dc|fl|ga|hi|id|il|in|ia|ks|ky|la|me|md|ma|mi|mn|ms|mo|mt|ne|nv|nh|nj|nm|ny|nc|nd|oh|ok|or|pa|ri|sc|sd|tn|tx|ut|vt|va|wa|wv|wi|wy|alabama|alaska|arizona|arkansas|california|colorado|connecticut|delaware|florida|georgia|hawaii|idaho|illinois|indiana|iowa|kansas|kentucky|louisiana|maine|maryland|massachusetts|michigan|minnesota|mississippi|missouri|montana|nebraska|nevada|new hampshire|new jersey|new mexico|new york|north carolina|north dakota|ohio|oklahoma|oregon|pennsylvania|rhode island|south carolina|south dakota|tennessee|texas|utah|vermont|virginia|washington|west virginia|wisconsin|wyoming|san francisco|seattle|new york city|nyc|boston|austin|chicago|denver|atlanta|los angeles|bay area|silicon valley|sunnyvale|mountain view|palo alto|san jose|redmond|bellevue|kirkland|portland|miami|dallas|houston|phoenix|salt lake|raleigh|pittsburgh|philadelphia|washington dc|arlington|reston|herndon|mclean|san diego|irvine|burbank|glendale|santa monica|santa clara|menlo park|cupertino|nashville|minneapolis|detroit|columbus|tampa|orlando|charlotte|st\.? louis|kansas city|indianapolis|madison|boulder|tacoma|everett|bremerton|olympia|spokane)\b/i;
const WA = /\b(?:wa\b|washington(?! dc| d\.c)|seattle|bellevue|redmond|kirkland|bothell|tacoma|everett|bremerton|kitsap|silverdale|olympia|renton|issaquah|puget sound)\b/i;

// { us, wa, remote: 2 remote / 1 hybrid / 0 on-site / null unknown }
export function placeOf(loc, text = "") {
  const l = String(loc || "");
  const lower = l.toLowerCase();
  const remote = /remote|anywhere|distributed|work from home|wfh/.test(lower) ? 2 : /hybrid/.test(lower) ? 1 : l ? 0 : null;
  const hasUS = US.test(l) || /^remote$/i.test(l.trim()) || /^(?:remote|anywhere)\b[^a-z]*$/i.test(l.trim());
  const foreign = FOREIGN.test(l);
  let us = hasUS ? true : foreign ? false : null;
  if (us === null && remote === 2) us = !FOREIGN.test(String(text).slice(0, 600));
  if (us === null && !l) us = !FOREIGN.test(String(text).slice(0, 600));
  return { us: !!us, wa: WA.test(l) && !/washington,? d\.?c/i.test(l), remote };
}

// ---------- pay ----------

const num = (s, k) => {
  let n = parseFloat(String(s).replace(/,/g, ""));
  if (!Number.isFinite(n)) return null;
  if (/k/i.test(k || "")) n *= 1000;
  return n;
};

// Every pay range in a text, as yearly USD: [{ lo, hi, at }] (hourly × 2080). Single numbers ("up to $X") become lo = hi.
export function payRanges(text) {
  const t = String(text || "");
  const out = [];
  const money = "\\$\\s?(\\d{2,3}(?:,\\d{3})+|\\d{2,3}(?:\\.\\d+)?\\s?[kK]|\\d{4,7}(?:\\.\\d+)?)(\\s?[kK])?";
  const re = new RegExp(`${money}\\s*(?:usd|\\/\\s?(?:yr|year|annually|hour|hr))?\\s*(?:-|–|—|to|and|up to|through)\\s*(?:usd\\s*)?${money}\\s*(\\/\\s?(?:hour|hr)|per hour|hourly)?`, "gi");
  for (const m of t.matchAll(re)) {
    let lo = num(m[1], m[2] || m[1]),
      hi = num(m[3], m[4] || m[3]);
    if (lo === null || hi === null) continue;
    if (/k/i.test(m[4] || m[3]) && !/k/i.test(m[2] || m[1]) && lo < 1000) lo *= 1000;
    const hourly = !!m[5] || (hi < 400 && lo < 400);
    if (hourly) {
      lo *= 2080;
      hi *= 2080;
    }
    if (hi < lo) [lo, hi] = [hi, lo];
    if (lo < 30000 || hi > 2000000 || hi / lo > 3.5) continue;
    out.push({ lo: Math.round(lo), hi: Math.round(hi), at: m.index });
  }
  // "143,700.00 - 194,400.00 USD annually" (Amazon) with no dollar signs.
  for (const m of t.matchAll(/(\d{2,3},\d{3}(?:\.\d\d)?)\s*(?:-|–|—|to)\s*(\d{2,3},\d{3}(?:\.\d\d)?)\s*USD/gi)) {
    const lo = num(m[1]),
      hi = num(m[2]);
    if (lo >= 30000 && hi >= lo && hi / lo <= 3.5 && !out.some((r) => r.lo === Math.round(lo) && r.hi === Math.round(hi))) out.push({ lo: Math.round(lo), hi: Math.round(hi), at: m.index });
  }
  // Amazon style: "from $129,300/year in our lowest geographic market up to $223,600/year in our highest".
  if (!out.length) {
    const m = t.match(/\$\s?([\d,]{6,9})\s*\/\s*year[^$]{0,120}?up to\s*\$\s?([\d,]{6,9})\s*\/\s*year/i);
    if (m) out.push({ lo: num(m[1]), hi: num(m[2]), at: m.index });
  }
  return out;
}

// The range to use for a posting: the one next to a Washington / Seattle / top-zone label, else the highest one
// (pay zones list the most expensive metros, Seattle among them, first or highest).
export function pickPay(text) {
  const ranges = payRanges(text);
  if (!ranges.length) return null;
  if (ranges.length === 1) return { lo: ranges[0].lo, hi: ranges[0].hi };
  const t = String(text);
  for (const r of ranges) {
    const before = t.slice(Math.max(0, r.at - 160), r.at);
    if (/washington(?! dc| d\.c)|seattle|\bwa\b|bellevue|redmond/i.test(before)) return { lo: r.lo, hi: r.hi };
  }
  const top = ranges.reduce((a, b) => (b.lo + b.hi > a.lo + a.hi ? b : a));
  return { lo: top.lo, hi: top.hi };
}

// "Python, Java or Go", "AWS, Azure or GCP", "Okta, Ping or Entra": skills of one kind on the same line are usually
// alternatives, so having one of them covers the rest. Returns groups of ids.
const ALT_KIND = { python: "l", js: "l", ts: "l", go: "l", java: "l", kotlin: "l", csharp: "l", cpp: "l", rust: "l", ruby: "l", scala: "l", aws: "c", azure: "c", gcp: "c", okta: "v", ping: "v", auth0: "v", keycloak: "v", forgerock: "v", entra: "v", sailpoint: "g", saviynt: "g", sgnl: "g", observ: "o", splunk: "o", react: "f", node: "f", django: "w", flask: "w", sql: "d", nosql: "d" };
export function alternatives(text) {
  const groups = [];
  for (const line of String(text || "").split("\n")) {
    const by = {};
    for (const id of skillsIn(line)) if (ALT_KIND[id]) (by[ALT_KIND[id]] ||= []).push(id);
    for (const g of Object.values(by)) if (g.length >= 2 && !groups.some((x) => x.join() === g.join())) groups.push(g);
  }
  return groups;
}

// Everything the page needs from one posting.
export function readPosting({ title, html, text, location }) {
  const plain = text || htmlToText(html);
  const s = sections(plain);
  const reqText = s.sawReq ? s.req : `${s.req}\n${s.other}`;
  const req = skillsIn(reqText);
  const pref = skillsIn(s.pref).filter((x) => !req.includes(x));
  // Skills mentioned only in the duties part count as "mentioned": useful for the gap list, weaker than required.
  const ment = s.sawReq ? skillsIn(s.other).filter((x) => !req.includes(x) && !pref.includes(x)) : [];
  return {
    alt: alternatives(reqText),
    fam: familyOf(title),
    lvl: levelOf(title),
    yrs: yearsAsked(s.sawReq ? s.req : plain),
    req,
    pref,
    ment,
    pay: pickPay(plain),
    place: placeOf(location, plain),
    mgmt: /direct reports|people manager|manage a team|managing a team/i.test(reqText),
    clearance: /security clearance|ts\/sci|top secret|secret clearance|public trust/i.test(plain),
  };
}
